/**
 * Snipe routes: create/list snipes and trigger hold actions (pay, resume, refresh, release).
 */
"use strict";

const { REFRESH_LEAD_SEC, MAX_SEATS_PER_SNIPE } = require("../config");
const { qfx } = require("../qfx/client");
const { isSeatFree, generateSeatSets } = require("../utils/seatSets");
const { sendJson, readBody } = require("../utils/http");
const { nowMs } = require("../utils/time");
const store = require("../sniper/store");
const engine = require("../sniper/engine");
const drop = require("../sniper/drop");

const { lockedRun, refreshHold } = engine;

const ARMED_ERROR = "Drop snipe is still armed — disarm it or wait for the drop.";

module.exports = async function handleSnipes(req, res, url, p) {
  let m;

  if (p === "/api/snipes" && req.method === "GET") {
    sendJson(res, 200, { snipes: store.allSnipes().map(store.publicSnipe), server_time: nowMs() });
    return true;
  }

  if (p === "/api/snipes" && req.method === "POST") {
    const body = await readBody(req);
    const ss_id = Number(body.ss_id);
    const screen_id = Number(body.screen_id);
    const md_id = Number(body.md_id);
    const cinema_id = Number(body.cinema_id);
    const slIds = Array.isArray(body.seats)
      ? [...new Set(body.seats.map(Number).filter((n) => Number.isSafeInteger(n)))]
      : [];
    if (!ss_id || !screen_id || !md_id || !cinema_id || !slIds.length) {
      sendJson(res, 400, { error: "ss_id, screen_id, md_id, cinema_id and non-empty seats[] required" });
      return true;
    }
    if (slIds.length > MAX_SEATS_PER_SNIPE) {
      sendJson(res, 400, { error: `Too many seats — at most ${MAX_SEATS_PER_SNIPE} per snipe` });
      return true;
    }

    let layout;
    try {
      layout = await qfx.seatLayout(ss_id, screen_id, md_id);
    } catch (e) {
      sendJson(res, 502, { error: "Could not fetch the live seat layout: " + e.message });
      return true;
    }
    const byId = new Map(layout.map((s) => [Number(s.sl_id), s]));
    const primary = slIds.map((id) => byId.get(id));
    if (primary.some((s) => !s)) {
      sendJson(res, 400, { error: "One or more selected seats are not in the live layout — reload the seat map and try again." });
      return true;
    }
    const bad = primary.find((s) => !isSeatFree(s));
    if (bad) {
      sendJson(res, 400, { error: `Seat ${bad.sl_seat_name || bad.sl_id} is no longer available — pick another seat.` });
      return true;
    }

    const meta = body.meta || {};
    const seatSets = generateSeatSets(primary, layout);
    const primaryPrice = primary.reduce((a, s) => a + (Number(s.seat_price) || 0), 0);

    const snipe = {
      id: store.nextSnipeId(),
      kind: "hold",
      label: body.label ? String(body.label) : null,
      created_at: nowMs(),
      movie_title: String(meta.movie_title || "Movie"),
      cinema_name: String(meta.cinema_name || "Cinema"),
      screen_name: String(meta.screen_name || "Hall"),
      date: String(meta.date || ""),
      time: String(meta.time || ""),
      format: meta.format || null,
      ss_id,
      screen_id,
      md_id,
      cinema_id,
      seat_sets: seatSets,
      active_set_index: -1,
      seat_names: primary.map((s) => s.sl_seat_name),
      total_price: primaryPrice,
      reservation_id: null,
      hold_sec: null,
      status: "active",
      refresh_count: 0,
      last_refresh_at: null,
      next_refresh_at: null,
      expires_at: null,
      last_observed_timer: null,
      last_observed_at: null,
      last_error: null,
      consecutive_failures: 0,
      payment_started_at: null,
      log: [],
    };
    store.log(
      snipe,
      `snipe created — seats ${snipe.seat_names.join(", ")} (+${seatSets.length - 1} backup set${seatSets.length - 1 === 1 ? "" : "s"})`
    );
    store.addSnipe(snipe);

    await lockedRun(snipe, () => refreshHold(snipe, {}));
    sendJson(res, 200, { snipe: store.publicSnipe(snipe) });
    return true;
  }

  if ((m = p.match(/^\/api\/snipes\/(\d+)\/pay$/)) && req.method === "POST") {
    const snipe = store.getSnipe(m[1]);
    if (!snipe) {
      sendJson(res, 404, { error: "snipe not found" });
      return true;
    }
    if (snipe.kind === "drop" && snipe.status === "armed") {
      sendJson(res, 409, { error: ARMED_ERROR });
      return true;
    }
    if (["paid", "lost"].includes(snipe.status)) {
      sendJson(res, 409, { error: `Snipe is ${snipe.status}` });
      return true;
    }
    if (snipe.status === "payment_in_progress") {
      sendJson(res, 200, { snipe: store.publicSnipe(snipe), note: "Payment already in progress" });
      return true;
    }
    await lockedRun(snipe, () => refreshHold(snipe, { payNow: true }));
    sendJson(res, 200, { snipe: store.publicSnipe(snipe) });
    return true;
  }

  if ((m = p.match(/^\/api\/snipes\/(\d+)\/resume$/)) && req.method === "POST") {
    const snipe = store.getSnipe(m[1]);
    if (!snipe) {
      sendJson(res, 404, { error: "snipe not found" });
      return true;
    }
    if (snipe.kind === "drop" && snipe.status === "armed") {
      sendJson(res, 409, { error: ARMED_ERROR });
      return true;
    }
    if (["paid", "lost"].includes(snipe.status)) {
      sendJson(res, 409, { error: `Snipe is ${snipe.status}` });
      return true;
    }
    await lockedRun(snipe, async () => {
      if (snipe.status === "payment_in_progress") {
        // The site's payment session for that rid was consumed; start a fresh hold/rid.
        await refreshHold(snipe, {});
      } else {
        snipe.status = "active";
        snipe.next_refresh_at = (snipe.expires_at || nowMs()) - REFRESH_LEAD_SEC * 1000;
        store.log(snipe, "sniper resumed — auto-refreshing is back on");
        store.saveSnipes();
      }
    });
    sendJson(res, 200, { snipe: store.publicSnipe(snipe) });
    return true;
  }

  if ((m = p.match(/^\/api\/snipes\/(\d+)\/refresh$/)) && req.method === "POST") {
    const snipe = store.getSnipe(m[1]);
    if (!snipe) {
      sendJson(res, 404, { error: "snipe not found" });
      return true;
    }
    if (["paid", "lost"].includes(snipe.status)) {
      sendJson(res, 409, { error: `Snipe is ${snipe.status}` });
      return true;
    }
    if (snipe.kind === "drop" && snipe.status === "armed") {
      // "Check now" on an armed watch = poll showtimes immediately.
      await drop.pollNow(snipe);
      sendJson(res, 200, { snipe: store.publicSnipe(snipe) });
      return true;
    }
    await lockedRun(snipe, () => refreshHold(snipe, {}));
    sendJson(res, 200, { snipe: store.publicSnipe(snipe) });
    return true;
  }

  if ((m = p.match(/^\/api\/snipes\/(\d+)$/)) && req.method === "DELETE") {
    const id = Number(m[1]);
    const snipe = store.getSnipe(id);
    if (!snipe) {
      sendJson(res, 404, { error: "snipe not found" });
      return true;
    }
    // Flag before taking the lock so an in-flight drop attempt aborts/releases.
    snipe._removing = true;
    const release = url.searchParams.get("release") === "1";
    await lockedRun(snipe, async () => {
      snipe.status = "stopped";
      snipe.next_refresh_at = null;
      if (release && snipe.reservation_id) {
        try {
          await qfx.releaseSeat(snipe.reservation_id);
          store.log(snipe, `released rid ${snipe.reservation_id}`);
        } catch (_) {}
      }
    });
    store.removeSnipe(id);
    sendJson(res, 200, { ok: true });
    return true;
  }

  return false;
};
