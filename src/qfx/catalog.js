/**
 * QFX catalog: movies (now showing + coming soon), cinemas/cities and per-movie schedules.
 * Results are cached in memory for a short time so the UI stays snappy.
 */
"use strict";

const { QFX_IMG, MOVIE_CACHE_MS, CINEMA_CACHE_MS, SCHEDULE_CACHE_MS } = require("../config");
const { qfx } = require("./client");
const { nowMs } = require("../utils/time");

// Many QFX cinemas expose null cinema_latitude/longitude — fall back to city centroids
// so geolocation auto-detect works for every location.
const CITY_COORDS = {
  29790: [27.7172, 85.324], // Kathmandu
  29822: [27.7008, 83.4489], // Butwal
  48365: [28.05, 81.6167], // Nepalgunj
  1160: [27.6833, 84.4333], // Narayangarh
  48366: [26.6333, 88.0], // Birtamode
  48367: [27.9833, 84.2833], // Damauli
  29820: [26.6633, 87.275], // Itahari
  48371: [27.0104, 84.877], // Birgunj
  29805: [28.2096, 83.9856], // Pokhara
};

const cache = { movies: null, moviesAt: 0, cinemas: null, cinemasAt: 0 };
const scheduleCache = new Map(); // movieId -> { at, data }
const hallCache = new Map(); // cinemaId -> { at, data }

function posterUrl(raw) {
  if (!raw) return null;
  if (raw.startsWith("http")) return raw;
  return QFX_IMG + String(raw).replace(/^\/+/, "");
}

/** Now-showing + coming-soon lists, merged by movie id. */
async function getMovies() {
  if (cache.movies && nowMs() - cache.moviesAt < MOVIE_CACHE_MS) return cache.movies;
  const [soon, showing] = await Promise.all([qfx.comingSoonMovies(), qfx.availableMovieShows()]);

  const soonList = (Array.isArray(soon) ? soon : []).map((m) => {
    const content = (m.altMovieContent && m.altMovieContent[0]) || {};
    return {
      movie_id: Number(m.movie_id),
      title: m.movie_title || m.alternate_movie_name_language || "Unknown",
      poster: posterUrl(content.original_artwork || content.artwork || m.md_thumbnail_url),
      release_date: m.mrrdr_release_date || m.original_release_date || null,
      rating: m.rating && m.rating !== "N/A" ? m.rating : null,
      genres: m.genre_name || null,
      runtime: m.mrrdr_runtime || null,
      format: m.format_name || m.mf_name || null,
      show_count: 0,
      has_shows: false,
      source: "coming-soon",
    };
  });

  const showingList = (Array.isArray(showing) ? showing : []).map((m) => {
    const content = (m.movie_content && m.movie_content[0]) || {};
    let shows = 0;
    for (const sc of m.screens || []) for (const d of sc.shows || []) shows += (d.shows || []).length;
    return {
      movie_id: Number(m.movie_id),
      title: m.original_movie_title || "Unknown",
      poster: posterUrl(content.original_artwork || content.artwork || m.movie_poster),
      release_date: m.mrrdr_release_date || m.original_release_date || null,
      rating: m.rating || null,
      genres: (m.genres || []).map((g) => g.g_name).filter(Boolean).join(", ") || null,
      runtime: m.runtime || null,
      format: null,
      show_count: shows,
      has_shows: shows > 0 && !m.noShowsExist,
      source: "now-showing",
    };
  });

  // Merge by id; now-showing data wins when a movie appears in both lists.
  const byId = new Map();
  for (const m of soonList) byId.set(String(m.movie_id), { ...m });
  for (const m of showingList) {
    const existing = byId.get(String(m.movie_id));
    if (existing) Object.assign(existing, m);
    else byId.set(String(m.movie_id), m);
  }
  const merged = [...byId.values()];
  cache.movies = {
    nowShowing: merged.filter((m) => m.source === "now-showing"),
    comingSoon: merged.filter((m) => m.source === "coming-soon"),
  };
  cache.moviesAt = nowMs();
  return cache.movies;
}

function trimCinema(c) {
  const cityId = Number(c.city_id) || null;
  const ownLat = c.cinema_latitude != null && c.cinema_latitude !== "" ? Number(c.cinema_latitude) : NaN;
  const ownLng = c.cinema_longitude != null && c.cinema_longitude !== "" ? Number(c.cinema_longitude) : NaN;
  const hasOwn = Number.isFinite(ownLat) && Number.isFinite(ownLng) && !(ownLat === 0 && ownLng === 0);
  const cc = cityId != null ? CITY_COORDS[cityId] : null;
  const latitude = hasOwn ? ownLat : cc ? cc[0] : null;
  const longitude = hasOwn ? ownLng : cc ? cc[1] : null;
  return {
    cinema_id: Number(c.cinema_id),
    cinema_name: c.cinema_name || `Cinema ${c.cinema_id}`,
    cinema_location: c.cinema_location || c.city_name || "",
    city_id: cityId,
    city_name: c.city_name || c.cinema_location || "",
    latitude,
    longitude,
    coord_source: hasOwn ? "cinema" : cc ? "city" : null,
    address: c.cinema_address || null,
    no_of_screens: c.no_of_screens != null ? Number(c.no_of_screens) : null,
  };
}

