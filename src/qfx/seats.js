/**
 * Live seat map for a show, trimmed and classified for the UI.
 */
"use strict";

const { qfx } = require("./client");
const { nowMs } = require("../utils/time");

const refCache = new Map(); // `${cinemaId}:${screenId}` -> { at, data }
const REF_CACHE_MS = 10 * 60 * 1000;

/**
 * srt (seat_reserve_type_id) mapping:
 *   1 -> available, 2 -> gap, 8 -> held, booked -> booked, anything else -> blocked.
 */
function classifySeat(s) {
  const srt = Number(s.seat_reserve_type_id);
  if (!s.sl_seat_name || srt === 2) return "gap";
  if (s.is_booking_done === true) return "booked";
  if (srt === 8) return "held";
  if (srt !== 1) return "blocked";
  return "available";
}

async function getSeatMap(ssId, screenId, mdId) {
  const records = await qfx.seatLayout(ssId, screenId, mdId);
  const seats = records.map((s) => ({
    sl_id: Number(s.sl_id),
    name: s.sl_seat_name || null,
    row: Number(s.sl_row_num),
    col: Number(s.sl_col_num),
    sst_id: s.sst_id,
    seat_type: s.sst_seat_type || null,
    color: s.sst_seat_color_code || null,
    price: s.seat_price != null ? Number(s.seat_price) : null,
    status: classifySeat(s),
    reserve_type: Number(s.seat_reserve_type_id),
  }));

  const types = new Map();
  let maxRow = 0;
  let maxCol = 0;
  for (const s of seats) {
    maxRow = Math.max(maxRow, s.row);
    maxCol = Math.max(maxCol, s.col);
    if (s.status === "gap" || !s.seat_type) continue;
    const t = types.get(s.sst_id) || { sst_id: s.sst_id, seat_type: s.seat_type, color: s.color, price: s.price, count: 0 };
    t.count += 1;
    if (s.price != null && (t.price == null || s.price < t.price)) t.price = s.price;
    types.set(s.sst_id, t);
  }

  return {
    seats,
    meta: {
      rows: maxRow,
      cols: maxCol,
      seat_types: [...types.values()].sort((a, b) => (b.price || 0) - (a.price || 0)),
      total: seats.filter((s) => s.status !== "gap").length,
      available: seats.filter((s) => s.status === "available").length,
    },
  };
}

/**
 * Show a physical hall's seat plan before a coming-soon movie has showtimes:
 * borrow a future show playing in the same screen (any movie) for its physical
 * layout, seat types and reference prices.
 *
 * A coming-soon movie has no bookings yet, so the live availability of the
 * borrowed show is irrelevant (and usually picked clean). Every real seat is
 * returned as `available` so callers can plan preferred seats against the full
 * hall; the sniper re-reads live status for the real show at drop time.
 */
function asDropPreviewLayout(layout) {
  const seats = layout.seats.map((s) =>
    s.status === "gap" ? s : { ...s, status: "available", reserve_type: 1 }
  );
  const total = seats.filter((s) => s.status !== "gap").length;
  return {
    seats,
    meta: { ...layout.meta, total, available: total },
  };
}

async function getScreenReferenceLayout(cinemaId, screenId) {
  const cid = Number(cinemaId);
  const sid = Number(screenId);
  const key = `${cid}:${sid}`;
  const hit = refCache.get(key);
  if (hit && nowMs() - hit.at < REF_CACHE_MS) return hit.data;

  const now = nowMs();
  const movies = await qfx.availableMovieShows();
  const bySs = new Map();
  for (const m of Array.isArray(movies) ? movies : []) {
    for (const sc of m.screens || []) {
      for (const dg of sc.shows || []) {
        for (const sh of dg.shows || []) {
          if (Number(sh.screen_id) !== sid || Number(sh.cinema_id) !== cid) continue;
          const ss = Number(sh.ss_id);
          const md = Number(sh.movie_details_id);
          const start = Number(sh.ss_start_date_time) || 0;
          if (!ss || !md || start < now + 5 * 60 * 1000) continue;
          if (!bySs.has(ss)) {
            bySs.set(ss, {
              ss_id: ss,
              screen_id: sid,
              md_id: md,
              start,
              date: dg.date || null,
              time: sh.ss_start_show_time || null,
              format: sh.mf_name || null,
              movie_title: m.original_movie_title || m.movie_title || null,
            });
          }
        }
      }
    }
  }
  const candidates = [...bySs.values()].sort((a, b) => a.start - b.start);

  let data = null;
  for (const ref of candidates.slice(0, 3)) {
    try {
      const layout = await getSeatMap(ref.ss_id, sid, ref.md_id);
      if (layout && layout.meta && layout.meta.total > 0) {
        data = {
          cinema_id: cid,
          screen_id: sid,
          preview: true,
          reference: {
            movie_title: ref.movie_title,
            date: ref.date,
            time: ref.time,
            format: ref.format,
            ss_id: ref.ss_id,
          },
          layout: asDropPreviewLayout(layout),
          message: null,
        };
        break;
      }
    } catch (e) {
      console.warn(`[screen-layout] reference ${cid}:${sid} show ${ref.ss_id} failed:`, e.message);
    }
  }
  if (!data) {
    data = {
      cinema_id: cid,
      screen_id: sid,
      preview: true,
      reference: null,
      layout: null,
      message:
        "No showtime exists in this hall yet, so there is no seat plan to preview. The sniper will auto-pick the best seats from the live layout when tickets open.",
    };
  }
  refCache.set(key, { at: nowMs(), data });
  return data;
}

module.exports = { getSeatMap, classifySeat, getScreenReferenceLayout, asDropPreviewLayout };
