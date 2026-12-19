/**
 * Drop sniper: armed watches for coming-soon movies.
 *
 * A drop snipe polls the tiny per-movie schedule endpoint (`movie-shows/{id}`),
 * filters/ranks shows against the user's chosen cinema/hall/time window, and the
 * instant a matching showtime appears it reads the live seat layout, picks the
 * preferred seats (or the best adjacent block), and reserves them with the
 * fastest path (no extra pre-reserve round trips). On success the snipe turns
 * into a normal hold: the engine health-checks and refreshes it from then on.
 *
 * Lifecycle:
 *   armed -> reserved -> active (normal hold engine takes over)
 *         -> removed / stopped
 */
"use strict";

const {
  DROP_POLL_HOT_MS,
  DROP_POLL_IDLE_MS,
  DROP_HOT_WINDOW_MS,
  DROP_QUEUE_LIMIT,
  DEFAULT_FORMAT_PRIORITY,
  MAX_SEATS_PER_SNIPE,
  REFRESH_LEAD_SEC,
} = require("../config");
const { qfx } = require("../qfx/client");
const { isSeatFree, pickBestSeats, generateSeatSets } = require("../utils/seatSets");
const { nowMs } = require("../utils/time");
const store = require("./store");
const engine = require("./engine");

const TIME_FRAMES = new Set(["any", "morning", "afternoon", "evening", "night"]);
const TIME_FRAME_LABELS = {
  any: "Any time",
  morning: "Morning",
  afternoon: "Afternoon",
  evening: "Evening",
  night: "Night",
};
const TICK_MS = 100;

let booted = false;

function hourOf(time) {
  const m = /^(\d{1,2}):/.exec(String(time || ""));
  return m ? Number(m[1]) : null;
}

function passesTimeFrame(hour, frame) {
  switch (frame || "any") {
    case "morning":
      return hour < 12;
    case "afternoon":
      return hour >= 12 && hour < 17;
    case "evening":
      return hour >= 17 && hour < 21;
    case "night":
      return hour >= 21;
    default:
      return true;
  }
}

function formatRank(fmt, order) {
  const key = String(fmt || "Standard").trim().toLowerCase();
  const list = Array.isArray(order) && order.length ? order : DEFAULT_FORMAT_PRIORITY;
  const i = list.findIndex((f) => String(f).trim().toLowerCase() === key);
  return i >= 0 ? i : 999;
}

function pollInterval(snipe) {
  const rel = snipe.release_date ? Date.parse(`${snipe.release_date}T00:00:00`) : NaN;
  const near = !Number.isFinite(rel) || nowMs() >= rel - DROP_HOT_WINDOW_MS;
  return near ? DROP_POLL_HOT_MS : DROP_POLL_IDLE_MS;
}

/** Deduped log + hint for repeated watch observations. */
function note(snipe, key, msg) {
  snipe.watch_hint = msg;
  if (snipe.last_note_key === key) return;
  snipe.last_note_key = key;
  store.log(snipe, msg);
}

/**
 * All matching show records, best first:
 *   cinema preference order -> hall preference order -> format priority -> earliest.
 */
function selectCandidates(records, watch, now) {
  const w = watch || {};
  const cinemaRank = new Map((w.cinema_ids || []).map((id, i) => [Number(id), i]));
  const screenRank = new Map((w.screen_ids || []).map((id, i) => [Number(id), i]));
  const seen = new Set();
  const out = [];

  for (const r of records || []) {
    const ss = Number(r.ss_id);
    if (!ss || seen.has(ss)) continue;
    if (r.ss_is_active === "N" || r.is_sch_disable === "Y") continue;
    const cinemaId = Number(r.cinema_id);
    const screenId = Number(r.screen_id);
    const mdId = Number(r.movie_details_id);
    if (!cinemaId || !screenId || !mdId) continue;
    if (cinemaRank.size && !cinemaRank.has(cinemaId)) continue;
    if (screenRank.size && !screenRank.has(screenId)) continue;
    const start = Number(r.ss_start_date_time);
    if (!Number.isFinite(start) || start <= now + 60 * 1000) continue;
    const dateStr = String(r.ss_start_date || "").slice(0, 10);
    if (w.date && dateStr !== w.date) continue;
    const hour = hourOf(r.ss_start_show_time);
    if (hour == null || !passesTimeFrame(hour, w.time_frame)) continue;
    seen.add(ss);
    out.push(r);
  }

  const rankOf = (map, id) => (map.has(Number(id)) ? map.get(Number(id)) : 999);
  out.sort(
    (a, b) =>
      rankOf(cinemaRank, a.cinema_id) - rankOf(cinemaRank, b.cinema_id) ||
      rankOf(screenRank, a.screen_id) - rankOf(screenRank, b.screen_id) ||
      formatRank(a.mf_name, w.format_order) - formatRank(b.mf_name, w.format_order) ||
      Number(a.ss_start_date_time) - Number(b.ss_start_date_time) ||
      Number(a.ss_id) - Number(b.ss_id)
  );
  return out;
}

