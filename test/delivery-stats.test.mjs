import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createDeliveryHandler } from "../delivery/handler.js";
import { sealToken } from "../delivery/token.js";

const KEY = "delivery-stats-test-key-".padEnd(40, "x");
const sizes = { 1: 200, 2: 100, 3: 50 };
const streamer = {
  ready: true, connected: true, authorized: true, chunk: 100, prefetch: 0,
  async resolve(_peer, messageId) {
    if (messageId === 3) throw new Error("message missing");
    return { size: sizes[messageId], mime: "audio/flac", messageId };
  },
  async *read(file, start, end) {
    const length = file.messageId === 2 ? 20 : end - start + 1;
    yield Buffer.alloc(length, 1);
  },
  toDeliveryError() { return { code: "not_found", status: 404 }; }
};
const handler = createDeliveryHandler({ tokenKey: KEY, streamer, log: () => {} });
let server, base;
test.before(async () => {
  server = http.createServer((req, res) => {
    if (!handler.handle(req, res)) { res.statusCode = 404; res.end(); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = "http://127.0.0.1:" + server.address().port;
});
test.after(() => new Promise((resolve) => server.close(resolve)));
const token = (m, title) => sealToken(KEY, {
  p: { t: "channel", id: "1", h: "5" }, m, z: sizes[m], c: "audio/flac", t: title, a: "Test Artist"
}, 3600);
const play = async (m, title) => {
  try {
    const response = await fetch(base + "/a/" + token(m, title));
    await response.arrayBuffer();
    return response.status;
  } catch (error) {
    if (m !== 2) throw error;
    return 200; // the server intentionally closes a short response after recording it as interrupted
  }
};
const stats = () => fetch(base + "/delivery/stats", {
  headers: { Authorization: "Bearer " + KEY }
}).then((response) => response.json());

test("delivery stats expose unique completed tracks and bounded recent history", async () => {
  assert.equal(await play(1, "Track One"), 200);
  assert.equal(await play(1, "Track One"), 200);
  assert.equal(await play(2, "Cut Short"), 200);
  assert.equal(await play(3, "Missing"), 404);
  const result = await stats();
  assert.equal(result.totals.completed, 2);
  assert.equal(result.totals.interrupted, 1);
  assert.equal(result.totals.failed, 1);
  assert.equal(result.uniqueTracks, 1);
  assert.equal(result.uniqueTracksCapped, false);
  assert.deepEqual(result.recent.map((entry) => entry.status), ["failed", "interrupted", "completed", "completed"]);
  assert.equal(result.recent[2].title, "Track One");
});
