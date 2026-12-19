# Cinemasnipe API

Zero-dependency Node.js HTTP API that snipes QFX Cinemas seats when tickets drop — including coming-soon movies with no published showtimes — and holds them until the user can pay.

Two flows, one engine:

- **Drop watch** (`kind: "drop"`): arms on a coming-soon movie, polls QFX showtimes, and reserves matching seats the moment they appear.
- **Hold** (`kind: "hold"`): holds seats for a movie already on sale, or takes over automatically after a drop snag.

Once seats are held, the engine refreshes the reservation before it expires, freezes it if the user starts paying, and reports `paid` when QFX marks the seats booked.

---

## How QFX works (what this API relies on)

### Auth and identity

- Upstream API: `https://website-api.qfxcinemas.com` (JSON `{status, message, Records, …}`).
- Auth header is **one static public API key** baked into qfxcinemas.com: `Authorization: <token>`. No login, cookies or session are needed to read layouts or reserve seats.
- Request headers also send `Origin: https://www.qfxcinemas.com` and `Referer: https://www.qfxcinemas.com/`.
- A reservation is identified only by its **9-digit `reservation_id`**. It is not bound to a user account; user identity (sign-in or guest checkout) is only needed later on the QFX payment page.

### QFX endpoints used

| Purpose | QFX endpoint |
|---|---|
| Coming-soon list | `GET /api/v3/external/coming-soon-movies` |
| Full show schedule (all movies) | `GET /api/v3/external/available-movie-shows/` |
| Compact per-movie schedule (drop polling) | `GET /api/v3/external/movie-shows/{movieId}` |
| Cinemas | `GET /api/v3/external/cinemas` |
| Cinema halls | `GET /api/v3/external/auditorium-list/{cinemaId}` |
| Seat layout | `GET /api/v3/external/seat-layout/{ssId}?screen_id=&ss_id=&md_id=&type_seat_show=1` |
| Reserve seats | `POST /api/v3/external/reserve-seats` (encrypted body) |
| Reservation details / timer | `GET /api/v3/external/reservation-details/{rid}` |
| Release seats | `POST /api/v3/external/release-seat` `{reservation_id}` |

`movie-shows/{id}` is tiny (~2 KB when no shows exist) — that is why drop watches poll it at 300–700 ms instead of the multi-megabyte full schedule.

### Seat layout and occupancy

Each QFX seat record contains:

| Field | Meaning |
|---|---|
| `sl_id` | Seat primary key — consumed by `reserve-seats`. |
| `sl_seat_name` | Seat name (`H8`); blank = gap. |
| `sl_row_num`, `sl_col_num` | Grid row/column. |
| `sst_id`, `sst_seat_type`, `sst_seat_color_code` | Seat type, label and colour. |
| `seat_price` | Price for that seat. |
| `seat_reserve_type_id` | `1` normal/free, `2` gap, `5`/`12` VIP/block, `8` held by a reservation. |
| `is_booking_done` | `true` = paid/booked. |
| `rate_card_group[0]` | Pricing group `{rate_card_id, tt_id, rc_g_id, rcg_c_id, tt_name}` echoed back when reserving. |

Occupancy rules:

- Free: `seat_reserve_type_id=1`, `is_booking_done=false`.
- Held by someone: `seat_reserve_type_id=8`, `is_booking_done=false`.
- Booked/paid: `is_booking_done=true`.
- After release or expiry the seat returns to `seat_reserve_type_id=1` and is bookable again.

The API maps this to `status`: `available` / `held` / `booked` / `gap` / `blocked`.

### Reserving seats

`POST /reserve-seats` takes an encrypted envelope `{a, b, c}`:

1. Random AES-256-GCM key + 12-byte IV.
2. `c = base64(AES-256-GCM(JSON payload))`.
3. `b = base64(RSA-OAEP-SHA256(raw AES key, QFX public key))` (key in `src/utils/crypto.js`).
4. `a = base64(IV)`.

Plaintext payload:

