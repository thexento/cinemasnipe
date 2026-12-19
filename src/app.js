/**
 * HTTP application: dispatches /api routes to their handlers and serves the SPA.
 */
"use strict";

const http = require("http");
const { PUBLIC_DIR } = require("./config");
const { HttpError, sendJson, serveStatic } = require("./utils/http");

const routes = [
  require("./routes/config"),
  require("./routes/catalog"),
  require("./routes/drops"),
  require("./routes/snipes"),
];

function createServer() {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
      const p = url.pathname;

      for (const handle of routes) {
        if (await handle(req, res, url, p)) return;
      }

      if (req.method === "GET" && !p.startsWith("/api/")) {
        await serveStatic(res, p, PUBLIC_DIR);
        return;
      }

      sendJson(res, 404, { error: "not found" });
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status >= 500) console.error("[http]", e.message || e);
      if (!res.headersSent) sendJson(res, status, { error: e.message || "internal error" });
      else res.end();
    }
  });
}

module.exports = { createServer };
