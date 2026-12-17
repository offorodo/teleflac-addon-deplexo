import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createDeliveryHandler } from "../delivery/handler.js";

test("delivery stats expose live process CPU and RAM samples", async (t) => {
  const tokenKey = "test-stream-token-key-with-enough-length";
  const { handle } = createDeliveryHandler({
    tokenKey,
    streamer: { ready: true, connected: true, authorized: true, chunk: 128 * 1024, prefetch: 0 },
  });
  const server = createServer((req, res) => {
    if (!handle(req, res)) { res.writeHead(404); res.end(); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch("http://127.0.0.1:" + server.address().port + "/delivery/stats", {
    headers: { Authorization: "Bearer " + tokenKey },
  });
  assert.equal(response.status, 200);
  const stats = await response.json();
  assert.equal(typeof stats.cpuPercent, "number");
  assert.equal(stats.cpu.scope, "process");
  assert.ok(Object.hasOwn(stats.cpu, "percentOfLimit"), "CPU percent of container quota field is present");
  assert.ok(stats.cpu.percentOfLimit === null || (Number.isFinite(stats.cpu.percentOfLimit) && stats.cpu.percentOfLimit >= 0));
  assert.ok(stats.cpu.limitCores === null || (Number.isFinite(stats.cpu.limitCores) && stats.cpu.limitCores > 0));
  assert.ok(stats.memory.rssMB > 0);
  assert.ok(stats.memory.heapUsedMB > 0);
  assert.ok(Object.hasOwn(stats.memory, "limitBytes"), "container memory limit field is present");
  assert.ok(stats.memory.limitBytes === null || (Number.isFinite(stats.memory.limitBytes) && stats.memory.limitBytes > 0));
});
