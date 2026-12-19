/**
 * Snipe store: in-memory list persisted to snipes.json, plus the public
 * serialization and activity log helpers shared by engine and routes.
 */
"use strict";

const fs = require("fs");
const { SNIPES_FILE, QFX_WEB } = require("../config");
const { nowMs } = require("../utils/time");

/** @type {import("./engine").Snipe[]} */
let snipes = [];
let snipeSeq = 1;
let saveTimer = null;

function loadSnipes() {
  try {
    if (fs.existsSync(SNIPES_FILE)) {
      const data = JSON.parse(fs.readFileSync(SNIPES_FILE, "utf8"));
      snipes = Array.isArray(data.snipes) ? data.snipes : [];
      snipeSeq = Number(data.seq) || snipes.length + 1;
      for (const s of snipes) {
        if (!s.kind) s.kind = "hold";
        delete s._removing;
        if (s.kind === "drop" && s.status === "armed") s.next_poll_at = 0;
      }
    }
  } catch (e) {
    console.error("[snipes] load failed:", e.message);
    snipes = [];
  }
}

function saveSnipes() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.writeFile(SNIPES_FILE, JSON.stringify({ seq: snipeSeq, snipes }, null, 2), (err) => {
        if (err) console.error("[snipes] save failed:", err.message);
      });
    } catch (e) {
      console.error("[snipes] save failed:", e.message);
    }
  }, 150);
}

const allSnipes = () => snipes;
const getSnipe = (id) => snipes.find((s) => s.id === Number(id)) || null;
const nextSnipeId = () => snipeSeq++;

function addSnipe(snipe) {
  snipes.push(snipe);
  saveSnipes();
}

function removeSnipe(id) {
  snipes = snipes.filter((s) => s.id !== Number(id));
  saveSnipes();
}

function log(snipe, msg) {
  if (!Array.isArray(snipe.log)) snipe.log = [];
  snipe.log.push({ t: nowMs(), msg });
  if (snipe.log.length > 40) snipe.log.splice(0, snipe.log.length - 40);
}

/** Wire-safe view of a snipe with live countdown fields computed against server time. */
function publicSnipe(s) {
  const now = nowMs();
  const counting = s.reservation_id && s.expires_at && !["paid", "stopped", "lost"].includes(s.status);
  return {
    id: s.id,
    kind: s.kind || "hold",
    label: s.label || null,
    created_at: s.created_at,
    movie_id: s.movie_id != null ? s.movie_id : null,
    release_date: s.release_date || null,
    watch: s.watch || null,
    poll_count: s.poll_count || 0,
    last_poll_at: s.last_poll_at || null,
    last_poll_ms: s.last_poll_ms != null ? s.last_poll_ms : null,
    schedule_shows: s.schedule_shows || 0,
    watch_hint: s.watch_hint || null,
    snagged_at: s.snagged_at || null,
    snag_ms: s.snag_ms != null ? s.snag_ms : null,
    snag_reserve_ms: s.snag_reserve_ms != null ? s.snag_reserve_ms : null,
    trigger_failures: s.trigger_failures || 0,
    movie_title: s.movie_title,
    cinema_name: s.cinema_name,
    screen_name: s.screen_name,
    date: s.date,
    time: s.time,
    format: s.format || null,
    ss_id: s.ss_id,
    screen_id: s.screen_id,
    md_id: s.md_id,
    cinema_id: s.cinema_id,
    seat_sets: s.seat_sets,
    active_set_index: s.active_set_index,
    seat_names: s.seat_names,
    total_price: s.total_price,
    reservation_id: s.reservation_id || null,
    hold_sec: s.hold_sec || null,
    status: s.status,
    refresh_count: s.refresh_count || 0,
    last_refresh_at: s.last_refresh_at || null,
    next_refresh_at: s.next_refresh_at || null,
    expires_at: s.expires_at || null,
    last_error: s.last_error || null,
    consecutive_failures: s.consecutive_failures || 0,
    payment_started_at: s.payment_started_at || null,
    seconds_left: counting ? Math.max(0, Math.round((s.expires_at - now) / 1000)) : null,
    seconds_to_refresh: s.next_refresh_at ? Math.max(0, Math.round((s.next_refresh_at - now) / 1000)) : null,
    pay_url: s.reservation_id ? `${QFX_WEB}/payment/${s.reservation_id}/1` : null,
    backup_count: Math.max(0, (s.seat_sets ? s.seat_sets.length : 1) - 1),
    log: (s.log || []).slice(-12),
  };
}

module.exports = {
  loadSnipes,
  saveSnipes,
  allSnipes,
  getSnipe,
  nextSnipeId,
  addSnipe,
  removeSnipe,
  log,
  publicSnipe,
};
