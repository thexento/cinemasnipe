# Cinemasnipe API

Zero-dependency Node.js API that snipes QFX Cinemas seats when tickets drop — including coming-soon movies — and holds them until the user can pay.

- **Drop snipe:** polls QFX showtimes, reserves matching seats on the first drop, then hands off to the hold engine.
- **Hold engine:** refreshes holds by release + re-reserve with a new reservation id; freezes the rid once payment starts; reports `paid` when QFX marks seats booked.
- **Payment:** never calls QFX payment-init endpoints. Each snipe exposes `pay_url` for its current rid.

## Run

Node.js 18+ (tested on 26). No dependencies or build step.

```bash
node server.js                                  # 0.0.0.0:3000
PORT=8080 HOST=127.0.0.1 node server.js
QFX_TOKEN=<bearer-token> node server.js         # override built-in public token
```

Runtime files (git-ignored): `config.json` (token override), `snipes.json` (persisted state). Run one instance per `snipes.json`.

On boot: reload `snipes.json`, verify held reservations with QFX (paid / timer / gone → re-reserve), resume armed drop watches.

## Lifecycle

### Drop watch (`kind: "drop"`)

1. `POST /api/drops` creates an `armed` watch: movie, optional release date, cinema/hall allow-lists, date and time-frame filters, format order, preferred seat names or auto-pick count + seat type.
2. Watcher polls `movie-shows/{movie_id}` every **300 ms** within 4 days of release (else **700 ms**). Candidates filtered by active show, cinema, hall, date, time window, future start; ranked by cinema → hall → format order → earliest start. Up to 5 candidates per tick.
3. On hit: fetch live seat layout → preferred seat names (case-insensitive, all-or-nothing; falls back to `pickBestSeats`) → primary + up to 6 backup sets → RSA-encrypted `reserve-seats` with fresh 9-digit rid, skipping `reservation-details` (`fast: true`) → status `active`, records `snag_ms` / `snag_reserve_ms`.
4. Failures (layout not ready, no free seats, reserve rejected) retry with short backoff; poll errors back off up to 5 s.

### Hold engine

- **Refresh:** when `REFRESH_LEAD_SEC` (90 s) remain, release current rid and re-reserve the same seats with a new rid, walking backup sets. Leaves QFX's payment session untouched. Default hold timer is 900 s.
- **Health poll:** every 5 s per snipe via `reservation-details`:
  - all seats `is_booked === "Y"` → `paid`
  - timer jumps >10 s above expected → `payment_in_progress`; freeze rid, update expiry
  - reservation gone → re-reserve
- **`pay`:** fresh hold, `status: "paying"`, auto-refresh paused. Auto-resumes if ≤300 s remain without payment starting.
- **`resume`:** re-enable auto-refresh; from `payment_in_progress`, release + re-reserve under a new rid first.
- **Retries:** backoff 2/5/10/20/30 s; `lost` after >40 consecutive failures.
- **`DELETE ?release=1`:** release current rid, remove snipe.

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

`pay`/`resume` return `409` while `armed`, `paid` or `lost`. `refresh` returns `409` for `paid`/`lost`; on an armed watch it polls showtimes immediately.

## API

JSON in/out. Errors: non-2xx + `{ "error": "…" }`. Unknown routes → `404 {"error":"not found"}`.

| Method & path | Body / query | Returns |
|---|---|---|
| `GET /api/movies` | — | `{ nowShowing[], comingSoon[] }` |
| `GET /api/cinemas` | — | `{ cinemas[], cities[] }` |
| `GET /api/movies/:id/schedule` | — | `{ movie_id, title, dates[], cinemas[], message }` |
| `GET /api/cinemas/:id/halls` | — | `{ cinema_id, halls[] }` |
| `GET /api/screen-layout` | `cinema_id`, `screen_id` | `{ cinema_id, screen_id, preview, reference, layout, message }` |
| `GET /api/seats` | `ss_id`, `screen_id`, `md_id` | `{ seats[], meta }` |
| `POST /api/seat-sets/preview` | `{ ss_id, screen_id, md_id, seats[sl_id] }` | `{ seat_sets[], price }` |
| `POST /api/drops` | `{ movie_id, movie_title?, release_date?, watch{…} }` | `{ snipe }` (`kind: "drop"`, `status: "armed"`) |
| `GET /api/snipes` | — | `{ snipes[], server_time }` |
| `POST /api/snipes` | `{ ss_id, screen_id, md_id, cinema_id, seats[sl_id], meta{…} }` | `{ snipe }` (reserves immediately) |
| `POST /api/snipes/:id/pay` | — | `{ snipe }` |
| `POST /api/snipes/:id/resume` | — | `{ snipe }` |
| `POST /api/snipes/:id/refresh` | — | `{ snipe }` |
| `DELETE /api/snipes/:id` | `release=1` to release hold | `{ ok: true }` |
| `GET /api/config` | — | `{ has_token, token_preview, using_default }` |
| `PUT /api/config` | `{ token }` or `{ reset: true }` | `{ ok: true, using_default }` |

