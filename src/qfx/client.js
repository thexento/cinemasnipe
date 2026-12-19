/**
 * Low-level QFX API client: auth headers, retries for transient failures and the
 * handful of endpoints the sniper needs.
 */
"use strict";

const { QFX_API, QFX_WEB, config } = require("../config");
const { sleep } = require("../utils/time");
const { encryptPayload } = require("../utils/crypto");

class ApiError extends Error {
  constructor(message, transient) {
    super(message);
    this.transient = transient !== false;
  }
}

/** fetch wrapper: adds QFX headers, returns parsed JSON, retries transient failures. */
async function httpJson(url, options = {}) {
  const { retries = 1, timeoutMs = 20000, headers: extraHeaders, ...fetchOpts } = options;
  const headers = {
    Authorization: config.token,
    Accept: "application/json, text/plain, */*",
    Origin: QFX_WEB,
    Referer: QFX_WEB + "/",
    "User-Agent":
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36",
    ...(extraHeaders || {}),
  };
  if (fetchOpts.body !== undefined) headers["Content-Type"] = "application/json;charset=UTF-8";
  let lastErr = null;
  const attempts = Math.max(1, retries);
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await fetch(url, { ...fetchOpts, headers, signal: AbortSignal.timeout(timeoutMs) });
      const text = await r.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch (_) {}
      if (json === null) {
        // CDN occasionally answers with an HTML error page — treat as transient
        lastErr = new ApiError(`non-JSON response (HTTP ${r.status})`, true);
      } else {
        return { http: r.status, json };
      }
    } catch (e) {
      lastErr = new ApiError(
        e.name === "TimeoutError" || e.name === "AbortError" ? "request timed out" : e.message || "network error",
        true
      );
    }
    if (i + 1 < attempts) await sleep(500 * (i + 1));
  }
  throw lastErr || new ApiError("request failed");
}

const qfx = {
  async comingSoonMovies() {
    const { json } = await httpJson(`${QFX_API}/api/v3/external/coming-soon-movies`, { retries: 2 });
    return json?.Records?.data ?? [];
  },
  async availableMovieShows() {
    const { json } = await httpJson(`${QFX_API}/api/v3/external/available-movie-shows/`, { retries: 2 });
    return json?.Records ?? [];
  },
  /**
   * Compact per-movie schedule: ~2 KB with no shows, then one record per show.
   * This is what a drop sniper polls rapidly before tickets go on sale.
   */
  async movieShows(movieId) {
    const { json } = await httpJson(`${QFX_API}/api/v3/external/movie-shows/${movieId}`, {
      retries: 1,
      timeoutMs: 6000,
    });
    return json?.Records?.data ?? [];
  },
  async auditoriumList(cinemaId) {
    const { json } = await httpJson(`${QFX_API}/api/v3/external/auditorium-list/${cinemaId}`, { retries: 2 });
    return json?.Records ?? [];
  },
  async cinemas() {
    const { json } = await httpJson(`${QFX_API}/api/v3/external/cinemas`, { retries: 2 });
    return json?.Records ?? [];
  },
  async seatLayout(ssId, screenId, mdId) {
    const { json } = await httpJson(
      `${QFX_API}/api/v3/external/seat-layout/${ssId}?screen_id=${screenId}&ss_id=${ssId}&md_id=${mdId}&type_seat_show=1`,
      { retries: 2 }
    );
    if (!json?.status || !Array.isArray(json.Records)) throw new ApiError(json?.message || "seat layout failed", true);
    return json.Records;
  },
  async reserveSeats(payload) {
    const body = await encryptPayload(payload);
    const { json } = await httpJson(`${QFX_API}/api/v3/external/reserve-seats`, { method: "POST", body });
    return json ?? {};
  },
  async reservationDetails(rid) {
    const { json } = await httpJson(`${QFX_API}/api/v3/external/reservation-details/${rid}`, { retries: 2 });
    return json ?? {};
  },
  async releaseSeat(rid) {
    const { json } = await httpJson(`${QFX_API}/api/v3/external/release-seat`, {
      method: "POST",
      body: JSON.stringify({ reservation_id: rid }),
    });
    return json ?? {};
  },
};

module.exports = { qfx, ApiError, httpJson };
