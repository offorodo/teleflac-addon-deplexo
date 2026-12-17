import { openToken } from "./token.js";
import { parseRange, formatBytes } from "./range.js";
import { Gate } from "./gate.js";
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
const PEER_TYPES = new Set(["channel", "chat", "user"]);
const DIGITS = /^\d{1,20}$/;
const SIGNED = /^-?\d{1,20}$/;
function validPayload(p) {
  return p && typeof p === "object" && p.p && PEER_TYPES.has(p.p.t) && DIGITS.test(String(p.p.id)) &&
    (p.p.t === "chat" || SIGNED.test(String(p.p.h))) && Number.isInteger(p.m) && p.m > 0 && Number.isInteger(p.z) && p.z >= 0;
}
function drained(res, signal, stallMs) {
  return new Promise((resolve, reject) => {
    if (signal.aborted || res.destroyed) return resolve();
    const done = (fn, v) => { clearTimeout(timer); res.off("drain", ok); res.off("close", ok); signal.removeEventListener("abort", ok); fn(v); };
    const ok = () => done(resolve);
    const timer = setTimeout(() => done(reject, Object.assign(new Error("player stopped reading"), { stalled: true })), stallMs);
    res.once("drain", ok); res.once("close", ok); signal.addEventListener("abort", ok, { once: true });
  });
}
export function createDeliveryHandler({ tokenKey, streamer, maxStreams = 4, queueWaitMs = 4000, stallTimeoutMs = 120000, log = (msg) => console.log(msg) }) {
  const gate = new Gate(maxStreams);
  const stats = { started: 0, completed: 0, interrupted: 0, failed: 0, rejectedBusy: 0, bytesOut: 0 };
  const currentStreams = new Map();
  const recent = [];
  const uniqueDone = new Set();
  const UNIQUE_CAP = 100000;
  let uniqueTracksCapped = false;
  const startedAt = Date.now();
  let cpuPrevious = { usage: process.cpuUsage(), at: process.hrtime.bigint() };
  const cgroupMemoryLimitBytes = () => {
    for (const path of ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"]) {
      try {
        const raw = readFileSync(path, "utf8").trim();
        if (raw && raw !== "max") {
          const value = Number(raw);
          if (Number.isFinite(value) && value > 0 && value < Number.MAX_SAFE_INTEGER) return value;
        }
      } catch {}
    }
    return null;
  };
  const cgroupCpuLimitCores = () => {
    try {
      const [quotaRaw, periodRaw] = readFileSync("/sys/fs/cgroup/cpu.max", "utf8").trim().split(/\\s+/);
      const quota = Number(quotaRaw), period = Number(periodRaw);
      return quotaRaw !== "max" && quota > 0 && period > 0 ? quota / period : null;
    } catch { return null; }
  };
  const sampleCpu = () => {
    const now = process.hrtime.bigint(), usage = process.cpuUsage();
    const elapsedUs = Number(now - cpuPrevious.at) / 1000;
    const cpuUs = (usage.user - cpuPrevious.usage.user) + (usage.system - cpuPrevious.usage.system);
    cpuPrevious = { usage, at: now };
    const percent = elapsedUs > 0 ? Math.max(0, cpuUs / elapsedUs * 100) : null;
    const limitCores = cgroupCpuLimitCores();
    return {
      percent: percent === null ? null : Number(percent.toFixed(1)),
      percentOfLimit: percent === null || !limitCores ? null : Number((percent / limitCores).toFixed(1)),
      limitCores, scope: "process", sampledAt: new Date().toISOString()
    };
  };
  const authorized = (req) => {
    const supplied = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const a = Buffer.from(supplied);
    const b = Buffer.from(tokenKey);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const baseHeaders = { "Access-Control-Allow-Origin": "*", "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges", "X-Content-Type-Options": "nosniff" };
  const plain = (res, status, extra = {}) => { res.writeHead(status, { ...baseHeaders, "Cache-Control": "no-store", "Content-Length": "0", ...extra }); res.end(); };
  const health = (req, res, strict) => {
    const m = process.memoryUsage(), mb = (n) => Math.round(n / 1048576 * 10) / 10, ready = Boolean(streamer.ready), cpu = sampleCpu();
    const body = JSON.stringify({ ok: true, role: "delivery", ready,
      telegram: { connected: streamer.connected, authorized: streamer.authorized, ...(streamer.lastError ? { lastError: streamer.lastError } : {}) },
      streams: { active: gate.active, max: gate.max, queued: gate.queued },
      limits: { chunkKB: streamer.chunk / 1024, prefetchChunks: streamer.prefetch },
      cpu, cpuPercent: cpu.percent,
      memory: { rssMB: mb(m.rss), heapUsedMB: mb(m.heapUsed), externalMB: mb(m.external), limitBytes: cgroupMemoryLimitBytes() },
      totals: { ...stats, bytesOut: undefined, bytesOutMB: mb(stats.bytesOut) }, uptimeSec: Math.round((Date.now() - startedAt) / 1000) });
    res.writeHead(strict && !ready ? 503 : 200, { ...baseHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(req.method === "HEAD" ? undefined : body);
  };
  const audioHeaders = (mime, size, r) => ({ ...baseHeaders, "Content-Type": mime || "application/octet-stream", "Accept-Ranges": "bytes", "Cache-Control": "private, no-store",
    "Content-Length": String(r ? r.end - r.start + 1 : size), ...(r ? { "Content-Range": `bytes ${r.start}-${r.end}/${size}` } : {}) });
  async function serve(req, res, payload) {
    if (req.method === "HEAD") {
      const r = parseRange(req.headers.range, payload.z);
      if (r === "invalid") return plain(res, 416, { "Content-Range": `bytes */${payload.z}` });
      res.writeHead(r ? 206 : 200, audioHeaders(payload.c, payload.z, r)); return res.end();
    }
    const peer = { t: payload.p.t, id: String(payload.p.id), h: payload.p.h === undefined ? undefined : String(payload.p.h), u: payload.p.u };
    const ac = new AbortController(), onClose = () => ac.abort();
    res.on("close", onClose); if (res.destroyed) ac.abort();
    let release = null, sent = 0, expected = 0, streamId; const t0 = Date.now();
    const remember = (status) => {
      recent.unshift({ at: new Date().toISOString(), status, title: String(payload.t || "Unknown track"), artist: String(payload.a || ""), bytesSent: sent, expectedBytes: expected, ms: Date.now() - t0 });
      if (recent.length > 20) recent.length = 20;
    };
    try {
      release = await gate.acquire(queueWaitMs, ac.signal);
      if (!release) { if (ac.signal.aborted) return; stats.rejectedBusy++; return plain(res, 503, { "Retry-After": "2" }); }
      if (ac.signal.aborted) return;
      const file = await streamer.resolve(peer, payload.m);
      if (ac.signal.aborted) return;
      const size = file.size;
      if (size === 0) return plain(res, 200);
      const r = parseRange(req.headers.range, size);
      if (r === "invalid") return plain(res, 416, { "Content-Range": `bytes */${size}` });
      const start = r ? r.start : 0, end = r ? r.end : size - 1; expected = end - start + 1;
      stats.started++;
      streamId = `${Date.now()}-${stats.started}-${Math.random().toString(36).slice(2, 8)}`;
      const current = { id: streamId, title: String(payload.t || "Unknown track"), artist: String(payload.a || ""), startedAt: new Date().toISOString(), bytesSent: 0, expectedBytes: expected, range: r ? `${start}-${end}` : "full file" };
      currentStreams.set(streamId, current);
      log(`[Delivery] start · ${current.artist ? `${current.artist} — ` : ""}${current.title} · ${r ? `bytes ${start}-${end}` : "full file"} · ${formatBytes(expected)}`);
      res.writeHead(r ? 206 : 200, audioHeaders(file.mime || payload.c, size, r)); res.flushHeaders();
      const refresh = () => streamer.resolve(peer, payload.m, { fresh: true });
      for await (const chunk of streamer.read(file, start, end, { signal: ac.signal, refresh })) {
        if (ac.signal.aborted) break;
        sent += chunk.length; stats.bytesOut += chunk.length; current.bytesSent = sent;
        if (!res.write(chunk)) await drained(res, ac.signal, stallTimeoutMs);
      }
      if (sent < expected) { stats.interrupted++; remember("interrupted"); log(`[Delivery] stopped by player · sent ${formatBytes(sent)} of ${formatBytes(expected)}`); if (!res.destroyed) res.destroy(); return; }
      stats.completed++; remember("completed");
      const uniqueKey = `${peer.t}:${peer.id}:${payload.m}`;
      if (uniqueDone.size < UNIQUE_CAP) uniqueDone.add(uniqueKey); else if (!uniqueDone.has(uniqueKey)) uniqueTracksCapped = true;
      log(`[Delivery] done · ${formatBytes(sent)} · ${Date.now() - t0} ms`); res.end();
    } catch (e) {
      if (ac.signal.aborted || e?.stalled) { stats.interrupted++; if (streamId) remember("interrupted"); log(`[Delivery] stopped · ${e?.stalled ? "player idle" : "player disconnected"} · sent ${formatBytes(sent)}`); res.destroy(); return; }
      const err = streamer.toDeliveryError(e); stats.failed++; remember("failed"); log(`[Delivery] failed · ${err.code} · sent ${formatBytes(sent)}`);
      if (!res.headersSent) plain(res, err.status, err.retryAfter ? { "Retry-After": String(err.retryAfter) } : {}); else res.destroy();
    } finally { if (typeof streamId !== "undefined") currentStreams.delete(streamId); res.off("close", onClose); release?.(); }
  }
  function handle(req, res) {
    const url = String(req.url || ""), q = url.indexOf("?"), path = q < 0 ? url : url.slice(0, q);
    const isHealth = path === "/delivery/health", isStats = path === "/delivery/stats";
    if (!isHealth && !isStats && !path.startsWith("/a/")) return false;
    if (req.method === "OPTIONS") { plain(res, 204, { "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS", "Access-Control-Allow-Headers": "Range", "Access-Control-Max-Age": "86400" }); return true; }
    if (req.method !== "GET" && req.method !== "HEAD") { plain(res, 405, { Allow: "GET, HEAD, OPTIONS" }); return true; }
    if (isHealth) { health(req, res, q >= 0 && /(^|&)strict=1(&|$)/.test(url.slice(q + 1))); return true; }
    if (isStats) {
      if (!authorized(req)) { plain(res, 401); return true; }
      const m = process.memoryUsage(), mb = (n) => Math.round(n / 1048576 * 10) / 10, cpu = sampleCpu();
      const body = JSON.stringify({
        ok: true, role: "delivery", ready: Boolean(streamer.ready),
        streams: { active: gate.active, max: gate.max, queued: gate.queued },
        totals: { ...stats },
        uniqueTracks: uniqueDone.size,
        uniqueTracksCapped,
        recent: [...recent],
        currentStreams: [...currentStreams.values()],
        cpu, cpuPercent: cpu.percent,
        memory: { rssMB: mb(m.rss), heapUsedMB: mb(m.heapUsed), externalMB: mb(m.external), limitBytes: cgroupMemoryLimitBytes() },
        uptimeSec: Math.round((Date.now() - startedAt) / 1000)
      });
      res.writeHead(200, { ...baseHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(req.method === "HEAD" ? undefined : body);
      return true;
    }
    const m = /^\/a\/([A-Za-z0-9_-]+)$/.exec(path), t = m ? openToken(tokenKey, m[1]) : { ok: false };
    if (!t.ok) { plain(res, t.reason === "expired" ? 410 : 404); return true; }
    if (!validPayload(t.payload)) { plain(res, 404); return true; }
    serve(req, res, t.payload).catch(() => { if (!res.headersSent) plain(res, 500); else res.destroy(); });
    return true;
  }
  return { handle, stats, gate };
}