Key snipe fields: `id`, `kind`, `status`, `movie_title`, `cinema_name`, `screen_name`, `date`, `time`, `format`, `seat_sets[]`, `active_set_index`, `seat_names[]`, `total_price`, `reservation_id`, `hold_sec`, `refresh_count`, `expires_at`, `next_refresh_at`, `payment_started_at`, `last_error`, `consecutive_failures`, server-relative `seconds_left` / `seconds_to_refresh`, `pay_url`, `backup_count`, `log[]`. Drop fields: `movie_id`, `release_date`, `watch`, `poll_count`, `last_poll_at`, `last_poll_ms`, `schedule_shows`, `watch_hint`, `snagged_at`, `snag_ms`, `snag_reserve_ms`.

### Seat layout

Seat object: `{ sl_id, name, row, col, sst_id, seat_type, color, price, status, reserve_type }`.

Mapping: `is_booking_done === true` → `booked`; `seat_reserve_type_id`: `1` → `available`, `2` → `gap`, `8` → `held`, else `blocked`; missing name or `srt=2` → `gap`.

`GET /api/screen-layout` returns a pre-drop preview for a hall (10-min cache): borrows layout/seat types/prices from the earliest future show in that screen, then normalizes all non-gap seats to `status: "available"`, `reserve_type: 1` and recomputes `meta.total` / `meta.available`. Responses set `preview: true`; if the hall has no future show, `layout: null` with a `message`.

### Drop watch payload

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

- `movie_id` required. `seat_names` non-empty overrides `seat_count` (max 12). `time_frame`: `any` | `morning` (<12) | `afternoon` (12–17) | `evening` (17–21) | `night` (≥21). Empty `cinema_ids`/`screen_ids` = any. `city_id` stored only.
- `watch` fields may also be passed flat on the body.

### Create hold payload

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

`400` if seats missing/not free; `502` if layout fetch fails. Reserve failure still returns the snipe with `status: "error"` for retries.

### Examples

```bash
curl -s http://localhost:3000/api/movies
curl -s 'http://localhost:3000/api/screen-layout?cinema_id=9&screen_id=67'
curl -s -X POST http://localhost:3000/api/drops -H 'content-type: application/json' -d @drop.json
curl -s -X POST http://localhost:3000/api/snipes/1/pay
curl -s -X DELETE 'http://localhost:3000/api/snipes/1?release=1'
```

## Timing & limits (`src/config.js`)

| Constant | Value |
|---|---|
| `REFRESH_LEAD_SEC` | 90 s |
| `HEALTH_EVERY_MS` | 5000 ms |
| `JUMP_THRESHOLD_SEC` | 10 s |
| `PAYING_AUTO_RESUME_SEC` | 300 s |
| `LOST_AFTER_FAILURES` | 40 |
| `MAX_BACKUP_SETS` / `MAX_SEATS_PER_SNIPE` | 6 / 12 |
| `RETRY_DELAYS_MS` | 2000, 5000, 10000, 20000, 30000 ms |
| `DROP_POLL_HOT_MS` / `DROP_POLL_IDLE_MS` | 300 / 700 ms |
| `DROP_HOT_WINDOW_MS` | 4 days |
| `DROP_QUEUE_LIMIT` | 5 |
| `DEFAULT_HOLD_SEC` | 900 s |

## Components

```
server.js          entry: start HTTP app, hold engine, drop watcher
src/config.js      endpoints, timings, token config
src/app.js         /api dispatcher
src/routes/        config, catalog, snipes, drops handlers
src/qfx/           QFX client, catalog/schedule cache, seat maps + preview normalization
src/sniper/        store (json persistence), engine (holds), drop (watches)
src/utils/         crypto (RSA reserve payload, rid), seatSets, http, time
.github/workflows/ci.yml   node --check + network-free API smoke test (Node 22, 24)
```

QFX notes: base `https://website-api.qfxcinemas.com`; bearer token in `Authorization`; `reserve-seats` body is RSA-OAEP-SHA256 wrapped `{a,b,c}`; duplicate rids rejected (fresh rid per refresh); `pay_url` = `https://www.qfxcinemas.com/payment/{rid}/1`.

## CI

`ci.yml` runs on push to `main` and PRs: syntax-check every module, then boot the HTTP dispatcher in-process and test config/snipes/validation/404 paths + drop-preview normalization (no network).

## License

MIT — see [LICENSE](./LICENSE).
