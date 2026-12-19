/**
 * Central configuration: paths, QFX endpoints, timing policy and the runtime token.
 */
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const PUBLIC_DIR = path.join(ROOT, "public");
const CONFIG_FILE = path.join(ROOT, "config.json");
const SNIPES_FILE = path.join(ROOT, "snipes.json");

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";

const QFX_API = "https://website-api.qfxcinemas.com";
const QFX_WEB = "https://www.qfxcinemas.com";
const QFX_IMG = "https://qfx-images.qfxcinemas.com/";

// The site's built-in public API key (hard-coded in the qfxcinemas.com bundle).
const DEFAULT_TOKEN =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ0b2tlbiI6IjBmZDc1OWM2LTczMTYtNDdlZi1iZmYyLTg3ZWYwNTYxYWUxMCIsImlhdCI6MTc2MDQ3MDMzMX0.wkfUdwL5dZB3iPf_JeaLNI1GvtzqAXBntuu1AAtkwLk";

// Timing policy (based on verified API behaviour — see FINDINGS.md)
const REFRESH_LEAD_SEC = 90;         // refresh a hold when <=90 s remain (900 s hold -> ~13.5 min cadence)
const HEALTH_EVERY_MS = 5000;        // poll reservation-details for paid / payment-init detection
const JUMP_THRESHOLD_SEC = 10;       // timer jump larger than this = external payment init reset the hold
const PAYING_AUTO_RESUME_SEC = 300;  // PAY NOW window: auto-resume holding if no payment started and <=5 min left
const LOST_AFTER_FAILURES = 40;      // consecutive failed cycles before giving up on a snipe
const MOVIE_CACHE_MS = 60000;
const CINEMA_CACHE_MS = 3600000;
const SCHEDULE_CACHE_MS = 30000;
const MAX_BACKUP_SETS = 6;
const MAX_SEATS_PER_SNIPE = 12;
const RETRY_DELAYS_MS = [2000, 5000, 10000, 20000, 30000];

// Drop sniping (coming-soon movies): poll the tiny per-movie schedule endpoint fast.
// Within 4 days of release (or once shows start appearing) poll hot; otherwise idle.
const DROP_POLL_HOT_MS = 300;
const DROP_POLL_IDLE_MS = 700;
const DROP_HOT_WINDOW_MS = 4 * 24 * 3600 * 1000;
const DROP_QUEUE_LIMIT = 5; // candidate shows tried per watch tick
const DEFAULT_FORMAT_PRIORITY = [
  "Laser 3D Atmos",
  "Laser 3D DTS:X",
  "Laser 3D Auromax",
  "Laser Atmos",
  "Laser DTS:X",
  "Laser Auromax",
  "Laser 3D",
  "3D Atmos",
  "Atmos",
  "3D",
  "4K",
  "2D",
  "Standard",
];
const DEFAULT_HOLD_SEC = 900;

// Runtime token overrides saved through the UI (config.json).
const config = { token: process.env.QFX_TOKEN || DEFAULT_TOKEN };
try {
  if (fs.existsSync(CONFIG_FILE)) Object.assign(config, JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")));
} catch (e) {
  console.error("[config] failed to read config.json:", e.message);
}

function saveConfig() {
  fs.writeFile(CONFIG_FILE, JSON.stringify(config, null, 2), () => {});
}

module.exports = {
  ROOT,
  PUBLIC_DIR,
  CONFIG_FILE,
  SNIPES_FILE,
  PORT,
  HOST,
  QFX_API,
  QFX_WEB,
  QFX_IMG,
  DEFAULT_TOKEN,
  REFRESH_LEAD_SEC,
  HEALTH_EVERY_MS,
  JUMP_THRESHOLD_SEC,
  PAYING_AUTO_RESUME_SEC,
  LOST_AFTER_FAILURES,
  MOVIE_CACHE_MS,
  CINEMA_CACHE_MS,
  SCHEDULE_CACHE_MS,
  MAX_BACKUP_SETS,
  MAX_SEATS_PER_SNIPE,
  RETRY_DELAYS_MS,
  DROP_POLL_HOT_MS,
  DROP_POLL_IDLE_MS,
  DROP_HOT_WINDOW_MS,
  DROP_QUEUE_LIMIT,
  DEFAULT_FORMAT_PRIORITY,
  DEFAULT_HOLD_SEC,
  config,
  saveConfig,
};
