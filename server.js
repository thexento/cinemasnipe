#!/usr/bin/env node
/**
 * QFX Cinemas Ticket Sniper — entry point.
 *
 * Seeds the store, starts the HTTP app and the sniper engine. The actual logic lives in:
 *   src/config.js          paths, QFX endpoints, timing policy, token config
 *   src/app.js             HTTP dispatcher + static file serving
 *   src/routes/            config, catalog and snipe API handlers
 *   src/qfx/               QFX API client, catalog/schedule cache, seat map
 *   src/sniper/            hold engine + persisted snipe store
 *   src/utils/             HTTP, crypto, seat-set and time helpers
 *
 * See README.md for usage and FINDINGS.md for the verified API behaviour behind it.
 */
"use strict";

const { PORT, HOST, config, DEFAULT_TOKEN } = require("./src/config");
const { createServer } = require("./src/app");
const store = require("./src/sniper/store");
const engine = require("./src/sniper/engine");
const drop = require("./src/sniper/drop");

store.loadSnipes();
const server = createServer();

server.listen(PORT, HOST, () => {
  console.log(`QFX Sniper running at http://localhost:${PORT}`);
  console.log(
    `API key: ${config.token === DEFAULT_TOKEN ? "built-in public QFX key" : "custom token from config.json"} (${(config.token || "").slice(0, 14)}…)`
  );
  engine.start();
  // Resume armed drop watches from disk (the engine skips them).
  drop.start();
});