/**
 * Preferred seat names first (all-or-nothing); otherwise auto-pick the best block.
 * @returns {{seats: object[], source: "preferred"|"auto"} | null}
 */
function pickDropSeats(layout, watch, notes) {
  const w = watch || {};
  const names = Array.isArray(w.seat_names) ? w.seat_names.map((n) => String(n).trim()).filter(Boolean) : [];
  const free = (layout || []).filter(isSeatFree);
  const count = Math.max(1, Math.min(MAX_SEATS_PER_SNIPE, names.length || Number(w.seat_count) || 1));

  if (names.length) {
    const freeByName = new Map(
      free.map((s) => [String(s.sl_seat_name || "").trim().toLowerCase(), s])
    );
    const chosen = names.map((n) => freeByName.get(n.toLowerCase()));
    if (chosen.every(Boolean)) return { seats: chosen, source: "preferred" };
    const missing = names.filter((_, i) => !chosen[i]);
    notes.push(`preferred seat(s) ${missing.join(", ")} unavailable — auto-picked best ${names.length}`);
  }

  const seats = pickBestSeats(layout, count, { seatType: w.seat_type || null });
  if (!seats.length) {
    notes.push(`not enough free seats (need ${count})`);
    return null;
  }
  return { seats, source: "auto" };
}

/** Build a persisted armed drop snipe from an API payload. */
function create(body) {
  const b = body || {};
  const movieId = Number(b.movie_id);
  if (!Number.isSafeInteger(movieId) || movieId <= 0) return { error: "movie_id is required" };
  const title = String(b.movie_title || "").trim() || `Movie ${movieId}`;
  const releaseDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.release_date || "")) ? String(b.release_date) : null;

  const w = b.watch && typeof b.watch === "object" ? b.watch : b;
  const ints = (v, max = 50) =>
    Array.isArray(v)
      ? [...new Set(v.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, max)
      : [];
  const cinemaIds = ints(w.cinema_ids, 100);
  const screenIds = ints(w.screen_ids, 50);
  const timeFrame = TIME_FRAMES.has(w.time_frame) ? w.time_frame : "any";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(w.date || "")) ? String(w.date) : null;

  let seatNames = Array.isArray(w.seat_names)
    ? w.seat_names
        .map((n) => String(n || "").trim().slice(0, 16))
        .filter(Boolean)
    : [];
  const seenNames = new Set();
  seatNames = seatNames.filter((n) => {
    const k = n.toLowerCase();
    if (seenNames.has(k)) return false;
    seenNames.add(k);
    return true;
  });
  if (seatNames.length > MAX_SEATS_PER_SNIPE) seatNames = seatNames.slice(0, MAX_SEATS_PER_SNIPE);
  let seatCount = Math.max(1, Math.min(MAX_SEATS_PER_SNIPE, Number(w.seat_count) || 1));
  if (seatNames.length) seatCount = seatNames.length;
  let seatType = String(w.seat_type || "").trim();
  if (!seatType || /^any$/i.test(seatType)) seatType = null;
  else seatType = seatType.slice(0, 40);

  const formatOrder = Array.isArray(w.format_order)
    ? w.format_order.map((f) => String(f || "").trim()).filter(Boolean).slice(0, 40)
    : null;

  const watch = {
    city_id: Number(w.city_id) || null,
    cinema_ids: cinemaIds,
    screen_ids: screenIds,
    time_frame: timeFrame,
    date,
    seat_count: seatCount,
    seat_type: seatType,
    seat_names: seatNames,
    format_order: formatOrder,
    cinema_label: String(w.cinema_label || "").trim().slice(0, 80) || (cinemaIds.length ? "Selected cinema" : "Any cinema"),
    screen_label: String(w.screen_label || "").trim().slice(0, 80) || (screenIds.length ? "Selected hall" : "Any hall"),
  };

  const snipe = {
    id: store.nextSnipeId(),
    kind: "drop",
    label: b.label ? String(b.label).slice(0, 80) : null,
    created_at: nowMs(),
    movie_id: movieId,
    movie_title: title,
    release_date: releaseDate,
    watch,
    // hold fields (filled at drop time)
    cinema_name: null,
    screen_name: null,
    date: "",
    time: "",
    format: null,
    ss_id: null,
    screen_id: null,
    md_id: null,
    cinema_id: null,
    seat_sets: [],
    active_set_index: -1,
    seat_names: [],
    total_price: null,
    reservation_id: null,
    hold_sec: null,
    status: "armed",
    refresh_count: 0,
    last_refresh_at: null,
    next_refresh_at: null,
    expires_at: null,
    last_observed_timer: null,
    last_observed_at: null,
    last_error: null,
    consecutive_failures: 0,
    payment_started_at: null,
    // watch fields
    poll_count: 0,
    poll_errors: 0,
    last_poll_at: null,
    last_poll_ms: null,
    next_poll_at: 0,
    schedule_shows: 0,
    watch_hint: "armed — checking QFX showtimes",
    trigger_failures: 0,
    snagged_at: null,
    snag_ms: null,
    snag_reserve_ms: null,
    log: [],
  };

  const seatPref = seatNames.length
    ? `preferred ${seatNames.join(", ")}`
    : `${seatCount} seat${seatCount === 1 ? "" : "s"} auto-pick${seatType ? ` · ${seatType}` : ""}`;
  store.log(
    snipe,
    `drop sniper armed — watching "${title}" showtimes at ${watch.cinema_label} · ${watch.screen_label} · ${TIME_FRAME_LABELS[timeFrame]} · ${seatPref}`
  );
  return { snipe };
}

