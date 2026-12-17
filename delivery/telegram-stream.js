import { Api, TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import bigInt from "big-integer";
export class DeliveryError extends Error {
  constructor(code, message, status = 502, retryAfter = 0) { super(message); this.code = code; this.status = status; this.retryAfter = retryAfter; }
}
export function chunkBytesFromKb(kb, fallbackKb = 256) {
  const n = Number(kb), ok = Number.isInteger(n) && n >= 4 && n <= 1024 && (n & (n - 1)) === 0;
  return (ok ? n : fallbackKb) * 1024;
}
const SESSION_BAD = /AUTH_KEY_DUPLICATED|AUTH_KEY_UNREGISTERED|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED/;
const FATAL = /FILE_ID_INVALID|LOCATION_INVALID|OFFSET_INVALID|LIMIT_INVALID/;
const PEER_UNKNOWN = /CHANNEL_INVALID|CHANNEL_PRIVATE|PEER_ID_INVALID|ACCESS_HASH_INVALID/;
const errText = (e) => String(e?.errorMessage || e?.message || e);
function setBounded(map, key, value, max) { map.delete(key); map.set(key, value); while (map.size > max) map.delete(map.keys().next().value); }
function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms); })]).finally(() => clearTimeout(timer));
}
export class TelegramStreamer {
  constructor({ client, chunkBytes = 256 * 1024, prefetch = 1, locationTtlMs = 600000, cacheMax = 64, timeoutMs = 25000, conflictRetryMs = 60000, log = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
    this.client = client; this.chunk = chunkBytes; this.prefetch = Math.max(0, Math.min(3, prefetch | 0)); this.locationTtlMs = locationTtlMs;
    this.cacheMax = cacheMax; this.timeoutMs = timeoutMs; this.conflictRetryMs = conflictRetryMs; this.log = log; this.sleep = sleep;
    this.files = new Map(); this.pending = new Map(); this.warmedAt = 0; this.authorized = false; this.lastError = ""; this.sessionErrorAt = 0; this.starting = null;
  }
  get connected() { return Boolean(this.client.connected); }
  get sessionConflict() { return this.sessionErrorAt > 0; }
  get ready() { return this.connected && this.authorized && !this.sessionConflict; }
  #noteSessionError(e) {
    this.sessionErrorAt = Date.now(); this.authorized = false; this.lastError = SESSION_BAD.exec(errText(e))?.[0] || "session error";
    this.log("session_error", `${this.lastError}. If it persists, create a new TG_STREAM_SESSION and ensure nothing else uses it.`);
    Promise.resolve(this.client.disconnect?.()).catch(() => {});
  }
  async ensureReady() {
    if (this.sessionErrorAt) { if (Date.now() - this.sessionErrorAt < this.conflictRetryMs) throw new DeliveryError("session_conflict", "delivery session unavailable", 503, 30); this.sessionErrorAt = 0; }
    if (this.client.connected && this.authorized) return;
    if (!this.starting) {
      this.starting = (async () => {
        try {
          if (!this.client.connected) { const ok = await withTimeout(Promise.resolve(this.client.connect()), this.timeoutMs, "telegram connect"); if (ok === false) throw new Error("could not connect to Telegram"); }
          if (!this.authorized) { await withTimeout(this.client.invoke(new Api.updates.GetState()), this.timeoutMs, "telegram authorization"); this.authorized = true; }
          this.lastError = "";
        } catch (e) { if (SESSION_BAD.test(errText(e))) this.#noteSessionError(e); else this.lastError = "cannot reach Telegram"; throw e; }
        finally { this.starting = null; }
      })();
    }
    return this.starting;
  }
  toDeliveryError(e) {
    if (e instanceof DeliveryError) return e;
    const t = errText(e);
    if (SESSION_BAD.test(t)) { if (!this.sessionErrorAt) this.#noteSessionError(e); return new DeliveryError("session_conflict", "delivery session unavailable", 503, 30); }
    if (e?.seconds) return new DeliveryError("flood_wait", "telegram rate limit", 503, Math.min(60, Number(e.seconds) + 1));
    if (/MESSAGE_ID_INVALID|MESSAGE_EMPTY|CHANNEL_PRIVATE|CHANNEL_INVALID|PEER_ID_INVALID/.test(t)) return new DeliveryError("not_found", "track not available", 404);
    return new DeliveryError("telegram_error", "telegram unavailable", 502, 2);
  }
  async resolve(peer, msgId, { fresh = false } = {}) {
    const key = `${peer.t}:${peer.id}:${msgId}`;
    if (!fresh) {
      const hit = this.files.get(key); if (hit && Date.now() - hit.at < this.locationTtlMs) return hit.file;
      const inflight = this.pending.get(key); if (inflight) return inflight;
    }
    const p = this.#load(peer, msgId).then((file) => { setBounded(this.files, key, { at: Date.now(), file }, this.cacheMax); return file; })
      .catch((e) => { throw this.toDeliveryError(e); }).finally(() => { if (this.pending.get(key) === p) this.pending.delete(key); });
    if (!fresh) this.pending.set(key, p);
    return p;
  }
  async #load(peer, msgId) {
    await this.ensureReady();
    const msg = await withTimeout(this.#fetchMessage(peer, msgId), this.timeoutMs, "telegram message lookup");
    const doc = msg?.media?.document;
    if (!doc || doc.className !== "Document") throw new DeliveryError("not_found", "message has no audio file", 404);
    return { location: new Api.InputDocumentFileLocation({ id: doc.id, accessHash: doc.accessHash, fileReference: doc.fileReference, thumbSize: "" }), dcId: doc.dcId, size: Number(doc.size), mime: doc.mimeType || "" };
  }
  async #fetchMessage(peer, msgId) {
    // Resolve the exact Telegram peer for every message lookup. messages.getMessages
    // without a peer is not sufficient for ordinary chats and user dialogs.
    const entity = peer.t === "channel"
      ? new Api.InputPeerChannel({ channelId: bigInt(peer.id), accessHash: bigInt(peer.h) })
      : peer.t === "chat"
        ? new Api.InputPeerChat({ chatId: bigInt(peer.id) })
        : new Api.InputPeerUser({ userId: bigInt(peer.id), accessHash: bigInt(peer.h) });
    try {
      const messages = await this.client.getMessages(entity, { ids: [Number(msgId)] });
      const m = messages?.[0];
      if (m && m.className === "Message") return m;
      throw new DeliveryError("not_found", "message not found", 404);
    } catch (e) {
      if (peer.t !== "channel" || !PEER_UNKNOWN.test(errText(e))) throw e;
      this.log("peer_fallback", "access hash rejected; looking the chat up through this session's dialogs");
      return this.#fetchViaDialogs(peer, msgId);
    }
  }
  async #fetchViaDialogs(peer, msgId) {
    if (Date.now() - this.warmedAt > 600000) { await this.client.getDialogs({ limit: 100 }); this.warmedAt = Date.now(); }
    const targets = [Number(`-100${peer.id}`), ...(peer.u ? [peer.u] : [])]; let last;
    for (const t of targets) { try { const [m] = await this.client.getMessages(t, { ids: [Number(msgId)] }); if (m && m.className !== "MessageEmpty") return m; } catch (e) { last = e; } }
    throw last || new DeliveryError("not_found", "message not found", 404);
  }
  async *read(file, start, end, { signal, refresh } = {}) {
    const C = this.chunk, state = { file, sender: await this.#sender(file.dcId), refreshing: null, migrations: 0, signal }, queue = [];
    let next = start - (start % C);
    const fill = () => { while (!signal?.aborted && queue.length < this.prefetch + 1 && next <= end) { const off = next, p = this.#getChunk(state, off, refresh); p.catch(() => {}); queue.push({ off, p }); next += C; } };
    try {
      fill();
      while (queue.length) {
        if (signal?.aborted) return;
        const { off, p } = queue.shift(); fill();
        const buf = await p; if (signal?.aborted) return;
        const from = Math.max(start - off, 0), to = Math.min(end - off + 1, buf.length);
        if (to > from) yield buf.subarray(from, to);
        if (buf.length < C && off + buf.length <= end) throw new DeliveryError("short_read", "telegram returned less data than expected", 502);
      }
    } finally { queue.length = 0; }
  }
  #sender(dcId) { return withTimeout(Promise.resolve(this.client.getSender(dcId)), this.timeoutMs, "telegram data-center connection"); }
  async #getChunk(state, off, refresh) {
    for (let attempt = 1; ; attempt++) {
      if (state.signal?.aborted) throw new Error("cancelled");
      const file = state.file;
      try {
        const res = await withTimeout(this.client.invokeWithSender(new Api.upload.GetFile({ location: file.location, offset: bigInt(off), limit: this.chunk }), state.sender), this.timeoutMs, "telegram chunk");
        if (!res?.bytes) throw new DeliveryError("unsupported", `unexpected Telegram response (${res?.className || "none"})`, 502);
        return res.bytes;
      } catch (e) {
        if (e instanceof DeliveryError) throw e;
        const t = errText(e);
        if (e?.newDc && state.migrations++ < 3) { state.sender = await this.#sender(e.newDc); attempt--; continue; }
        if (/FILE_REFERENCE/.test(t) && refresh && attempt < 4) {
          if (state.file === file) {
            state.refreshing ??= (async () => { this.log("file_reference_refresh", "file reference expired; refreshing from Telegram"); try { state.file = await refresh(); } finally { state.refreshing = null; } })();
            await state.refreshing;
          }
          continue;
        }
        if (e?.seconds && e.seconds <= 5 && attempt < 4) { await this.sleep(e.seconds * 1000 + 100); continue; }
        if (SESSION_BAD.test(t) || FATAL.test(t) || e?.seconds || attempt >= 3) throw e;
        this.log("chunk_retry", `offset ${off} attempt ${attempt}: ${t.slice(0, 120)}`);
        await this.sleep(400 * attempt);
        try { await this.ensureReady(); state.sender = await this.#sender(state.file.dcId); } catch {}
      }
    }
  }
}
export function createTelegramClient({ apiId, apiHash, session }) {
  const client = new TelegramClient(new StringSession(session), apiId, apiHash, { connectionRetries: 10, retryDelay: 2000, autoReconnect: true, deviceModel: "TeleFLAC delivery", appVersion: "1.0" });
  client.setLogLevel("error"); return client;
}
