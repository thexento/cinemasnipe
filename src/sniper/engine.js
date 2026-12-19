/**
 * Sniper engine: hold seats via release + re-reserve with a fresh reservation id,
 * health-check payment/expiry, and retry with backup seat sets.
 *
 * Lifecycle of a snipe:
 *   active              -> holding; refresh fires 90 s before the 900 s hold expires
 *   refreshing          -> release current rid, reserve a new rid
 *   paying              -> PAY NOW pressed; fresh hold + auto-refresh paused
 *   payment_in_progress -> timer jumped up on qfxcinemas.com; rid frozen until paid
 *   paid / lost / stopped -> terminal
 *   error               -> reserve failed; retry on backoff
 */
"use strict";

const {
  REFRESH_LEAD_SEC,
  HEALTH_EVERY_MS,
  JUMP_THRESHOLD_SEC,
  PAYING_AUTO_RESUME_SEC,
  LOST_AFTER_FAILURES,
  RETRY_DELAYS_MS,
  DEFAULT_HOLD_SEC,
} = require("../config");
const { qfx } = require("../qfx/client");
const { buildReservePayload, newReservationId } = require("../utils/crypto");
const { isSeatFree } = require("../utils/seatSets");
const { nowMs } = require("../utils/time");
const store = require("./store");

/**
 * @typedef {Object} SeatSet
 * @property {number[]} sl_ids
 * @property {string[]} names
 * @property {"primary"|"backup"} source
 *
 * @typedef {Object} Snipe
 * @property {number} id
 * @property {string|null} label
 * @property {number} created_at
 * @property {string} movie_title
 * @property {string} cinema_name
 * @property {string} screen_name
 * @property {string} date
 * @property {string} time
 * @property {string|null} format
 * @property {number} ss_id
 * @property {number} screen_id
 * @property {number} md_id
 * @property {number} cinema_id
 * @property {SeatSet[]} seat_sets
 * @property {number} active_set_index
 * @property {string[]} seat_names
 * @property {number} total_price
 * @property {number|null} reservation_id
 * @property {number|null} hold_sec
 * @property {"active"|"refreshing"|"paying"|"payment_in_progress"|"paid"|"error"|"lost"|"stopped"} status
 * @property {number} refresh_count
 * @property {number|null} last_refresh_at
 * @property {number|null} next_refresh_at
 * @property {number|null} expires_at
 * @property {number|null} last_observed_timer
 * @property {number|null} last_observed_at
 * @property {string|null} last_error
 * @property {number} consecutive_failures
 * @property {number|null} payment_started_at
 * @property {{t:number,msg:string}[]} log
 */

let booted = false;
const locks = new Set(); // snipe ids with an in-flight engine op
const lastHealth = new Map(); // snipe id -> last reservation-details poll (ms)

/** Runs fn under the per-snipe lock (no-op if another op is in flight). */
function lockedRun(snipe, fn) {
  if (locks.has(snipe.id)) return Promise.resolve(false);
  locks.add(snipe.id);
  return Promise.resolve()
    .then(fn)
    .catch((e) => console.error(`[snipe ${snipe.id}] engine error:`, e.message))
    .finally(() => locks.delete(snipe.id))
    .then(() => true);
}

/**
 * Try to reserve the highest-priority candidate seat set that is currently free.
 * Sets snipe.status = "active" (or "paying" when opts.payNow) on success.
 */