/**
 * One reserve attempt for a candidate show. Returns true when the watch should stop
 * (seats reserved or watch was removed mid-flight), false to try the next candidate.
 */
async function trySnag(snipe, show, pollStart) {
  const ssId = Number(show.ss_id);
  const screenId = Number(show.screen_id);
  const mdId = Number(show.movie_details_id);
  const cinemaId = Number(show.cinema_id);

  let layout;
  try {
    layout = await qfx.seatLayout(ssId, screenId, mdId);
  } catch (e) {
    snipe.last_error = e.message || "seat layout failed";
    note(snipe, `layout-${ssId}`, `showtime appeared but seat map not ready (${snipe.last_error}) — retrying`);
    return false;
  }
  if (snipe._removing || store.getSnipe(snipe.id) !== snipe) return true;
  if (!Array.isArray(layout) || !layout.length) {
    note(snipe, `layout-empty-${ssId}`, "showtime appeared but seat layout is empty — retrying");
    return false;
  }

  const notes = [];
  const choice = pickDropSeats(layout, snipe.watch, notes);
  if (!choice) {
    snipe.last_error = notes[notes.length - 1] || "no free seats";
    note(snipe, `seats-${ssId}-${snipe.watch.seat_count}`, `showtime found but ${snipe.last_error} — retrying`);
    return false;
  }

  const primary = choice.seats;
  const seatSets = generateSeatSets(primary, layout);
  const price = primary.reduce((a, s) => a + (Number(s.seat_price) || 0), 0);
  const start = Number(show.ss_start_date_time);

  // Materialise the show on the snipe so reserveWithFallback can use the normal path.
  snipe.ss_id = ssId;
  snipe.screen_id = screenId;
  snipe.md_id = mdId;
  snipe.cinema_id = cinemaId;
  snipe.cinema_name = show.cine_name || snipe.cinema_name || "Cinema";
  snipe.screen_name = show.screen_name || snipe.screen_name || "Hall";
  snipe.date = String(show.ss_start_date || "").slice(0, 10) || (Number.isFinite(start) ? new Date(start).toISOString().slice(0, 10) : "");
  snipe.time = show.ss_start_show_time || "";
  snipe.format = show.mf_name || null;
  snipe.seat_sets = seatSets;
  snipe.active_set_index = -1;
  snipe.seat_names = primary.map((s) => s.sl_seat_name);
  snipe.total_price = price;
  snipe.reservation_id = null;
  snipe.hold_sec = null;
  snipe.refresh_count = 0;
  snipe.last_refresh_at = null;
  snipe.next_refresh_at = null;
  snipe.expires_at = null;
  snipe.last_observed_timer = null;
  snipe.last_observed_at = null;
  snipe.consecutive_failures = 0;
  snipe.payment_started_at = null;

  const reserveStart = nowMs();
  const result = await engine.reserveWithFallback(snipe, { layout, fast: true });

  // Removed while the reserve call was in flight: never leak a hold.
  if (snipe._removing || store.getSnipe(snipe.id) !== snipe) {
    if (result.ok && snipe.reservation_id) {
      try {
        await qfx.releaseSeat(snipe.reservation_id);
      } catch (_) {}
      snipe.reservation_id = null;
      snipe.status = "stopped";
    }
    return true;
  }

  if (result.ok) {
    const done = nowMs();
    snipe.status = "active";
    snipe.snagged_at = done;
    snipe.snag_ms = done - pollStart;
    snipe.snag_reserve_ms = done - reserveStart;
    snipe.trigger_failures = 0;
    snipe.watch_hint = null;
    snipe.last_error = null;
    snipe.last_note_key = null;
    snipe.last_detect_key = null;
    snipe.next_poll_at = null;
    if (!snipe.next_refresh_at && snipe.expires_at) {
      snipe.next_refresh_at = snipe.expires_at - REFRESH_LEAD_SEC * 1000;
    }
    for (const n of notes) store.log(snipe, n);
    store.log(
      snipe,
      `DROP SNIPED — ${snipe.seat_names.join(", ")} reserved [rid ${snipe.reservation_id}] in ${snipe.snag_ms} ms (${snipe.format || "Standard"} · ${snipe.date} ${snipe.time} · ${snipe.screen_name})`
    );
    console.log(
      `[snipe ${snipe.id}] DROP SNIPED ${snipe.seat_names.join(",")} rid=${snipe.reservation_id} in ${snipe.snag_ms}ms (${snipe.cinema_name} / ${snipe.screen_name} · ${snipe.date} ${snipe.time})`
    );
    store.saveSnipes();
    return true;
  }

  const failMsg =
    (result.failures && result.failures.length > 1
      ? result.failures.slice(0, 2).join("; ")
      : (result.failures && result.failures[0]) || "reserve failed");
  snipe.trigger_failures = (snipe.trigger_failures || 0) + 1;
  snipe.last_error = failMsg;
  note(snipe, `reserve-fail-${ssId}-${failMsg}`, `instant reserve not accepted yet (${failMsg}) — retrying`);
  return false;
}