/** Cinemas with resolved coordinates, plus cities derived from them. */
async function getCinemas() {
  if (cache.cinemas && nowMs() - cache.cinemasAt < CINEMA_CACHE_MS) return cache.cinemas;
  const list = (await qfx.cinemas()).map(trimCinema);
  const cityMap = new Map();
  for (const c of list) {
    if (!c.city_id) continue;
    if (!cityMap.has(c.city_id)) {
      const cc = CITY_COORDS[c.city_id] || null;
      cityMap.set(c.city_id, {
        city_id: c.city_id,
        city_name: c.city_name,
        latitude: cc ? cc[0] : null,
        longitude: cc ? cc[1] : null,
        cinema_ids: [],
      });
    }
    cityMap.get(c.city_id).cinema_ids.push(c.cinema_id);
  }
  const cities = [...cityMap.values()].sort((a, b) => a.city_name.localeCompare(b.city_name));
  cache.cinemas = { cinemas: list, cities };
  cache.cinemasAt = nowMs();
  return cache.cinemas;
}

/** Active physical halls of a cinema (known even for coming-soon movies). */
async function getCinemaHalls(cinemaId) {
  const key = Number(cinemaId);
  const hit = hallCache.get(key);
  if (hit && nowMs() - hit.at < CINEMA_CACHE_MS) return hit.data;
  const recs = await qfx.auditoriumList(key);
  const halls = (Array.isArray(recs) ? recs : [])
    .filter((h) => h && h.screen_id && h.screen_is_active !== "N" && h.screen_layout_active !== "N")
    .map((h) => ({
      screen_id: Number(h.screen_id),
      screen_name: h.screen_name || `Hall ${h.screen_id}`,
      seats: h.screen_no_of_seats != null ? Number(h.screen_no_of_seats) : null,
      order: Number(h.screen_order) || 0,
    }))
    .sort((a, b) => a.order - b.order || a.screen_name.localeCompare(b.screen_name));
  const data = { cinema_id: key, halls };
  hallCache.set(key, { at: nowMs(), data });
  return data;
}

/** Schedule for one movie: dates + cinemas -> halls(screens) -> shows. */
async function getMovieSchedule(movieId) {
  const key = String(movieId);
  const hit = scheduleCache.get(key);
  if (hit && nowMs() - hit.at < SCHEDULE_CACHE_MS) return hit.data;

  const showing = await qfx.availableMovieShows();
  const movie = showing.find((m) => String(m.movie_id) === key);
  let data;
  if (!movie) {
    data = {
      movie_id: Number(movieId),
      title: null,
      dates: [],
      cinemas: [],
      message: "No schedule data for this movie yet (not on sale).",
    };
  } else {
    const now = nowMs();
    const cinemaMap = new Map(); // cinema_id -> { id, name, location, screens: Map }
    const dateSet = new Set();

    for (const screen of movie.screens || []) {
      for (const dayGroup of screen.shows || []) {
        const date = dayGroup.date;
        for (const show of dayGroup.shows || []) {
          if (show.isInPast) continue;
          if ((show.ss_start_date_time || 0) < now + 2 * 60 * 1000) continue; // drop shows about to start
          dateSet.add(date);
          const cid = Number(show.cinema_id);
          if (!cinemaMap.has(cid)) {
            cinemaMap.set(cid, {
              id: cid,
              name: show.cinema_name || `Cinema ${cid}`,
              location: show.cine_location || null,
              screens: new Map(),
            });
          }
          const cinema = cinemaMap.get(cid);
          const sid = Number(show.screen_id);
          if (!cinema.screens.has(sid)) {
            cinema.screens.set(sid, {
              id: sid,
              name: show.screen_name || `Hall ${sid}`,
              type: show.screen_type_name || null,
              shows: [],
            });
          }
          const prices = (show.schedulePricing || [])
            .map((p) => Number(p.rc_total_amount))
            .filter((n) => Number.isFinite(n) && n > 0);
          cinema.screens.get(sid).shows.push({
            ss_id: Number(show.ss_id),
            md_id: Number(show.movie_details_id),
            cinema_id: cid,
            screen_id: sid,
            date,
            time: show.ss_start_show_time,
            end_time: show.ss_end_show_time,
            start_date_time: show.ss_start_date_time || null,
            format: show.mf_name || null,
            lang: show.movie_lang || null,
            total_seats: show.screen_total_seats != null ? Number(show.screen_total_seats) : null,
            booked_seats: show.booked_seats != null ? Number(show.booked_seats) : null,
            starting_price: prices.length ? Math.min(...prices) : null,
          });
        }
      }
    }

    const dates = [...dateSet].sort();
    const cinemas = [...cinemaMap.values()]
      .map((c) => ({
        ...c,
        screens: [...c.screens.values()]
          .map((s) => ({ ...s, shows: s.shows.sort((a, b) => String(a.time).localeCompare(String(b.time))) }))
          .filter((s) => s.shows.length)
          .sort((a, b) => a.name.localeCompare(b.name)),
      }))
      .filter((c) => c.screens.length)
      .sort((a, b) => a.name.localeCompare(b.name));

    data = {
      movie_id: Number(movie.movie_id),
      title: movie.original_movie_title || null,
      dates,
      cinemas,
      message: cinemas.length ? null : "No upcoming showtimes for this movie.",
    };
  }
  scheduleCache.set(key, { at: nowMs(), data });
  return data;
}

module.exports = { getMovies, getCinemas, getCinemaHalls, getMovieSchedule };
