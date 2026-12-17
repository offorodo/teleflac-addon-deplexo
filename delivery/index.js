import { MIN_KEY_LENGTH } from "./token.js";
const int = (value, fallback, min, max) => {
  const n = Number(value);
  return value !== undefined && value !== "" && Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};
export async function loadDelivery(env = process.env) {
  const need = ["STREAM_TOKEN_KEY", "TG_API_ID", "TG_API_HASH", "TG_STREAM_SESSION"];
  const missing = need.filter((k) => !String(env[k] || "").trim());
  if (missing.length === need.length) return null;
  const off = (why) => { console.error(`[Delivery] disabled: ${why}`); return null; };
  if (missing.length) return off(`missing ${missing.join(", ")}`);
  const tokenKey = env.STREAM_TOKEN_KEY.trim();
  if (tokenKey.length < MIN_KEY_LENGTH) return off(`STREAM_TOKEN_KEY must be at least ${MIN_KEY_LENGTH} characters`);
  const apiId = Number(env.TG_API_ID);
  if (!Number.isInteger(apiId) || apiId <= 0) return off("TG_API_ID must be a number");
  try {
    const [{ TelegramStreamer, createTelegramClient, chunkBytesFromKb }, { createDeliveryHandler }] =
      await Promise.all([import("./telegram-stream.js"), import("./handler.js")]);
    const log = (event, msg) => console.log(`[Delivery] ${event} · ${msg}`);
    let client;
    try { client = createTelegramClient({ apiId, apiHash: env.TG_API_HASH.trim(), session: env.TG_STREAM_SESSION.trim() }); }
    catch { return off("TG_STREAM_SESSION is not a valid session string"); }
    const streamer = new TelegramStreamer({ client, log, chunkBytes: chunkBytesFromKb(env.DELIVERY_CHUNK_KB), prefetch: int(env.DELIVERY_PREFETCH, 1, 0, 3) });
    const { handle } = createDeliveryHandler({
      tokenKey, streamer, maxStreams: int(env.DELIVERY_MAX_STREAMS, 4, 1, 64),
      stallTimeoutMs: int(env.DELIVERY_STALL_SECONDS, 120, 10, 3600) * 1000,
    });
    streamer.ensureReady().then(() => log("ready", "Telegram connected"), () => log("not_ready", streamer.lastError || "Telegram connection failed"));
    return handle;
  } catch (e) { return off(`could not load (${e.code || e.name})`); }
}