async function watchSnipe(snipe) {
  if (!snipe || snipe.kind !== "drop" || snipe.status !== "armed") return;
  const pollStart = nowMs();
  snipe.poll_count = (snipe.poll_count || 0) + 1;

  let records;
  try {
    records = await qfx.movieShows(snipe.movie_id);
  } catch (e) {
    const now = nowMs();
    snipe.poll_errors = (snipe.poll_errors || 0) + 1;
    snipe.last_poll_at = now;
    snipe.last_error = e.message || "showtime check failed";
    note(snipe, `poll-error-${snipe.last_error}`, `showtime check failed (${snipe.last_error}) — retrying`);
    snipe.next_poll_at = now + Math.min(5000, 600 * 2 ** Math.min(3, snipe.poll_errors - 1));
    store.saveSnipes();
    return;
  }

  if (snipe._removing || store.getSnipe(snipe.id) !== snipe) return;
  const now = nowMs();
  snipe.poll_errors = 0;
  snipe.last_poll_at = now;
  snipe.last_poll_ms = now - pollStart;

  const list = Array.isArray(records) ? records : [];
  const candidates = selectCandidates(list, snipe.watch, now);
  snipe.schedule_shows = candidates.length;

  if (!candidates.length) {
    snipe.watch_hint = snipe.trigger_failures ? snipe.watch_hint || "watching for showtimes" : "watching for showtimes";
    snipe.last_detect_key = null;
    snipe.next_poll_at = now + pollInterval(snipe);
    if (snipe.poll_count % 10 === 0) store.saveSnipes();
    return;
  }

  const dkey = candidates
    .slice(0, DROP_QUEUE_LIMIT)
    .map((c) => c.ss_id)
    .join(",");
  if (snipe.last_detect_key !== dkey) {
    snipe.last_detect_key = dkey;
    snipe.last_note_key = null;
    store.log(snipe, `showtimes detected — ${candidates.length} matching show(s); attempting instant reserve`);
  }
  snipe.watch_hint = "showtimes live — snagging seats";

  let tried = 0;
  for (const cand of candidates) {
    if (tried >= DROP_QUEUE_LIMIT) break;
    if (snipe._removing || store.getSnipe(snipe.id) !== snipe) return;
    tried++;
    const stop = await trySnag(snipe, cand, pollStart);
    if (stop) return;
  }

  // Shows exist but seats were not secured yet: retry hot with a small backoff.
  snipe.next_poll_at = nowMs() + Math.min(2500, 250 + 250 * (snipe.trigger_failures || 0));
  store.saveSnipes();
}

/** Checks armed drops every 100 ms; each watch polls on its own adaptive cadence. */
function tick() {
  if (!booted) return;
  const now = nowMs();
  for (const snipe of store.allSnipes()) {
    if (snipe.kind !== "drop" || snipe.status !== "armed" || snipe._removing) continue;
    if (snipe.next_poll_at && now < snipe.next_poll_at) continue;
    engine.lockedRun(snipe, () => watchSnipe(snipe)).catch(() => {});
  }
}

/** Immediate check (used by "Check now" and tests). */
async function pollNow(snipe) {
  if (!snipe || snipe.kind !== "drop" || snipe.status !== "armed") return false;
  snipe.next_poll_at = 0;
  return engine.lockedRun(snipe, () => watchSnipe(snipe));
}

function start() {
  booted = true;
  setInterval(tick, TICK_MS);
}

module.exports = { create, start, tick, pollNow, selectCandidates, pickDropSeats, watchSnipe };
