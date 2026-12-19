# Cinemasnipe API

A zero-dependency Node.js HTTP API that snipes QFX Cinemas seats the instant tickets go on sale — including **coming-soon movies that have no published showtimes yet** — and keeps each reservation alive until the user can pay.

The primary flow is the **drop snipe**. A caller arms a watch on a coming-soon movie with a cinema, hall and seat preference. The server polls QFX's tiny per-movie schedule endpoint, and the moment a matching showtime appears it reads the live seat layout, takes the preferred seats (or auto-picks the best adjacent block), reserves them in a single fast pass, and hands the reservation to the hold engine. From there the normal hold lifecycle keeps the seats alive: refreshing with a fresh reservation id before expiry, detecting when payment starts, and reporting `paid` when QFX marks the seats booked. Every snipe exposes a `pay_url` so the user can finish payment on qfxcinemas.com.

The API also supports holding seats for movies already on sale (`POST /api/snipes`).

---

## How it works

### Drop snipe (coming soon → holding)

1. **Arm** — `POST /api/drops` stores an armed watch (`kind: "drop"`, `status: "armed"`). It records the target movie, optional release date, cinema/hall preferences, date and time-window filters, format priority, seat names or auto-pick count and seat type.
2. **Poll showtimes** — A 100 ms ticker checks each armed watch on its own cadence. Each poll requests `movie-shows/{movie_id}` (~2 KB when there are no shows yet) and filters out inactive/disabled/past shows, non-matching cinemas, halls, dates and time windows.
3. **Rank candidates** — Matching shows are ordered by cinema preference order, then hall preference order, then format priority, then earliest start time. Up to `DROP_QUEUE_LIMIT` (5) candidates are tried per tick.
4. **Snag immediately** — On the first candidate the server fetches the live seat layout, picks seats and reserves with the fast path:
   - **Preferred seat names** are matched case-insensitively (all-or-nothing). If any preferred seat is gone, the server logs it and falls back to auto-pick.
   - **Auto-pick** chooses the best adjacent block (`pickBestSeats`): same seat type when requested, centred horizontally and roughly 58% back in the hall.
   - The chosen seats are the primary set; up to `MAX_BACKUP_SETS` (6) nearest same-type adjacent clusters are generated as backups, walked in order if a reserve attempt loses a seat race.
   - The reserve payload is RSA-wrapped (`{a,b,c}`) with a fresh random 9-digit reservation id. Drop snipes use `{fast: true}` to skip the `reservation-details` round-trip before reserving; the health poll confirms the real hold timer a few seconds later.
5. **Hand over to the hold engine** — A successful reserve flips the snipe in place from `armed` to `active` (`snagged_at`, `snag_ms`, `snag_reserve_ms` are recorded, `watch_hint` clears) and the normal hold lifecycle takes over.

Polling cadence adapts to release proximity: **300 ms** inside the hot window (within 4 days of `release_date`, or when the release date is unknown) and **700 ms** otherwise. When shows exist but seats could not be secured yet (layout not ready, no free seats, reserve rejected), the watch retries quickly with a small backoff. Transient poll errors back off up to 5 s.

### Hold lifecycle (holding → paid)

- **Refresh by release + re-reserve** — QFX holds seats for a fixed timer (900 s by default; the actual value is read from `reservation-details`). Instead of touching QFX's payment-init endpoints (which would consume the one-shot payment session), the engine releases the current reservation and immediately reserves the same seats under a **new reservation id** (`refreshHold`). Refresh fires `REFRESH_LEAD_SEC` (90 s) before expiry — roughly every 13½ minutes. A reserve walks the backup seat sets until one succeeds.
- **Health poll** — Every `HEALTH_EVERY_MS` (5 s) per snipe the engine reads `reservation-details`:
  - All seats report `is_booked === "Y"` → status `paid`, refresh schedule stops.
  - The reported timer jumps higher than expected by more than `JUMP_THRESHOLD_SEC` (10 s) → only QFX's own payment initialisation does this. The snipe becomes `payment_in_progress`, `payment_started_at` is set, the reservation id is **frozen** (never refreshed) and the expiry is updated from the new timer.
  - The reservation is gone (released/expired) → re-reserve. For a `payment_in_progress` snipe, the live layout is checked once to see whether the seats ended up booked before re-reserving.
  - Otherwise the expiry/price are kept in sync with QFX.