async function reserveWithFallback(snipe, opts = {}) {
  const layout = opts.layout || (await qfx.seatLayout(snipe.ss_id, snipe.screen_id, snipe.md_id));
  const byId = new Map(layout.map((s) => [Number(s.sl_id), s]));
  const failures = [];

  for (let i = 0; i < snipe.seat_sets.length; i++) {
    const set = snipe.seat_sets[i];
    const seats = set.sl_ids.map((id) => byId.get(Number(id)));
    if (seats.some((s) => !s)) {
      failures.push(`set ${i + 1} (${set.names.join(",")}): seats missing from layout`);
      continue;
    }
    const bad = seats.find((s) => !isSeatFree(s));
    if (bad) {
      failures.push(`set ${i + 1} (${set.names.join(",")}): ${bad.sl_seat_name} unavailable`);
      continue;
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      const rid = newReservationId();
      const payload = buildReservePayload(seats, rid, snipe.ss_id, snipe.cinema_id);
      const res = await qfx.reserveSeats(payload);
      if (res.status) {
        const now = nowMs();
        snipe.reservation_id = res.reservation_id || rid;
        snipe.active_set_index = i;
        snipe.seat_names = set.names.slice();
        snipe.refresh_count = (snipe.refresh_count || 0) + 1;
        snipe.last_refresh_at = now;
        snipe.payment_started_at = null;

        // Read the real hold duration & amount from reservation-details. Drop snipes skip
        // this round-trip to lock the seats as fast as possible; the health poll confirms
        // the timer a few seconds later.
        let timer = DEFAULT_HOLD_SEC;
        let amount = null;
        if (opts.fast) {
          const sum = seats.reduce((a, s) => a + (Number(s.seat_price) || 0), 0);
          amount = sum > 0 ? sum : null;
        } else {
          try {
            const det = await qfx.reservationDetails(snipe.reservation_id);
            const rec = det?.Records?.[0];
            if (rec) {
              if (typeof rec.timer_total_second === "number" && rec.timer_total_second > 0) timer = rec.timer_total_second;
              if (rec.amount != null) amount = Number(rec.amount);
            }
          } catch (_) {}
        }
        snipe.hold_sec = Math.max(1, timer);
        snipe.expires_at = now + timer * 1000;
        snipe.last_observed_timer = timer;
        snipe.last_observed_at = now;
        if (amount != null) snipe.total_price = amount;
        snipe.consecutive_failures = 0;
        snipe.last_error = null;

        if (opts.payNow) {
          snipe.status = "paying";
          snipe.next_refresh_at = null;
        } else {
          snipe.status = "active";
          snipe.next_refresh_at = snipe.expires_at - REFRESH_LEAD_SEC * 1000;
        }
        return { ok: true, setIndex: i };
      }

      const msg = res.message || "reserve-seats failed";
      if (/duplicate reservation id/i.test(msg)) {
        failures.push(`set ${i + 1}: ${msg}`);
        continue; // extremely unlikely; try another random reservation id
      }
      failures.push(`set ${i + 1} (${set.names.join(",")}): ${msg}`);
      break; // try the next candidate set
    }
  }
  return { ok: false, failures };
}

function handleReserveFailure(snipe, failures) {
  snipe.consecutive_failures = (snipe.consecutive_failures || 0) + 1;
  const delay = RETRY_DELAYS_MS[Math.min(snipe.consecutive_failures - 1, RETRY_DELAYS_MS.length - 1)];
  snipe.last_error = failures && failures.length ? failures.slice(0, 3).join("; ") : "reserve failed";
  snipe.next_refresh_at = nowMs() + delay;
  if (snipe.consecutive_failures > LOST_AFTER_FAILURES) {
    snipe.status = "lost";
    snipe.next_refresh_at = null;
    store.log(snipe, `GAVE UP after ${snipe.consecutive_failures} failed attempts — ${snipe.last_error}`);
    console.error(`[snipe ${snipe.id}] lost: ${snipe.last_error}`);
  } else {
    snipe.status = "error";
    store.log(snipe, `reserve failed (${snipe.last_error}) — retry in ${Math.round(delay / 1000)}s`);
  }
}

/**
 * Refresh cycle: release the current hold, then reserve again with a NEW reservation id
 * (the same rid is rejected as "Duplicate reservation id", and an expired/paid rid is burned).
 */