```json
{
  "groupRateCard": true,
  "seat_layout_id": [27417, 27423],
  "seat_type_id": [104, 104],
  "newSeatLayout": [
    { "rate_card_id": 5, "tt_id": 3, "rc_g_id": 2, "rcg_c_id": 1, "tt_name": "Regular", "seat_type_id": 104, "status": false }
  ],
  "schedule_show_id": 209388,
  "reservation_id": 494573743,
  "isVipOrBlockSeats": false,
  "cinema_id": 9,
  "gogo_ss_id": null,
  "gogo_booking_type_id": 0,
  "specialRequest": "",
  "is_website": true
}
```

- `newSeatLayout` has one entry per seat and mirrors that seat's `rate_card_group[0]`.
- `reservation_id` is **client-generated**: random 9-digit number `Math.floor(1e8 + Math.random()*9e8)`. The server echoes it back.
- Response: `{"status":true,"message":"Seats reserved","reservation_id":…}`.

Server behaviour (verified against QFX):

| Action | Result |
|---|---|
| Reserve free seats with a new rid | Works. |
| Reserve same seats again with the same rid | `Duplicate reservation id`. |
| Reserve seats held by any reservation | Rejected (seats unavailable). |
| `release-seat` then reserve same seats with a new rid | Works; gap can be as small as ~60 ms. |
| `release-seat` with unknown/expired rid | Harmless `status:true` / `error:true`. |
| Reuse a rid after expiry or release | `Duplicate reservation id` — rid is burned forever. |

### Hold timer and payment

- Each reservation holds seats for a countdown (`timer_total_second` from `reservation-details`, currently **900 s / 15 min** per cinema). Polling details does **not** extend it.
- At 0 s the hold lapses and seats become free.
- `reservation-details/{rid}` also provides `Records[0].amount` and `selectedSeats[].is_booked` (`Y`/`N`). There is no explicit "payment started" flag.
- The user pays at `https://www.qfxcinemas.com/payment/{rid}/1`, signing in or checking out as guest there. Only the rid is needed.
- **Payment-init endpoints are never called by this API** (`initilize-khalti` / `initilize-eseva`): they reset the timer but consume the rid's one-shot payment session, so the site's Pay buttons then return `Session Expired`. Instead, a timer jump (>10 s above expected) is used as the signal that payment started, and the rid is frozen.

---

## Workflow

### 1. Drop watch: coming-soon movie → held seats

1. **Arm** — `POST /api/drops` creates a snipe with `kind: "drop"`, `status: "armed"` and a `watch` config: movie id, optional release date, cinema/hall allow-lists, date + time window, format order, preferred seat names or auto-pick count + seat type.
2. **Poll** — a 100 ms ticker checks armed watches on each watch's own cadence: **300 ms** within 4 days of release (or if release date unknown), **700 ms** otherwise. Each poll calls `movie-shows/{movie_id}`.
3. **Filter and rank** — drop inactive/disabled shows, past starts (≤ now + 60 s), and any show outside the watch's cinema, hall, date or time frame. Sort by cinema preference → hall preference → format priority → earliest start → `ss_id`. Up to `DROP_QUEUE_LIMIT` (5) candidates per tick.
4. **Snag** — for the first candidate:
   - Fetch live `seat-layout`.
   - Choose seats: preferred `seat_names` (case-insensitive, all-or-nothing) or auto-pick `pickBestSeats` (same type if requested, centred horizontally, ~58% back). If any preferred seat is unavailable, log it and auto-pick.
   - Build `seat_sets`: primary set + up to 6 backup clusters of the same seat type, ordered by distance to the primary cluster.
   - Reserve immediately: `{fast: true}` skips `reservation-details` before reserving (default 900 s timer), walks backup sets if a reserve attempt fails, and uses a fresh rid per attempt.
5. **Hand over** — on success the snipe flips in place from `armed` → `active`, recording `snagged_at`, `snag_ms`, `snag_reserve_ms`. The hold engine takes over; the next health poll reads the real timer and amount.
6. **Retry** — if the layout is not ready, seats are gone or reserve is rejected, the watch retries quickly (backoff ~250 ms up to 2.5 s). Poll errors back off from 600 ms up to 5 s.

