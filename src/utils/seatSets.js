/**
 * Seat availability + automatic backup cluster selection.
 */
"use strict";

const { MAX_BACKUP_SETS, MAX_SEATS_PER_SNIPE } = require("../config");

/** A seat that can be reserved right now (srt 1 = free, named, not booked). */
function isSeatFree(s) {
  return !!s && !!s.sl_seat_name && s.is_booking_done !== true && Number(s.seat_reserve_type_id) === 1;
}

/**
 * Build the priority-ordered candidate seat sets for a snipe:
 *   set 0 = the user's primary seats, then automatic backups (available contiguous
 *   clusters of the same seat type, nearest to the primary first).
 *
 * @returns {{sl_ids:number[], names:string[], source:"primary"|"backup"}[]}
 */
function generateSeatSets(primary, layout) {
  const N = primary.length;
  const primaryIds = new Set(primary.map((s) => Number(s.sl_id)));
  const typeCounts = new Map();
  for (const s of primary) typeCounts.set(s.sst_id, (typeCounts.get(s.sst_id) || 0) + 1);
  const dominantType = [...typeCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const avg = (arr) => arr.reduce((a, b) => a + b, 0) / (arr.length || 1);
  const pRow = avg(primary.map((s) => Number(s.sl_row_num)));
  const pCol = avg(primary.map((s) => Number(s.sl_col_num)));

  const rowsMap = new Map();
  for (const s of layout) {
    if (!isSeatFree(s) || primaryIds.has(Number(s.sl_id))) continue;
    const r = Number(s.sl_row_num);
    if (!rowsMap.has(r)) rowsMap.set(r, []);
    rowsMap.get(r).push(s);
  }

  const candidates = [];
  for (const [row, arr] of rowsMap) {
    arr.sort((a, b) => Number(a.sl_col_num) - Number(b.sl_col_num));
    const flush = (start, end) => {
      const run = arr.slice(start, end);
      if (run.length < N) return;
      for (let k = 0; k + N <= run.length; k++) {
        const win = run.slice(k, k + N);
        const mismatch = win.reduce((acc, s) => acc + (s.sst_id === dominantType ? 0 : 1), 0);
        const cCol = avg(win.map((s) => Number(s.sl_col_num)));
        const score = Math.abs(row - pRow) * 10 + Math.abs(cCol - pCol) + mismatch * 100;
        candidates.push({ score, seats: win });
      }
    };
    let start = 0;
    for (let i = 1; i <= arr.length; i++) {
      const prev = arr[i - 1];
      const cur = arr[i];
      const continues =
        i < arr.length &&
        cur &&
        prev &&
        Number(cur.sl_col_num) === Number(prev.sl_col_num) + 1 &&
        cur.sst_id === prev.sst_id &&
        Number(cur.sl_row_num) === Number(prev.sl_row_num);
      if (!continues) {
        flush(start, i);
        start = i;
      }
    }
  }
  candidates.sort((a, b) => a.score - b.score);

  const sets = [
    { sl_ids: primary.map((s) => Number(s.sl_id)), names: primary.map((s) => s.sl_seat_name), source: "primary" },
  ];
  const seen = new Set([sets[0].sl_ids.slice().sort((a, b) => a - b).join(",")]);
  for (const c of candidates) {
    const ids = c.seats.map((s) => Number(s.sl_id));
    const key = ids.slice().sort((a, b) => a - b).join(",");
    if (seen.has(key)) continue;
    seen.add(key);
    sets.push({ sl_ids: ids, names: c.seats.map((s) => s.sl_seat_name), source: "backup" });
    if (sets.length >= 1 + MAX_BACKUP_SETS) break;
  }
  return sets;
}

/**
 * Pick the best available block of `count` seats from a raw QFX seat layout.
 * Mirrors the frontend auto-pick: centre horizontally, ~58% back in the hall,
 * contiguous seats of the same type, optionally preferring a seat type name.
 *
 * @param {object[]} layout raw QFX seat records
 * @param {number} count number of seats wanted
 * @param {{seatType?: string|null}} [opts]
 * @returns {object[]} chosen seats in row/col order (empty if not enough free)
 */
function pickBestSeats(layout, count, opts = {}) {
  const N = Math.max(1, Math.min(MAX_SEATS_PER_SNIPE, Number(count) || 1));
  const pref = opts.seatType ? String(opts.seatType).trim().toLowerCase() : "";
  const all = Array.isArray(layout) ? layout : [];
  const avail = all.filter(isSeatFree);
  if (avail.length < N) return [];

  let rows = 0;
  let cols = 0;
  for (const s of all) {
    rows = Math.max(rows, Number(s.sl_row_num) || 0);
    cols = Math.max(cols, Number(s.sl_col_num) || 0);
  }
  const targetRow = Math.max(1, rows * 0.58);
  const targetCol = (cols + 1) / 2;
  const typeName = (s) => String(s.sst_seat_type || "").trim().toLowerCase();
  const mismatch = (s) => (pref && typeName(s) !== pref ? 1 : 0);

  const byRow = new Map();
  for (const s of avail) {
    const r = Number(s.sl_row_num);
    if (!byRow.has(r)) byRow.set(r, []);
    byRow.get(r).push(s);
  }

  let best = null;
  let bestScore = Infinity;
  for (const [row, list] of byRow) {
    list.sort((a, b) => Number(a.sl_col_num) - Number(b.sl_col_num));
    let start = 0;
    for (let i = 1; i <= list.length; i++) {
      const prev = list[i - 1];
      const cur = list[i];
      const continues =
        !!cur &&
        Number(cur.sl_col_num) === Number(prev.sl_col_num) + 1 &&
        cur.sst_id === prev.sst_id &&
        Number(cur.sl_row_num) === Number(prev.sl_row_num);
      if (!continues) {
        const run = list.slice(start, i);
        if (run.length >= N) {
          for (let k = 0; k + N <= run.length; k++) {
            const win = run.slice(k, k + N);
            const avgCol = (Number(win[0].sl_col_num) + Number(win[N - 1].sl_col_num)) / 2;
            const mm = win.reduce((acc, s) => acc + mismatch(s), 0);
            const score = mm * 1e6 + Math.abs(row - targetRow) * 1000 + Math.abs(avgCol - targetCol) * 10;
            if (score < bestScore) {
              bestScore = score;
              best = win;
            }
          }
        }
        start = i;
      }
    }
  }

  if (!best) {
    const score = (s) =>
      mismatch(s) * 1e6 +
      Math.abs(Number(s.sl_row_num) - targetRow) * 1000 +
      Math.abs(Number(s.sl_col_num) - targetCol) * 10;
    best = avail
      .slice()
      .sort((a, b) => score(a) - score(b) || Number(a.sl_id) - Number(b.sl_id))
      .slice(0, N);
  }
  return best
    .slice()
    .sort((a, b) => Number(a.sl_row_num) - Number(b.sl_row_num) || Number(a.sl_col_num) - Number(b.sl_col_num));
}

module.exports = { isSeatFree, generateSeatSets, pickBestSeats };