async function refreshHold(snipe, opts = {}) {
  snipe.status = "refreshing";
  store.saveSnipes();

  if (snipe.reservation_id) {
    try {
      const rel = await qfx.releaseSeat(snipe.reservation_id);
      if (!rel.status && !/invalid reservation id/i.test(rel.message || "")) {
        console.warn(`[snipe ${snipe.id}] release warning:`, rel.message);
      }
    } catch (e) {
      console.warn(`[snipe ${snipe.id}] release error (continuing):`, e.message);
    }
    snipe.reservation_id = null;
  }

  try {
    const r = await reserveWithFallback(snipe, opts);
    if (r.ok) {
      const tag = opts.payNow ? "PAY NOW — payment window open, auto-refresh paused" : "active";
      store.log(
        snipe,
        `${opts.payNow ? "PAY NOW: " : ""}reserved ${snipe.seat_names.join(", ")} [rid ${snipe.reservation_id}]${
          snipe.active_set_index > 0 ? " (backup set " + snipe.active_set_index + ")" : ""
        } — ${tag}`
      );
      console.log(`[snipe ${snipe.id}] holding ${snipe.seat_names.join(",")} rid=${snipe.reservation_id} status=${snipe.status}`);
    } else {
      handleReserveFailure(snipe, r.failures);
    }
  } catch (e) {
    handleReserveFailure(snipe, [e.message]);
  }
  store.saveSnipes();
}

/**
 * Health poll: detect payment (is_booked=Y), payment initiation (timer jump -> freeze the rid),
 * external release/expiry (record gone -> re-reserve), and drive the PAY NOW auto-resume.
 */
async function healthCheck(snipe) {
  const rid = snipe.reservation_id;
  if (!rid) return;
  let det;
  try {
    det = await qfx.reservationDetails(rid);
  } catch (_) {
    return; // transient network problem — try again next tick
  }
  const rec = det?.Records?.[0];
  const now = nowMs();

  if (!det?.status || !rec) {
    // Distinguish a genuinely released/expired hold from a transient API error message.
    const goneMsg = String(det?.message || "");
    if (det?.status !== false || !/released|not found|expired|invalid|no record|does not exist/i.test(goneMsg)) {
      return; // odd response — retry on the next tick
    }
    // Hold gone: expired, externally released, or converted after payment.
    if (snipe.status === "payment_in_progress") {
      try {
        const layout = await qfx.seatLayout(snipe.ss_id, snipe.screen_id, snipe.md_id);
        const byId = new Map(layout.map((s) => [Number(s.sl_id), s]));
        const mine = snipe.seat_sets[snipe.active_set_index >= 0 ? snipe.active_set_index : 0].sl_ids;
        if (mine.every((id) => byId.get(Number(id))?.is_booking_done === true)) {
          snipe.status = "paid";
          snipe.next_refresh_at = null;
          store.log(snipe, "PAID — seats are booked");
          console.log(`[snipe ${snipe.id}] PAID (seats booked after payment)`);
          store.saveSnipes();
          return;
        }
      } catch (_) {}
    }
    store.log(snipe, `hold gone (${det?.message || "reservation not found"}) — re-reserving`);
    snipe.reservation_id = null;
    await refreshHold(snipe);
    return;
  }

  const seats = Array.isArray(rec.selectedSeats) ? rec.selectedSeats : [];
  if (seats.length && seats.every((s) => s.is_booked === "Y")) {
    if (snipe.status !== "paid") {
      snipe.status = "paid";
      snipe.next_refresh_at = null;
      snipe.expires_at = null;
      store.log(snipe, `PAID — ${seats.length} seat(s) booked`);
      console.log(`[snipe ${snipe.id}] PAID — all seats booked, sniping stopped`);
    }
    store.saveSnipes();
    return;
  }

  const timer = rec.timer_total_second;
  if (typeof timer === "number" && timer > 0) {
    const expected = snipe.expires_at ? (snipe.expires_at - now) / 1000 : timer;
    const jumped = timer > expected + JUMP_THRESHOLD_SEC;

    if (jumped && snipe.status !== "payment_in_progress") {
      // Only the site's own payment initialization (initilize-khalti / initilize-eseva)
      // resets a reservation's hold — the user has started paying on qfxcinemas.com.
      snipe.status = "payment_in_progress";
      snipe.payment_started_at = now;
      snipe.next_refresh_at = null;
      snipe.expires_at = now + timer * 1000;
      snipe.last_observed_timer = timer;
      snipe.last_observed_at = now;
      store.log(snipe, `payment started on qfxcinemas.com (hold reset to ${timer}s) — sniper is NOT refreshing`);
      console.log(`[snipe ${snipe.id}] payment detected (timer jump ${Math.round(expected)}s → ${timer}s) — freezing rid ${rid}`);
      store.saveSnipes();
      return;
    }

    snipe.last_observed_timer = timer;
    snipe.last_observed_at = now;
    snipe.expires_at = now + timer * 1000;
    if (rec.amount != null) snipe.total_price = Number(rec.amount);

    if (snipe.status === "active") {
      snipe.next_refresh_at = snipe.expires_at - REFRESH_LEAD_SEC * 1000;
    } else if (snipe.status === "paying") {
      if (timer <= PAYING_AUTO_RESUME_SEC) {
        store.log(snipe, `payment window ended without payment (${timer}s left) — refreshing hold`);
        await refreshHold(snipe);
        return;
      }
    }
    store.saveSnipes();
  }
}