- **Ready to pay (`paying`)** — `POST /api/snipes/:id/pay` performs a fresh hold (new rid), sets `status: "paying"` and pauses auto-refresh so the user can pay through `pay_url`. If the payment window reaches `PAYING_AUTO_RESUME_SEC` (300 s) left without payment starting, the engine refreshes the hold and resumes. `payment_in_progress` is returned untouched with a note.
- **Resume** — `POST /api/snipes/:id/resume` re-enables auto-refresh. If the snipe was `payment_in_progress`, whose payment session is already consumed, it first creates a fresh hold/reservation id.
- **Retries and loss** — Reserve failures advance the backup order and retry with backoff `2s, 5s, 10s, 20s, 30s` while status is `error`. After more than `LOST_AFTER_FAILURES` (40) consecutive failed cycles the snipe becomes `lost`.
- **Stopping** — `DELETE /api/snipes/:id?release=1` marks the snipe as stopping, releases the current reservation (when `release=1` and a rid exists), and removes it from the store. For an armed drop watch, removal aborts in-flight snag attempts and releases anything reserved mid-flight.

### Statuses

| Status | Applies to | Meaning |
|---|---|---|
| `armed` | drop watch | Polling showtimes; no seats held yet. |
| `active` | hold / snagged drop | Seats held; refresh scheduled 90 s before expiry. |
| `refreshing` | hold | Release → re-reserve cycle in flight. |
| `paying` | hold | Payment window open (`pay` was called): fresh hold, auto-refresh paused. Auto-resumes at ≤5 min left. |
| `payment_in_progress` | hold | A timer jump showed payment started on qfxcinemas.com; rid frozen until paid (or manually resumed). |
| `paid` | hold / drop | QFX reports all seats booked. Terminal. |
| `error` | hold | Reserve failed; retrying on the backoff schedule. |
| `lost` | hold | Gave up after too many consecutive failed cycles. Terminal. |
| `stopped` | internal | Transitional state while deleting/releasing. Terminal. |

`pay` and `resume` return **409** while a drop watch is `armed` or a snipe is `paid`/`lost`. `refresh` returns **409** for `paid`/`lost`; on an armed watch it polls QFX immediately instead of refreshing a hold.

---

## Run

Requirements: **Node.js 18+** (developed and tested on Node 26). No `npm install`, no build step, no dependencies.

```bash
node server.js                        # listens on 0.0.0.0:3000
PORT=8080 HOST=127.0.0.1 node server.js
QFX_TOKEN=<bearer-token> node server.js
```

| Environment variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP listen port. |
| `HOST` | `0.0.0.0` | HTTP bind address. Use `127.0.0.1` to keep the API local. |
| `QFX_TOKEN` | built-in public QFX key | Bearer token used for QFX API requests. |

