/**
 * Tiny HTTP helpers: JSON responses, request body parsing, static file serving.
 */
"use strict";

const fs = require("fs");
const path = require("path");

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function sendJson(res, code, obj) {
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      data += chunk;
      if (data.length > 5e6) {
        settled = true;
        reject(new HttpError(413, "request body too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (_) {
        reject(new HttpError(400, "invalid JSON body"));
      }
    });
    req.on("error", (e) => {
      if (settled) return;
      settled = true;
      reject(e);
    });
  });
}

/**
 * Serves a file from publicDir. Unknown paths fall back to index.html so the
 * single-page app still loads on client-side routes.
 */
async function serveStatic(res, pathname, publicDir) {
  let rel = pathname === "/" ? "/index.html" : pathname;
  try {
    rel = decodeURIComponent(rel);
  } catch (_) {}
  const full = path.normalize(path.join(publicDir, rel));
  if (full !== publicDir && !full.startsWith(publicDir + path.sep)) {
    throw new HttpError(403, "forbidden");
  }

  let data;
  try {
    data = await fs.promises.readFile(full);
  } catch (err) {
    if (err.code !== "ENOENT" && err.code !== "EISDIR" && err.code !== "ENOTDIR") throw err;
    try {
      data = await fs.promises.readFile(path.join(publicDir, "index.html"));
    } catch (_) {
      throw new HttpError(404, "not found");
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
    res.end(data);
    return;
  }

  res.writeHead(200, {
    "Content-Type": MIME[path.extname(full)] || "application/octet-stream",
    "Cache-Control": "no-cache",
  });
  res.end(data);
}

module.exports = { HttpError, sendJson, readBody, serveStatic };
