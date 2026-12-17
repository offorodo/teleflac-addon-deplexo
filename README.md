# TeleFLAC Deplexo Delivery

Standalone Telegram audio-delivery service for the BitChord Telegram addon.

**Deploy this repository on Deplexo.** Deploy [offorodo/teleflac-new](https://github.com/offorodo/teleflac-new) separately on Render. Render remains the controller for source management, indexing, search, metadata and encrypted playback-token creation. This service uses its own Telegram login to fetch original audio and stream it to BitChord. Audio bytes do not pass through Render.

## Why the project is split

The split uses the strengths of the free hosting plans you reported: Render has more CPU but about 5 GB outbound bandwidth; Deplexo has about 100 GB bandwidth but less CPU/RAM. Render handles CPU-heavy, low-bandwidth control work. Deplexo handles the high-bandwidth audio transfer with bounded memory use. These are reported plan figures, so check provider dashboards for current limits. Render still sends metadata and control traffic; audio bytes are what move to Deplexo.

## Architecture

```text
BitChord -> Render controller
             - Telegram sources, indexing and search
             - metadata and encrypted expiring playback token
         <- playback URL
BitChord -> Deplexo delivery
             - verifies token
             - uses TG_STREAM_SESSION
             - resolves Telegram message
             - fetches requested byte ranges/chunks
         <- audio bytes (HTTP Range / 206)
```

BitChord itself is not modified. Deplexo does not host the addon manifest or search API.

## Deploy on Deplexo

Connect this repository to Deplexo and deploy with the included Dockerfile (or `deplexo.yaml`). The service listens on port `8787` and uses the platform-provided `PORT` when available.

Required Deplexo variables:

| Variable | Description |
|---|---|
| `TG_API_ID` | Same Telegram API ID configured on Render |
| `TG_API_HASH` | Same Telegram API hash configured on Render |
| `TG_STREAM_SESSION` | Separate Telegram session used only by this delivery service |
| `STREAM_TOKEN_KEY` | Exact same shared key configured on Render |

Recommended low-memory stream settings:

| Variable | Recommended | Purpose |
|---|---:|---|
| `DELIVERY_MAX_STREAMS` | `2` | Limit concurrent streams |
| `DELIVERY_CHUNK_KB` | `128` | Bound each Telegram file request |
| `DELIVERY_PREFETCH` | `0` | Avoid fetching extra chunks ahead of playback |
| `DELIVERY_STALL_SECONDS` | `120` | Stop when the player stops reading |

The code defaults are 4 concurrent streams, 256 KB chunks and 1 prefetched chunk. The live health response previously showed those values. Set the recommended values explicitly if you want to reduce RAM pressure.

## Telegram sessions: use two different session strings

Render uses `TG_SESSION` for indexing/search. Deplexo uses `TG_STREAM_SESSION` for audio retrieval. Generate a **different session string** for Deplexo; do not copy Render's session value.

Both sessions should belong to the Telegram account that can access the same source chats/channels. Deplexo must be able to read the Telegram messages referenced by Render's tokens. The session strings must be different because the two hosts run independent Telegram clients. Reusing the same authorization key concurrently can cause session conflicts such as `AUTH_KEY_DUPLICATED`; separate sessions keep playback login failures isolated from indexing/search.

The Telegram API ID and API hash can be the same on both services. They identify the Telegram application, not the individual login session.

Generate the Deplexo session on your own computer:

```bash
git clone https://github.com/offorodo/teleflac-new-deplexo.git
cd teleflac-new-deplexo
npm install
TG_API_ID=your_api_id TG_API_HASH=your_api_hash npm run delivery:login
```

Complete login and store the printed `TG_STREAM_SESSION` directly in Deplexo's secret environment settings. Never commit it or paste it into chat.

## Shared token key: must be identical

Render creates encrypted playback tokens; Deplexo verifies and decrypts them. Both services must use exactly the same `STREAM_TOKEN_KEY`.

Generate one key locally:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

Copy the same output into `STREAM_TOKEN_KEY` on Render and Deplexo. Do not generate separate keys. Keep it private; if exposed, rotate it on both services together.

## Render controller settings

In the separate Render service for `offorodo/teleflac-new`, set:

| Variable | Value |
|---|---|
| `DELIVERY_URL` | `https://offorodo-addon.de.deplexo.com` (base URL only; no trailing slash or route) |
| `STREAM_TOKEN_KEY` | Same exact value as Deplexo |

Keep Render's existing `TG_SESSION`, `TG_CHANNELS`, `ADDON_SECRET`, `TG_API_ID` and `TG_API_HASH`. Do not put `TG_STREAM_SESSION` on Render or replace `TG_SESSION`. Add the Render manifest URL to BitChord; do not add the Deplexo URL as an addon.

## Health check

Open:

`https://offorodo-addon.de.deplexo.com/delivery/health?strict=1`

A healthy response includes `ok: true`, `ready: true`, `telegram.connected: true` and `telegram.authorized: true`.

The root URL `https://offorodo-addon.de.deplexo.com/` may return `not_found`; this is expected because there is no homepage route. Do not put the health path in Render's `DELIVERY_URL`.

## Streaming

Audio endpoint: `GET|HEAD /a/<encrypted-token>`.

The service verifies the expiring token, resolves the referenced Telegram peer/message with its own Telegram session, reads requested byte ranges and streams original audio. It supports HTTP Range/`206 Partial Content`, seeking, cancellation, backpressure and a bounded number of concurrent streams. It does not transcode audio.

## Keep the repositories compatible

Render signs tokens in `src/token.js`; this service verifies them in `delivery/token.js`. Keep token version, HKDF-SHA256 salt/info, AES-256-GCM layout, minimum key length and payload fields compatible. The peer reference format must also match: channel/chat/user type, peer ID, access hash for channel/user, and optional username. The token includes the Telegram message ID, file size and content type. If one repository changes this contract, update the other repository too and test playback before deploying.

## Verify real playback

1. Confirm this health check is ready.
2. Confirm Render logs show `[Startup] Audio delivery: https://offorodo-addon.de.deplexo.com`.
3. Search for a Telegram track in BitChord and play it.
4. Check Deplexo health/logs: `totals.started` and `bytesOutMB` should increase; `completed` should increase after a requested range finishes.
5. Check for `[Delivery] start`, `[Delivery] done`, `[Delivery] stopped` or `[Delivery] failed` in Deplexo logs. Seeking/stopping can cause an interruption and is not automatically an error.

## Security

- Keep `TG_STREAM_SESSION`, `TG_API_HASH` and `STREAM_TOKEN_KEY` in Deplexo secret environment settings, never in GitHub.
- Keep Render's `TG_SESSION` and `ADDON_SECRET` private on Render.
- Use Telegram content only where you have the right and authorization to access and stream it.