/** Called every second: fires scheduled refreshes and health polls per active snipe. */
function tick() {
  if (!booted) return;
  const now = nowMs();
  for (const snipe of store.allSnipes()) {
    if (snipe.kind === "drop" && snipe.status === "armed") continue; // handled by drop watcher
    if (["paid", "stopped", "lost", "refreshing"].includes(snipe.status)) continue;
    if (locks.has(snipe.id)) continue;

    if ((snipe.status === "active" || snipe.status === "error") && snipe.next_refresh_at && now >= snipe.next_refresh_at) {
      lockedRun(snipe, () => refreshHold(snipe, {}));
      continue;
    }
    if (snipe.reservation_id && ["active", "paying", "payment_in_progress", "error"].includes(snipe.status)) {
      const last = lastHealth.get(snipe.id) || 0;
      if (now - last >= HEALTH_EVERY_MS) {
        lastHealth.set(snipe.id, now);
        lockedRun(snipe, () => healthCheck(snipe));
      }
    }
  }
}

/** On boot: verify persisted holds and resume their schedules. */
async function boot() {
  console.log(`[boot] ${store.allSnipes().length} snipe(s) on disk`);
  for (const snipe of store.allSnipes()) {
    // Armed drop watches don't hold seats yet; the drop watcher resumes polling them.
    if (snipe.kind === "drop" && snipe.status === "armed") {
      snipe.next_poll_at = 0;
      continue;
    }
    if (snipe.status === "refreshing") snipe.status = snipe.reservation_id ? "active" : "error";
    if (["paid", "stopped", "lost"].includes(snipe.status)) continue;
    await lockedRun(snipe, async () => {
      if (snipe.reservation_id) {
        try {
          const det = await qfx.reservationDetails(snipe.reservation_id);
          const rec = det?.Records?.[0];
          if (rec) {
            const seats = rec.selectedSeats || [];
            if (seats.length && seats.every((s) => s.is_booked === "Y")) {
              snipe.status = "paid";
              snipe.next_refresh_at = null;
              store.log(snipe, "resumed after restart: seats already booked — PAID");
              return;
            }
            const timer = rec.timer_total_second;
            if (typeof timer === "number" && timer > 0) {
              const now = nowMs();
              snipe.expires_at = now + timer * 1000;
              snipe.last_observed_timer = timer;
              snipe.last_observed_at = now;
              if (snipe.status === "error") snipe.status = "active";
              if (snipe.status === "active") snipe.next_refresh_at = snipe.expires_at - REFRESH_LEAD_SEC * 1000;
              store.log(snipe, `resumed after restart — hold still active (${timer}s left)`);
              console.log(`[boot] snipe ${snipe.id} still held (rid ${snipe.reservation_id}, ${timer}s left)`);
              return;
            }
          }
        } catch (e) {
          console.warn(`[boot] snipe ${snipe.id} details check failed:`, e.message);
        }
        // Hold gone / unreadable — clear and reserve fresh.
        snipe.reservation_id = null;
      }
      await refreshHold(snipe, {});
    });
  }
  store.saveSnipes();
  booted = true;
}

function start() {
  const ready = boot().catch((e) => {
    console.error("[boot] resume failed:", e.message);
    booted = true;
  });
  setInterval(tick, 1000);
  return ready;
}

module.exports = { start, tick, lockedRun, refreshHold, healthCheck, reserveWithFallback };