Preferred seat names and seat type are matched against the live layout at drop time — the preview layout is only used for planning.

### 2. Hold engine: keep seats alive until payment

- **Refresh cycle** (`refreshHold`): release current rid, then reserve the same seats with a **new rid**, walking backup sets until one succeeds. Triggered when `REFRESH_LEAD_SEC` (90 s) remain on the hold — about every 13½ minutes. Same seats, new rid, QFX payment session untouched.
- **Health poll** (every 5 s per held snipe) reads `reservation-details/{rid}`:
  - all `selectedSeats[].is_booked === "Y"` → `paid`, stop refreshing.
  - timer jumps above expected by >10 s → `payment_in_progress`; rid is frozen, expiry updated.
  - record gone (released/expired) → re-reserve. If status was `payment_in_progress`, the live seat layout is checked first to see whether seats ended up booked.
  - otherwise sync `expires_at`, `next_refresh_at` and `total_price` from QFX.
- **`pay`** — fresh hold + new rid, `status: "paying"`, auto-refresh paused. Returns `pay_url`. If ≤300 s remain without payment starting, the engine refreshes and resumes automatically.
- **`resume`** — re-enables auto-refresh. From `payment_in_progress` it starts a fresh hold/new rid first (the old payment session is consumed).
- **Failures** — reserve retries back off `2s, 5s, 10s, 20s, 30s` with `status: "error"`; after >40 consecutive failures → `lost`.
- **Stop** — `DELETE /api/snipes/:id?release=1` releases the current rid and removes the snipe. On an armed watch it aborts in-flight snag attempts and releases any hold made mid-flight.

### Statuses

| Status | Meaning |
|---|---|
| `armed` | Drop watch polling showtimes; no seats held. |
| `active` | Seats held; refresh scheduled. |
| `refreshing` | Release → re-reserve in flight. |
| `paying` | Pay window open; fresh hold, auto-refresh paused. |
| `payment_in_progress` | Payment started on QFX (timer jump); rid frozen. |
| `paid` / `lost` | Terminal. |
| `error` | Reserve failed; retrying. |
| `stopped` | Internal delete/release state. |

`pay`/`resume` return `409` for `armed`, `paid`, `lost`. `refresh` returns `409` for `paid`/`lost`; on an armed watch it polls showtimes immediately.

---

## API reference

JSON in/out. Errors: non-2xx + `{ "error": "…" }`. Unknown routes → `404 {"error":"not found"}`.

| Method & path | Body / query | Returns |
|---|---|---|
| `GET /api/movies` | — | `{ nowShowing[], comingSoon[] }` |
| `GET /api/cinemas` | — | `{ cinemas[], cities[] }` (resolved coordinates) |
| `GET /api/movies/:id/schedule` | — | `{ movie_id, title, dates[], cinemas[], message }` |
| `GET /api/cinemas/:id/halls` | — | `{ cinema_id, halls[] }` (physical halls, works for coming-soon movies) |
| `GET /api/screen-layout` | `cinema_id`, `screen_id` | Pre-drop preview layout (below) |
| `GET /api/seats` | `ss_id`, `screen_id`, `md_id` | `{ seats[], meta }` live layout |
| `POST /api/seat-sets/preview` | `{ ss_id, screen_id, md_id, seats[sl_id] }` | `{ seat_sets[], price }` — primary + backups |
| `POST /api/drops` | drop payload (below) | `{ snipe }` with `kind: "drop"`, `status: "armed"` |
| `GET /api/snipes` | — | `{ snipes[], server_time }` |
| `POST /api/snipes` | hold payload (below) | `{ snipe }` — verifies seats and reserves immediately |
| `POST /api/snipes/:id/pay` | — | `{ snipe }` (note if payment already in progress) |
| `POST /api/snipes/:id/resume` | — | `{ snipe }` |
| `POST /api/snipes/:id/refresh` | — | `{ snipe }` (armed watch: poll showtimes now) |
| `DELETE /api/snipes/:id` | `release=1` to release hold | `{ ok: true }` |
| `GET /api/config` | — | `{ has_token, token_preview, using_default }` |
| `PUT /api/config` | `{ token }` or `{ reset: true }` | `{ ok: true, using_default }` |

