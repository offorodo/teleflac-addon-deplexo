# TeleFLAC Deplexo Delivery

Standalone Telegram audio-delivery service. Render remains the controller for search, indexing and encrypted playback-token generation. This service fetches audio from Telegram and streams it to BitChord; audio bytes do not pass through Render.

## Deploy

Deploy this repository on Deplexo using its Dockerfile (or the included `deplexo.yaml`). The service listens on port `8787` and reads the platform-provided `PORT` when available.

Set these environment variables in Deplexo:

| Variable | Required | Description |
|---|---:|---|
| `TG_API_ID` | Yes | Telegram API ID |
| `TG_API_HASH` | Yes | Telegram API hash |
| `TG_STREAM_SESSION` | Yes | Separate Telegram session used only by this service |
| `STREAM_TOKEN_KEY` | Yes | Same secret configured on Render |
| `DELIVERY_MAX_STREAMS` | No | Concurrent streams; recommended `2` for low-memory instances |
| `DELIVERY_CHUNK_KB` | No | Telegram chunk size; recommended `128` |
| `DELIVERY_PREFETCH` | No | Prefetched chunks; recommended `0` |
| `DELIVERY_STALL_SECONDS` | No | Stop a stream if the player stops reading; default `120` |

Generate a shared key locally with:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

Put the exact same generated value in `STREAM_TOKEN_KEY` on Deplexo and Render. Do not put Telegram sessions or secrets in GitHub.

## Telegram session

Use a second Telegram login for this service. Do not run the same session simultaneously on Render and Deplexo.

On your own computer:

```bash
git clone https://github.com/offorodo/teleflac-new-deplexo.git
cd teleflac-new-deplexo
npm install
TG_API_ID=your_api_id TG_API_HASH=your_api_hash npm run delivery:login
```

Complete the interactive login. Add the printed `TG_STREAM_SESSION` privately to Deplexo's environment variables. Never commit or paste it into chat.

## Render controller configuration

On the existing `teleflac-new` Render service, set:

- `DELIVERY_URL`: the public base URL assigned to this Deplexo deployment (no path or trailing slash).
- `STREAM_TOKEN_KEY`: exactly the same key configured on Deplexo.

Keep the controller's existing `TG_SESSION` and other settings unchanged. The controller and delivery service must use the same token format/key; keep `src/token.js` in the Render repository compatible with `delivery/token.js` here.

## Health and playback

After deployment, check:

`https://YOUR-DEPLOYMENT-HOST/delivery/health`

For a strict readiness check:

`https://YOUR-DEPLOYMENT-HOST/delivery/health?strict=1`

A ready response reports `"ready": true`. If not ready, inspect the response's Telegram status and Deplexo runtime logs before connecting Render.

Audio endpoint: `GET|HEAD /a/<encrypted-token>`. It supports byte ranges (206 Partial Content), HEAD, cancellation when the player seeks/stops, bounded chunks, backpressure, and a bounded number of concurrent streams.

## Resource-conscious defaults

For a small Deplexo instance, start with 2 streams, 128 KB chunks and no prefetch. Increase only after checking memory and playback stability.

The health endpoint reports active streams, memory and aggregate bytes sent. Logs report stream starts, completion, interruption and Telegram errors.

## Security and limitations

- Playback tokens are authenticated AES-256-GCM tokens and expire according to the controller's token TTL.
- This service does not expose a Telegram login endpoint.
- Protect all environment variables. Rotate the shared key on both services together if it is exposed.
- This repository contains the delivery component only; it does not include the controller's search/indexing API or BitChord addon manifest.
- Use Telegram content only where you have the right and authorization to access and stream it.
