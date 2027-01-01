# tynx

A Telegram music player with a Go ingestion worker, a FastAPI API, an Nginx frontend and PostgreSQL on the VPS. Run Compose from the repository root. See the [player screenshots](screenshots/).

```text
tynx/
├── services/
│   ├── frontend/    static/, templates/, build_frontend.py, Dockerfile
│   ├── backend/     app.py, accounts.py, routes/, devices.py, Dockerfile
│   ├── collector/   main.go, go.mod, api/, telegram.py, metadata.py, Dockerfile
│   └── scheduler/   scheduler.py, maintenance.py, mail.py, Dockerfile
├── shared/
│   ├── models/      library.py
│   └── storage/     storage.py, queries.py
├── database/
│   ├── migrations/ application SQL
│   └── backups/    private manual exports, ignored by Git
├── infrastructure/
│   ├── backend/    docker-compose.yml
│   ├── database/   docker-compose.yml, migrate.sh
│   ├── nginx/      default.conf
│   └── edge/       previous hosting configuration for rollback
├── tests/
├── .github/workflows/ci-cd.yml
└── docker-compose.yml
```

## Local development on Linux

From this checkout, run `./dev` and open [localhost:8080](http://localhost:8080).

| Command | Action |
| --- | --- |
| `./dev start` | Start PostgreSQL, the app and the local lyrics collector |
| `./dev stop` | Stop the app and collector and release PostgreSQL when idle |
| `./dev restart` | Reload backend code, templates and settings |
| `./dev status` | Show service state, lyrics progress and the last successful refresh |
| `./dev logs` | Show recent app, database and refresh logs |
| `./dev refresh` | Download and replace the development copy now |

For initial setup, use Go 1.26, PostgreSQL 18 tools, systemd user services, curl and a Python 3.12
`.venv` with `requirements.txt` installed. If the environment is missing, setup creates
it with uv. Keep the original Supabase web and sync URLs (`SUPABASE_DB_URL` and
`SUPABASE_SYNC_DB_URL`) and production media settings in the private root `.env`.
Run `./dev setup` once and after changing the Go collector or unit files. It builds the collector, installs per-user units
for this checkout and enables the refresh timer. On a new machine without an existing
`database/backups/supabase-music-*.dump`, run `./dev refresh` before starting.

The timer checks at login and hourly, including while the app is stopped. It refreshes
when the last successful dump is at least 48 hours old and retries on the next check
if the Supabase session pooler is unreachable. A successful refresh **replaces local
edits** and restarts the app only if running. It stages the data separately, applies
local migrations, clears sessions, email links and rate limits, then verifies and
publishes `.tynx-dev/latest.dump`. The initial offline fallback uses the newest
existing manual Supabase archive. Treat both storage directories as sensitive.
To pause downloads, run `systemctl --user disable --now tynx-dev-refresh.timer`.

The app reads production media using `S3_PUBLIC_READ=1` or dedicated
`S3_READ_KEY_ID` and `S3_READ_SECRET`. It receives no S3 writer credentials or
Supabase URLs. Only the exporter connects to Supabase, using a shared read-only
snapshot. PostgreSQL uses a private Unix socket. Telegram, ingestion, maintenance
and outgoing mail stay off.

The local collector runs in `--dev-lyrics` mode. It drains eligible jobs in the
development copy for tracks with audio but no stored lyrics. It sends track metadata
including titles and artists from private channels to LRCLIB. It caches the results
under `.tynx-dev/lyrics` for reuse after a refresh. It has no S3 credentials.
The API checks channel access before serving each file. Unmatched tracks have no
matching LRCLIB result. Failed requests retry automatically up to eight attempts.
Use `./dev status` to check progress or `journalctl --user -fu tynx-dev-lyrics`
to follow the worker.

## Service boundaries

- Nginx serves the prebuilt public pages and static files. It proxies the authenticated admin page, API and device WebSocket. The API uses PostgreSQL, read-only S3 credentials, and a read-only mount of the database backup volume. Keep one API process for in-memory device rooms and the IP limit.
- Telegram delivers native updates through Telethon. The private adapter under `services/collector/api` commits track and job records together and translates PostgreSQL notifications to authenticated SSE. The sync account must be a **member of each channel**, including public channels, to reliably receive new posts. The adapter recovers history once on startup and for newly approved channels. It never schedules a Telegram scan.
- The Go worker receives SSE, drains PostgreSQL jobs sequentially and sleeps until a notification or a known retry deadline. A session lock prevents parallel consumers. A reconnect drains committed jobs again. A new document replaces its previous job, and channel revocation cascades to its jobs. Run one Telegram adapter per session. Use a direct PostgreSQL connection for session locks and LISTEN.
- The Go worker verifies bucket privacy, queries LRCLIB and parses synchronized lyrics. Go matches Apple Music, Deezer and MusicBrainz recordings, validates artwork, applies EXIF orientation and resizes covers. A single reusable Mutagen process reads embedded tags and raw pictures for new audio files. Backfills skip that process. It uploads media, `lyrics.json` and `metadata.json` under the channel generation and document ID. A successful empty search stores a missing result. The playback API reads prepared lyrics from S3 after authorization. External lookups can include private song titles and artists. Existing playable tracks are queued for enrichment without replacing their audio.
- On a transient error a job is retried with exponential delay, up to eight attempts. Inspect `select * from music.collect_jobs where attempts >= 8`. After fixing the cause, requeue a specific job with `update music.collect_jobs set attempts=0, ready_at=now(), job=default where job=123`.
- The scheduler creates PostgreSQL archives. Separate maintenance and optional mail processes handle retired generations and Resend. Set `COMPOSE_PROFILES=mail`, `RECOVERY_ENABLED=1`, `RESEND_API_KEY` and `RECOVERY_FROM` together for mail. Rebuild the frontend after changing the recovery flag.

### Lyrics collection

On new imports the collector reads millisecond ID3 SYLT, USLT, custom lyrics frames, MP4 ©lyr and Vorbis/FLAC lyrics tags. It prefers synced tags, then a matching synced LRCLIB result, embedded plain text and finally remote plain text. A synced tag skips LRCLIB. The player gets word times from enhanced LRC or timed SYLT fragments through the existing authenticated lyrics endpoint. A content revision refreshes cached lyrics when the timing changes.

Ordinary metadata retries skip downloading existing audio. To check a previously imported track for embedded lyrics, run `psql -v channel=example -v track_id=123 -f scripts/rescan_lyrics.sql` as the collector or database administrator against the intended database. Use the channel identifier and Telegram message ID. The worker downloads the original document via the Telegram adapter and reads its tags. It keeps existing audio, artwork and credits, leaves lyrics alone if there are no usable tags, and preserves synced lyrics when the file only contains plain text.

## Language and direction

The landing page, player, privacy page and admin share a small first-visit language notification. Switch directly, dismiss it with × or Escape, or ignore it for 12 seconds. The browser remembers the selected or default language under `tynx_language`. Switch anytime from Settings in the player or the language button on the other pages. The player caches both languages and Vazirmatn for offline use.

On first visit, `GET /api/locale` suggests Persian for Iran and English elsewhere. The API uses a country header when available, then a local lookup against RIPE NCC IPv4 and IPv6 allocations. The loopback reverse proxy should append its client address to `X-Forwarded-For`. If no public address is available or the request fails, the browser uses Persian for `Asia/Tehran` and English otherwise. These hints are approximate, particularly with VPNs, and only affect language. To refresh the network list, run the command in `scripts/iran_networks.py` and rebuild the backend.

Add interface translations to `services/frontend/static/fa.js`. Static template labels are bound before rendering. Use `tr()` for dynamic messages and keep song titles, artist names, channel names and lyrics as original data. Use `dir="auto"` on individual titles and names so their scripts can differ from the interface.

## Start a VPS

Use Docker Compose with support for `include`. Copy `.env.example` to a new private `.env` on the VPS. Keep any existing Supabase credentials separately for the final export. Replace the example secrets, choose independent database passwords, and set the exact public HTTPS origin. Give the API a read-only key and the worker a separate key for read, write, list and delete on the dedicated private media bucket. Allow browser GET and HEAD from the site origin. Keep the existing bucket prefix when upgrading. The collector probes anonymous access before writing music.

```sh
chmod 600 .env
docker compose config --quiet
docker compose up -d --wait db
```

For migration, copy a **trusted custom-format music archive** privately onto the VPS. Restore it before first app startup. Skip the restore command for a new empty installation. The restore refuses to overwrite an existing music schema.

```sh
docker compose run --rm -T migrate restore < database/backups/your-snapshot.dump
docker compose up -d --build
docker compose ps
curl -fsS http://127.0.0.1:8080/healthz
```

Terminate HTTPS at a VPS reverse proxy to loopback port 8080, including WebSocket upgrades. Only the frontend binds a host port. Keep the DB volume and backup volume across upgrades. Never run `down -v` on a deployment with data.

For a new database, sign up, then grant the first administrator access from a trusted SQL session. Open `/admin` to review channels.

```sql
update music.users set is_admin = true where username = 'your_username';
```

## Supabase cutover and recovery

The app uses the `music` schema. The archive excludes platform services, cron, vault secrets, database roles and S3 objects. Before switching traffic, stop the old collector cron and pause writes. Take a final export with the original web and sync URLs exported in the shell. Use PostgreSQL 18 tools, Python with psycopg, and a fresh isolated staging database.

```sh
umask 077
python database/export_supabase.py database/backups/cutover.sql
createdb tynx_staging
psql -X -v ON_ERROR_STOP=1 -d tynx_staging -f database/backups/cutover.sql
pg_dump -Fc -O -x -n music -d tynx_staging -f database/backups/cutover.dump
```

The exporter shares one snapshot across both limited roles and reconstructs the notification and collector job sequences from the stored IDs. Compare counts, verify login, private playback, a new upload and the admin download before moving traffic. Keep the previous deployment and database intact until verification. Avoid two active writers. Reconcile any post-cutover writes before rollback.

The scheduler takes an immediate backup, then one every 86,400 seconds. It keeps seven completed archives by default. Adjust `BACKUP_INTERVAL_SECONDS` and `BACKUP_KEEP` in the environment. It reads each dump through pg_restore before publishing it atomically, then removes only older scheduled filenames. Use **Admin → Download latest DB backup** to retrieve the latest completed file. The volume is on the same host as PostgreSQL. Keep encrypted off-host copies for disaster recovery. Protect downloads as sensitive account data. A fresh export in `database/backups/` is separate from the scheduler volume.

## CI and deployment

GitHub Actions runs tests on pull requests and pushes to dev and main, builds Compose images and smoke-tests startup. The deployment job runs only on main when repository variable `VPS_DEPLOY_ENABLED=true`. Configure a protected production environment with `VPS_TARGET` (user@host), `VPS_SSH_KEY` and pinned `VPS_KNOWN_HOSTS`. Prepare `~/tynx/.env` on the VPS, restore the database first and grant the deployment account Docker access. The workflow transfers tracked files to a revision-specific directory and uses the same named volumes across revisions.

Railway can run the Go service using `railway.toml` with the repository root as the build context. Set `DATABASE_URL` to a securely reachable, direct VPS PostgreSQL connection, `BRIDGE_URL` to the private adapter origin, and provide the collector token and S3 settings. Run the adapter separately with its Compose command, PG connection settings and Telegram session. Avoid running two workers or exposing PostgreSQL and the adapter publicly. Vercel functions are unsuitable for this always-on subscription.

## Tests

Use Python 3.12, Go 1.26 and Node. Install `requirements.txt` in a virtual environment. Set `TTV_TEST_DATABASE_URL` only to a disposable database with the SQL migrations applied. Run these sequentially from the repository root.

```sh
python -m pytest -q
node --test tests/*.test.mjs
(cd services/collector && go test ./... && go vet ./...)
docker compose --env-file .env.example --profile mail config --quiet
```

## Features

- Streams audio from one or more configured Telegram channels with cover art when available
- Shows track names and Telegram thumbnails while audio is importing. Ready tracks play immediately, and requesting a pending track moves it to the front of the audio queue.
- Prefers embedded artwork and falls back to catalog covers and Telegram thumbnails
- Preserves imported Telegram photos. Channel owners can upload a replacement, and signed-in listeners can set their own profile image.
- Next track is preloaded, so songs change without a wait
- Search, sort, track likes and like counts, shuffle, repeat, keyboard shortcuts, lock-screen controls
- Open the full-screen player from the dock or the current track
- Use **Lyrics** and **Focus** separately or together in the full-screen player. Controls stay visible outside Focus. In Focus, they hide after four idle seconds. With lyrics on, Focus hides the cover and centers the lyrics over the visualizer. Select a synced line to seek to it. Double-click or double-tap the lyrics to switch between compact and full views, or press Enter with the lyrics list focused. Following resumes after four idle seconds during playback or when you select **Back to now**.
- Choose **Settings → Playback → Lyrics transition → Karaoke** for timed word highlighting. The player estimates the sweep when only line timestamps are available. Plain lyrics have no seek controls.
- In **Settings → Playback**, choose a title font, preview lyrics transitions, or select a visualizer. Title fonts leave the original lyrics typography and Persian Vazirmatn text intact.
- **Melt** is the default. **Tunnel**, **Minimal**, **Blocks** and **Light Show** are also enabled. Light Show asks before playing flashing lights the first time you cycle to it. Choose effects in **Settings → Playback → Enabled visualizers**. The seven classic effects are off by default. Open the full-screen player and press **V** or tap the visualizer button to cycle through presets. Use **Focus** with lyrics off for an unobstructed view. Each theme remembers your choice.
- These presets use WebGL 2 and a local WebAssembly analyzer. Browsers without WebGL 2 can use the classic effects. Enable Wave to use it as a fallback. Devices without audio analysis use simulated motion. Reduced motion hides the canvases and keeps Blob still.
- Each channel playlist has its own search, sort order and Liked filter. Start a track there to play from that selection. Filters are kept for the current page session, independently of the Library.
- Track menu for Play next, Download, sharing, and blacklisting a song or its singer. Manage the blacklist in **Settings → Playlist**.
- Playback settings for a sleep timer and a 0–15 second crossfade
- Switch between **Library**, **For You**, and **Discover** with a tap or a swipe on mobile. Follow channels from either browse list or a tynx invite link. In **Library → Sources**, select the followed channels and playlists you want to play together. Unfollowing a source keeps tracks that another selected source includes.
- Every account has a **Liked** playlist with a heart cover. Likes from public channels appear there publicly by default. Choose **Make private** on the playlist to hide it. Only you can see your likes from private channels.
- Open **Playlists → New playlist** or choose **Add to playlist** from a track menu. Signed-in listeners can combine up to 1,000 tracks across channels. New playlists start private. Public playlists display the creator’s username and can only include tracks from public channels. Making a channel private removes its tracks from public playlists. Making a playlist private removes other users’ follows.
- Download individual tracks
- Responsive: phones, tablets, laptops and big screens, portrait and landscape
- Optional username/password accounts with verified email recovery, channel requests, privacy controls, and account deletion
- Listening profile with links to recent and top tracks, listening streaks, session history, and follower totals for your channels
- In-app notifications for approved channel requests and new music from followed channels you enable
- Per-instance visitor limit (default 20 distinct visitors per hour)
- Configurable branding, default theme, and footer links

### Visualizer source

The GLSL shaders in [vendor/bloodify](services/frontend/static/vendor/bloodify) adapt [Bloodify 0.2.3](https://github.com/awesamarth/bloodify/tree/8e0915f06dec57738e9caffecf6fb62f1ccc2d90/visuals) and [Blood shader helpers](https://github.com/anomalyco/blood/tree/v0.0.23/pkg/shader). The directory includes the MIT licenses and notices. Normal builds use the checked-in `ear.wasm`. To rebuild the beat detector and palette extractor from the pinned Bloodify revision, install Blood 0.0.23, clang and wasm-ld and run `scripts/bloodify/build.sh /path/to/bloodify` on Linux. The [bridge](scripts/bloodify/bridge.blood) exposes audio analysis and cover sampling to the player.

## Settings and listening history

Open **Settings** for Appearance, Playback, Playlist, and Storage. Use **Playlists** to follow public playlists and **Settings → Playlist** to choose which follows are currently active. To request or manage a channel, sign in and open **Settings → Account**.
The `T` shortcut also cycles through the themes. Terminal uses warm amber
controls and pixel art for missing cover images. Spotify uses a cover gallery
and floating player.
Cyberpunk uses a synth display and angled tabs. Study has a paper-like layout
with serif headings. Arcade uses an amber cabinet, a marquee, and a pixel equalizer.

Open **…** in the library or Now Playing to play a track next, download it,
share its link and QR code, or blacklist it. Selecting another track to play
next replaces the current selection.

For tracks with verified credits, **View in…** opens a choice of
Apple Music, Spotify, SoundCloud, YouTube Music, and Telegram. Telegram opens the original
post when available. The collector saves direct streaming links
from the recording when available. Otherwise, the selected service opens a
search for the official title and artist. Unmatched tracks keep **View in
Telegram** when the original message is available.

Under **Playback** in Settings, start or cancel a sleep timer and set the
automatic crossfade length. Crossfade starts at Off and is unavailable on iOS.
A shared track is playable even if its channel is outside the recipient's
library selection, as long as that channel is still configured on the server.

**Profile** shows playback time, recent plays, listening streaks, your rotation, and session history. Guest history stays on that device. A signed-in profile uses your account's history across devices. Cover art is saved as it loads when the storage host allows cross-origin GET requests. **Settings → Storage → Clear cache** removes stored audio, cover art, lyrics, and library copies while keeping your settings and activity.

## Keyboard shortcuts

`Space` play/pause, `N`/`P` next/previous, `Left`/`Right` seek 10s, `Up`/`Down` volume, `M` mute, `S` shuffle, `R` repeat, `F` like, `V` visualizer, `T` theme, `/` search, `?` help.

On touch screens, swipe up on the player dock to open the full-screen player. Swipe down on its header or artwork to return to the dock. Swipe left or right on the dock or artwork for the next or previous track.

On mobile, swipe left or right across the main page to move between **Home**, **Library**, **For You**, and **Discover**. The hamburger menu offers the same destinations. Shared track links still open directly in the library.