### Layout shape and pre-drop preview

`GET /api/seats` returns:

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

`GET /api/screen-layout?cinema_id=&screen_id=` is the pre-drop preview (10-min cache per hall):

- Picks the earliest future show playing in that physical screen (tries up to 3) and borrows its layout, seat types, colours and prices.
- Normalizes availability with `asDropPreviewLayout`: all non-gap seats become `status: "available"`, `reserve_type: 1`; gaps stay gaps; `meta.total` and `meta.available` are recomputed. A coming-soon movie has no bookings yet, so the preview shows the full hall.
- Response: `{ cinema_id, screen_id, preview: true, reference: { movie_title, date, time, format, ss_id } | null, layout: { seats, meta } | null, message }`.

### Drop watch payload (`POST /api/drops`)

```json
{
  "movie_id": 3601,
  "movie_title": "Jumanji: Open World",
  "release_date": "2026-12-25",
  "label": "Friday evening",
  "watch": {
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
}
```

- `movie_id` required. Non-empty `seat_names` overrides `seat_count` (max 12 total).
- `time_frame`: `any` | `morning` (<12) | `afternoon` (12–17) | `evening` (17–21) | `night` (≥21).
- Empty `cinema_ids`/`screen_ids` = any cinema/hall. `city_id` is stored only; filtering uses cinema/screen ids.
- `watch` fields may also be passed flat on the body.

### Hold payload (`POST /api/snipes`)

```json
{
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
}
```

- `400` if seats are missing/not free; `502` if the live layout cannot be fetched.
- If the reserve itself fails, the snipe is still returned with `status: "error"` and keeps retrying backup sets.

### Snipe fields (public view)

Core: `id`, `kind` (`hold` | `drop`), `label`, `created_at`, `status`, `movie_title`, `cinema_name`, `screen_name`, `date`, `time`, `format`, `ss_id`, `screen_id`, `md_id`, `cinema_id`, `seat_sets[]`, `active_set_index`, `seat_names[]`, `total_price`, `reservation_id`, `hold_sec`, `refresh_count`, `last_refresh_at`, `next_refresh_at`, `expires_at`, `payment_started_at`, `last_error`, `consecutive_failures`, `seconds_left`, `seconds_to_refresh` (relative to `server_time`), `pay_url`, `backup_count`, `log[]` (last 12 entries).

Drop-only: `movie_id`, `release_date`, `watch`, `poll_count`, `last_poll_at`, `last_poll_ms`, `schedule_shows`, `watch_hint`, `snagged_at`, `snag_ms`, `snag_reserve_ms`, `trigger_failures`.

`pay_url = https://www.qfxcinemas.com/payment/{reservation_id}/1` (changes when the rid changes).

### Examples

```bash
curl -s http://localhost:3000/api/movies
curl -s 'http://localhost:3000/api/screen-layout?cinema_id=9&screen_id=67'
curl -s -X POST http://localhost:3000/api/drops -H 'content-type: application/json' -d @drop.json
curl -s -X POST http://localhost:3000/api/snipes -H 'content-type: application/json' -d @hold.json
curl -s http://localhost:3000/api/snipes
curl -s -X POST http://localhost:3000/api/snipes/1/pay
curl -s -X DELETE 'http://localhost:3000/api/snipes/1?release=1'
```

---

## Technical components

