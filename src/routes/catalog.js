/**
 * Catalog routes: movies, cinemas, schedules, live seat maps and backup-set previews.
 */
"use strict";

const { qfx } = require("../qfx/client");
const { getMovies, getCinemas, getCinemaHalls, getMovieSchedule } = require("../qfx/catalog");
const { getSeatMap, getScreenReferenceLayout } = require("../qfx/seats");
const { isSeatFree, generateSeatSets } = require("../utils/seatSets");
const { sendJson, readBody } = require("../utils/http");

module.exports = async function handleCatalog(req, res, url, p) {
  let m;

  if (p === "/api/cinemas" && req.method === "GET") {
    sendJson(res, 200, await getCinemas());
    return true;
  }

  if (p === "/api/movies" && req.method === "GET") {
    sendJson(res, 200, await getMovies());
    return true;
  }

  if ((m = p.match(/^\/api\/movies\/(\d+)\/schedule$/)) && req.method === "GET") {
    sendJson(res, 200, await getMovieSchedule(m[1]));
    return true;
  }

  if ((m = p.match(/^\/api\/cinemas\/(\d+)\/halls$/)) && req.method === "GET") {
    try {
      sendJson(res, 200, await getCinemaHalls(m[1]));
    } catch (e) {
      sendJson(res, 502, { error: "Could not fetch halls for this cinema: " + e.message });
    }
    return true;
  }

  if (p === "/api/screen-layout" && req.method === "GET") {
    const cinemaId = Number(url.searchParams.get("cinema_id"));
    const screenId = Number(url.searchParams.get("screen_id"));
    if (!cinemaId || !screenId) {
      sendJson(res, 400, { error: "cinema_id and screen_id required" });
      return true;
    }
    try {
      sendJson(res, 200, await getScreenReferenceLayout(cinemaId, screenId));
    } catch (e) {
      sendJson(res, 502, { error: "Could not load the hall seat plan: " + e.message });
    }
    return true;
  }

  if (p === "/api/seats" && req.method === "GET") {
    const ssId = Number(url.searchParams.get("ss_id"));
    const screenId = Number(url.searchParams.get("screen_id"));
    const mdId = Number(url.searchParams.get("md_id"));
    if (!ssId || !screenId || !mdId) {
      sendJson(res, 400, { error: "ss_id, screen_id, md_id required" });
      return true;
    }
    sendJson(res, 200, await getSeatMap(ssId, screenId, mdId));
    return true;
  }

  if (p === "/api/seat-sets/preview" && req.method === "POST") {
    const body = await readBody(req);
    const ss_id = Number(body.ss_id);
    const screen_id = Number(body.screen_id);
    const md_id = Number(body.md_id);
    const slIds = Array.isArray(body.seats)
      ? [...new Set(body.seats.map(Number).filter((n) => Number.isSafeInteger(n)))]
      : [];
    if (!ss_id || !screen_id || !md_id || !slIds.length) {
      sendJson(res, 400, { error: "ss_id, screen_id, md_id and seats[] required" });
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
      sendJson(res, 400, { error: "Some selected seats are not in the live layout" });
      return true;
    }
    const bad = primary.find((s) => !isSeatFree(s));
    if (bad) {
      sendJson(res, 400, { error: `Seat ${bad.sl_seat_name || bad.sl_id} is no longer available` });
      return true;
    }
    const sets = generateSeatSets(primary, layout);
    sendJson(res, 200, {
      seat_sets: sets.map((s, i) => ({
        index: i,
        source: s.source,
        sl_ids: s.sl_ids,
        names: s.names,
      })),
      price: primary.reduce((a, s) => a + (Number(s.seat_price) || 0), 0),
    });
    return true;
  }

  return false;
};