On startup the server loads persisted snipes from `snipes.json`, starts the HTTP API, resumes held snipes (verifying each reservation's paid/timer state) and restarts armed drop watches.

Files written at runtime (both git-ignored):

| File | Purpose |
|---|---|
| `config.json` | Token override saved through `PUT /api/config`. |
| `snipes.json` | `{ seq, snipes[] }` — persisted holds, watches and activity logs. |

Run only **one** server instance against a given `snipes.json`: two instances would race on the same QFX seats.

---

## HTTP API

All routes live under `/api/`. Requests and responses are JSON; request bodies are parsed as JSON up to 5 MB. Errors use a non-2xx status and `{ "error": "message" }`. Unknown routes return `404 {"error":"not found"}`.

### Routes

| Method & path | Description |
|---|---|
| `GET /api/movies` | Now-showing and coming-soon movies (`nowShowing`, `comingSoon`) with posters, ratings, genres, runtime, formats, show counts. |
| `GET /api/cinemas` | Cinemas and cities with resolved coordinates (cinema's own coords, else city centroid). |
| `GET /api/movies/:id/schedule` | Dates and cinemas → halls → future shows (formats, times, prices, seat counts). Returns empty lists with a message if the movie has no shows on sale. |
| `GET /api/cinemas/:id/halls` | Active physical halls (`screen_id`, `screen_name`, `seats`, `order`) for a cinema. Works for coming-soon movies. |
| `GET /api/screen-layout?cinema_id=&screen_id=` | Pre-drop seat-plan preview for a hall (10-min cache). Borrows the physical layout, seat types and prices from the earliest future show in that screen, but returns `preview: true` with **every real seat as `available`** (see below). |
| `GET /api/seats?ss_id=&screen_id=&md_id=` | Live seat map for a show: `{ seats[], meta }`. |
| `POST /api/seat-sets/preview` | `{ ss_id, screen_id, md_id, seats: [sl_id…] }` → primary + up to 6 backup sets and total price. |
| `POST /api/drops` | Arm a coming-soon drop watch. |
| `GET /api/snipes` | All snipes (public view) plus `server_time`. |
| `POST /api/snipes` | Create a hold snipe and reserve immediately. |
| `POST /api/snipes/:id/pay` | Fresh hold (new rid), `status: "paying"`, auto-refresh paused. |
| `POST /api/snipes/:id/resume` | Resume auto-refresh (`payment_in_progress` gets a fresh hold first). |
| `POST /api/snipes/:id/refresh` | Release + re-reserve now (new rid); on an armed watch, poll showtimes immediately. |
| `DELETE /api/snipes/:id?release=1` | Stop and remove; `release=1` releases the current hold first. |
| `GET /api/config` | Token status (`has_token`, `token_preview`, `using_default`). |
| `PUT /api/config` | `{ token }` saves an override; `{ reset: true }` restores the built-in key. |

### Catalog

`GET /api/movies` returns:

```json
{
  "nowShowing": [
    { "movie_id": 1, "title": "…", "poster": "https://…", "release_date": "…",
      "rating": "…", "genres": "…", "runtime": "…", "format": null,
      "show_count": 12, "has_shows": true, "source": "now-showing" }
  ],
  "comingSoon": [
    { "movie_id": 2, "title": "…", "poster": "https://…", "release_date": "…",
      "rating": "…", "genres": "…", "runtime": "…", "format": "…",
      "show_count": 0, "has_shows": false, "source": "coming-soon" }
  ]
}
```

`GET /api/movies/:id/schedule` returns `{ movie_id, title, dates, cinemas, message }`, where each cinema has `screens[]` and each screen has `shows[]` (`ss_id`, `md_id`, `cinema_id`, `screen_id`, `date`, `time`, `end_time`, `start_date_time`, `format`, `lang`, `total_seats`, `booked_seats`, `starting_price`).

`GET /api/seats` flattens QFX's seat layout into:

```json
{
  "seats": [
    { "sl_id": 101, "name": "H8", "row": 7, "col": 10, "sst_id": 2,
      "seat_type": "PLATINUM", "color": "#03b49f", "price": 540,
      "status": "available", "reserve_type": 1 }
  ],
  "meta": {
    "rows": 13, "cols": 23,
    "seat_types": [{ "sst_id": 2, "seat_type": "PLATINUM", "color": "#03b49f", "price": 540, "count": 221 }],
    "total": 235, "available": 113
  }
}
```

Seat status mapping from QFX fields: `is_booking_done === true` → `booked`; `seat_reserve_type_id`: `1` → `available`, `2` → `gap`, `8` → `held`, anything else → `blocked`. Missing seat names or `srt=2` are `gap`.

#### Pre-drop seat-plan preview (`GET /api/screen-layout`)

A coming-soon movie has no showtimes and therefore no bookings yet. The preview endpoint borrows a future show in the same physical hall to get the real layout, seat types, colours and reference prices, then normalises availability with `asDropPreviewLayout`:

- every non-gap seat is returned with `status: "available"` and `reserve_type: 1`;
- gap seats are preserved as-is;
- `meta.total` and `meta.available` are recomputed to the number of real seats.

Response:

```json
{
  "cinema_id": 9,
  "screen_id": 67,
  "preview": true,
  "reference": { "movie_title": "…", "date": "2026-12-19", "time": "10:15", "format": "Laser 3D Atmos", "ss_id": 209201 },
  "layout": { "seats": ["…"], "meta": { "rows": 13, "cols": 23, "seat_types": ["…"], "total": 235, "available": 235 } },
  "message": null
}
```

The response is cached for 10 minutes per `cinema_id:screen_id`. Reference shows come from the normal future schedule and are tried in start-time order (up to 3); if no showtime exists in the hall yet, the endpoint returns `preview: true`, `reference: null`, `layout: null` and a human-readable `message`. Live status is always re-read for the real show at drop time.

#### Backup sets (`POST /api/seat-sets/preview`)

```bash
curl -s -X POST http://localhost:3000/api/seat-sets/preview \
  -H 'content-type: application/json' \
  -d '{"ss_id":209201,"screen_id":67,"md_id":12345,"seats":[101,102]}'
```

Returns:

```json
{
  "seat_sets": [
    { "index": 0, "source": "primary", "sl_ids": [101, 102], "names": ["H8", "H9"] },
    { "index": 1, "source": "backup",  "sl_ids": [105, 106], "names": ["H10", "H11"] }
  ],
  "price": 1080
}
```

The primary set is always first. Backups are nearest same-type adjacent clusters; the endpoint returns `400` if any requested seat is unknown or not free in the live layout, and `502` if QFX cannot be reached.

### Arming a drop watch (`POST /api/drops`)

```bash
curl -s -X POST http://localhost:3000/api/drops \
  -H 'content-type: application/json' \
  -d '{
    "movie_id": 3601,
    "movie_title": "Jumanji: Open World",
    "release_date": "2026-12-25",
    "watch": {
      "city_id": 1,
      "cinema_ids": [9],
      "screen_ids": [67],
      "time_frame": "evening",
      "date": "2026-12-25",
      "seat_count": 2,
      "seat_type": "PLATINUM",
      "seat_names": ["H8", "H9"],
      "format_order": ["Laser 3D Atmos", "2D"],
      "cinema_label": "Jalma Cinemas",
      "screen_label": "SCREEN 3"
    }
  }'
```

Body fields (top-level `watch` object; the same fields may also be passed flat on the body):

| Field | Notes |
|---|---|
| `movie_id` | **Required** positive integer. |
| `movie_title` | Label, defaults to `Movie <id>`. |
| `release_date` | Optional `YYYY-MM-DD`; drives hot/idle poll cadence. |
| `watch.cinema_ids` / `watch.screen_ids` | Optional allow-lists; empty means any cinema / any hall. Order sets preference priority. |
| `watch.time_frame` | `any` (default), `morning` (<12:00), `afternoon` (12:00–16:59), `evening` (17:00–20:59), `night` (≥21:00). |
| `watch.date` | Optional `YYYY-MM-DD` show-date filter. |
| `watch.seat_names` | Preferred seat names, max `MAX_SEATS_PER_SNIPE` (12), deduplicated. When non-empty it sets `seat_count`. |
| `watch.seat_count` | Auto-pick count, 1–12 (default 1). |
| `watch.seat_type` | Optional seat-type name for auto-pick (e.g. `PLATINUM`); empty or `any` = any type. |
| `watch.format_order` | Optional format priority list; defaults to `DEFAULT_FORMAT_PRIORITY` in `src/config.js`. |
| `watch.cinema_label` / `watch.screen_label` | Labels stored on the watch (defaults derived from ids). |
| `label` | Optional label for the snipe (max 80 chars). |

Response `200`: `{ "snipe": { …public snipe…, "kind": "drop", "status": "armed", "watch": { … } } }`. Validation failure returns `400`.

Fields specific to drop watches on the public snipe: `movie_id`, `release_date`, `watch`, `poll_count`, `poll_errors` (internal), `last_poll_at`, `last_poll_ms`, `schedule_shows`, `watch_hint`, `snagged_at`, `snag_ms`, `snag_reserve_ms`, `trigger_failures`.

### Creating a hold (`POST /api/snipes`)

For movies already on sale. The server fetches the live layout, verifies every requested seat is free, builds backup sets and reserves immediately.

```bash
curl -s -X POST http://localhost:3000/api/snipes \
  -H 'content-type: application/json' \
  -d '{
    "ss_id": 209201,
    "screen_id": 67,
    "md_id": 12345,
    "cinema_id": 9,
    "seats": [101, 102],
    "label": "Friday evening",
    "meta": {
      "movie_title": "Avengers: Doomsday",
      "cinema_name": "Jalma Cinemas",
      "screen_name": "SCREEN 3",
      "date": "2026-12-19",
      "time": "10:15",
      "format": "Laser 3D Atmos"
    }
  }'
```

- `ss_id`, `screen_id`, `md_id`, `cinema_id` and a non-empty `seats[]` of `sl_id` values are required (max 12 seats after de-duplication).
- `400` if a seat is missing from the live layout or no longer free.
- `502` if the live seat layout cannot be fetched.
- Response `200` is `{ "snipe": { …public snipe… } }`. If the reserve itself fails (seat race or QFX rejection), the snipe is still returned with `status: "error"` and the engine keeps retrying the backup sets.

### Reading and controlling snipes

`GET /api/snipes` returns `{ "snipes": [ … ], "server_time": 1766… }`. The public snipe view includes:

`id`, `kind` (`hold` | `drop`), `label`, `created_at`, `movie_title`, `cinema_name`, `screen_name`, `date`, `time`, `format`, `ss_id`, `screen_id`, `md_id`, `cinema_id`, `seat_sets[]`, `active_set_index`, `seat_names[]`, `total_price`, `reservation_id`, `hold_sec`, `status`, `refresh_count`, `last_refresh_at`, `next_refresh_at`, `expires_at`, `last_observed_at`, `last_error`, `consecutive_failures`, `payment_started_at`, computed `seconds_left` and `seconds_to_refresh` (against server time), `pay_url` (`https://www.qfxcinemas.com/payment/{reservation_id}/1`), `backup_count`, `log[]` (last 12 entries), plus the drop-watch fields when `kind` is `drop`.

Actions:

```bash
curl -s -X POST http://localhost:3000/api/snipes/1/pay
curl -s -X POST http://localhost:3000/api/snipes/1/resume
curl -s -X POST http://localhost:3000/api/snipes/1/refresh
curl -s -X DELETE 'http://localhost:3000/api/snipes/1?release=1'
```

- `pay` — fresh hold + `paying` + auto-refresh paused; opens no browser and calls no QFX payment-init endpoint. The caller opens `pay_url`.
- `resume` — re-enables auto-refresh; from `payment_in_progress` it releases/re-reserves under a new rid.
- `refresh` — immediate release + re-reserve (new rid). On an armed watch, polls QFX showtimes now.
- `DELETE` — stops and removes the snipe; add `release=1` to release the current QFX hold first. Without `release=1` (or for terminal/armed snipes) it only removes the snipe.
- Unknown id → `404`; state conflicts → `409`; success responses return `{ "snipe": … }` (or `{ "ok": true }` for delete).

### Token configuration

```bash
curl -s http://localhost:3000/api/config
curl -s -X PUT http://localhost:3000/api/config \
  -H 'content-type: application/json' -d '{"token":"eyJhbGciOi…"}'
curl -s -X PUT http://localhost:3000/api/config \
  -H 'content-type: application/json' -d '{"reset":true}'
```

`GET` returns `{ has_token, token_preview, using_default }`. `PUT` strips an optional `Bearer ` prefix and persists the token to `config.json`; `{reset:true}` restores the built-in public QFX key. The token is picked up by subsequent QFX requests without a restart.

---

## Timing and limits (`src/config.js`)

| Constant | Value | Purpose |
|---|---|---|
| `REFRESH_LEAD_SEC` | 90 s | Refresh a hold when ≤90 s remain. |
| `HEALTH_EVERY_MS` | 5000 ms | Per-snipe `reservation-details` poll. |
| `JUMP_THRESHOLD_SEC` | 10 s | Timer increase above expectation that signals external payment init. |
| `PAYING_AUTO_RESUME_SEC` | 300 s | Auto-refresh resumes in `paying` when the hold falls to ≤5 min. |
| `LOST_AFTER_FAILURES` | 40 | Consecutive failed cycles before `lost`. |
| `MAX_BACKUP_SETS` | 6 | Backup seat clusters per snipe. |
| `MAX_SEATS_PER_SNIPE` | 12 | Seat cap per snipe / watch. |
| `RETRY_DELAYS_MS` | 2s, 5s, 10s, 20s, 30s | Reserve retry backoff. |
| `DROP_POLL_HOT_MS` / `DROP_POLL_IDLE_MS` | 300 / 700 ms | Armed-watch poll cadence. |
| `DROP_HOT_WINDOW_MS` | 4 days | Window before release where polling is hot. |
| `DROP_QUEUE_LIMIT` | 5 | Candidate shows tried per watch tick. |
| `DEFAULT_HOLD_SEC` | 900 s | Fallback hold timer before QFX details arrive. |
| `MOVIE_CACHE_MS` / `SCHEDULE_CACHE_MS` / `CINEMA_CACHE_MS` | 60 s / 30 s / 1 h | Catalog cache lifetimes. |

Drop poll errors back off exponentially from 600 ms up to a 5 s cap.

---

## Technical components

```
server.js                entry point: loads persisted snipes, starts HTTP app, hold engine and drop watcher
src/
  config.js              paths, QFX endpoints, default token, timing constants, token config persistence
  app.js                 HTTP dispatcher: /api route handlers, JSON 404 fallback
  routes/
    config.js            GET/PUT /api/config
    catalog.js           movies, cinemas, halls, schedules, live seats, seat-plan preview, seat-set preview
    snipes.js            list/create snipes; pay, resume, refresh, delete
    drops.js             POST /api/drops — arm a drop watch
  qfx/
    client.js            low-level QFX HTTP client (auth headers, timeouts, transient retries, encrypted reserve)
    catalog.js           catalog/schedule normalisation and in-memory caches
    seats.js             seat map classification + per-hall all-open drop preview layout
  sniper/
    store.js             snipes.json persistence, sequence ids, activity log, public snipe view
    engine.js            hold engine: reserve with backups, refresh cycle, health poll, retries, boot resume
    drop.js              drop watcher: poll movie-shows, rank candidates, pick seats, fast snag
  utils/
    crypto.js            RSA-OAEP payload encryption (reserve-seats) + random 9-digit reservation id
    seatSets.js          seat-free check, backup cluster generation, best-block auto-pick
    http.js              JSON responses, bounded JSON body parsing, HttpError
    time.js              clock/sleep helpers
.github/workflows/ci.yml syntax checks + network-free API smoke test on Node 22 and 24
```

The handler modules (`src/routes/*.js`) return `true` when they handled a route, so `src/app.js` stays a small ordered dispatch loop. `src/sniper/engine.js` and `src/sniper/drop.js` share per-snipe locks (`lockedRun`) so reserve, refresh and health checks never overlap for the same snipe.

### Persistence and restart

`snipes.json` stores `{ seq, snipes[] }` and is written with a 150 ms debounce. On boot:

- Armed drop watches get `next_poll_at = 0` and resume polling immediately.
- Held snipes are re-checked with QFX: if the seats are already booked they become `paid`; if the reservation is still alive the expiry and next refresh time are recalculated; if the reservation is gone the engine reserves a fresh hold.
- Terminal snipes (`paid`, `stopped`, `lost`) are left untouched.

### QFX integration notes

- Upstream base: `https://website-api.qfxcinemas.com`; requests send the bearer token in `Authorization` plus `Origin`/`Referer` of `https://www.qfxcinemas.com`.
- Upstream endpoints used: `coming-soon-movies`, `available-movie-shows/`, `movie-shows/{movieId}`, `auditorium-list/{cinemaId}`, `cinemas`, `seat-layout/{ssId}?screen_id=&ss_id=&md_id=&type_seat_show=1`, `reserve-seats` (POST, encrypted), `reservation-details/{rid}`, `release-seat` (POST `{reservation_id}`).
- `reserve-seats` bodies are JSON `{a,b,c}` produced by RSA-OAEP-SHA256 (public key in `src/utils/crypto.js`) around the reserve payload and a random 9-digit reservation id. A duplicate rid is rejected, so every refresh uses a new rid.
- The built-in public token is the key hard-coded in the qfxcinemas.com client; override it via `PUT /api/config` or `QFX_TOKEN` if QFX rotates it.

---

## CI

`.github/workflows/ci.yml` runs on pushes to `main` and pull requests:

1. `node --check` on `server.js` and every module under `src/`.
2. A network-free smoke test that boots the HTTP dispatcher in-process, asserts the drop-preview layout normalisation helper, and exercises `/api/config`, `/api/snipes`, validation errors, `404`s and state-conflict paths without touching QFX.

The same checks can be run locally with no dependencies installed.

---

## License

MIT — see [LICENSE](./LICENSE).