```
server.js          entry point: load snipes, start HTTP server, hold engine, drop watcher
src/
  config.js        endpoints, default token, timing/limits, runtime token config
  app.js           HTTP dispatcher: runs /api route handlers in order, 404 JSON fallback
  routes/
    config.js      GET/PUT /api/config — token status, override, reset
    catalog.js     movies, cinemas, halls, schedule, seats, screen-layout, seat-set preview
    drops.js       POST /api/drops — validate + arm a drop watch
    snipes.js      GET/POST /api/snipes; pay, resume, refresh, delete
  qfx/
    client.js      QFX fetch wrapper: headers, timeouts, retries; endpoint methods; reserve encryption call
    catalog.js     normalizes movies/cinemas/halls/schedules; in-memory caches
    seats.js       live seat map flattening/classification; asDropPreviewLayout; preview cache
  sniper/
    store.js       snipes.json persistence, id sequence, activity log, publicSnipe serializer
    engine.js      reserveWithFallback, refreshHold, healthCheck, retries, boot resume, 1 s ticker
    drop.js        selectCandidates, pickDropSeats, trySnag, watchSnipe, 100 ms ticker
  utils/
    crypto.js      RSA-OAEP public key, AES-GCM envelope encryption, reserve payload builder, rid generator
    seatSets.js    isSeatFree, generateSeatSets (backups), pickBestSeats (auto-pick)
    http.js        sendJson, JSON body parser (5 MB cap), HttpError
    time.js        nowMs / sleep
.github/workflows/ci.yml   syntax checks + network-free API smoke test (Node 22, 24)
```

How components interact:

- **Routes → qfx/sniper:** handlers validate request params, call `qfx.*` or engine/drop functions, and serialize snipes through `store.publicSnipe` (adds server-relative countdowns and `pay_url`).
- **Concurrency:** `engine.lockedRun(snipe, fn)` holds a per-snipe lock so reserve, refresh, health poll and snag never overlap for the same snipe.
- **Drop path:** `drop.watchSnipe` (on the 100 ms ticker) → `selectCandidates` → `trySnag` → `engine.reserveWithFallback({fast: true})`.
- **Hold path:** `engine.tick` (1 s) → `refreshHold` on schedule, `healthCheck` every 5 s while a rid exists.
- **Persistence:** `store.saveSnipes` debounces writes (150 ms) to `snipes.json` as `{ seq, snipes[] }`. On boot, held snipes are re-verified against QFX (paid / alive / gone → re-reserve), armed watches restart polling, terminal snipes stay as-is.

---

## Run

Node.js 18+ (tested on 26). No dependencies or build step.

```bash
node server.js                                  # 0.0.0.0:3000
PORT=8080 HOST=127.0.0.1 node server.js
QFX_TOKEN=<bearer-token> node server.js         # override built-in public key
```

| Env | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `QFX_TOKEN` | built-in public key | QFX bearer token |

Runtime files (git-ignored): `config.json` (token override saved by `PUT /api/config`), `snipes.json` (persisted snipes). Run one instance per `snipes.json`.

### Timing and limits (`src/config.js`)

| Constant | Value | Purpose |
|---|---|---|
| `REFRESH_LEAD_SEC` | 90 s | Refresh when ≤90 s remain on hold |
| `HEALTH_EVERY_MS` | 5000 ms | Per-snipe reservation-details poll |
| `JUMP_THRESHOLD_SEC` | 10 s | Timer increase signalling payment start |
| `PAYING_AUTO_RESUME_SEC` | 300 s | Auto-resume refresh in `paying` when ≤5 min left |
| `LOST_AFTER_FAILURES` | 40 | Consecutive failed cycles before `lost` |
| `MAX_BACKUP_SETS` / `MAX_SEATS_PER_SNIPE` | 6 / 12 | Backup clusters / seat cap |
| `RETRY_DELAYS_MS` | 2000–30000 ms | Reserve retry backoff |
| `DROP_POLL_HOT_MS` / `DROP_POLL_IDLE_MS` | 300 / 700 ms | Armed-watch poll cadence |
| `DROP_HOT_WINDOW_MS` | 4 days | Hot window before `release_date` |
| `DROP_QUEUE_LIMIT` | 5 | Candidate shows tried per tick |
| `DEFAULT_HOLD_SEC` | 900 s | Fallback timer for fast drop reserves |

## CI

`.github/workflows/ci.yml` runs on pushes to `main` and PRs (Node 22 and 24): `node --check` on every module, then a network-free smoke test that boots the HTTP dispatcher, checks config/snipes/validation/404 paths, and asserts `asDropPreviewLayout` normalization.

## License

MIT — see [LICENSE](./LICENSE).
