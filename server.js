import { createServer } from "node:http";
import { loadDelivery } from "./delivery/index.js";

const port = Number(process.env.PORT || 8787);
const delivery = await loadDelivery();

createServer((req, res) => {
  if (delivery && delivery(req, res)) return;
  const body = JSON.stringify({ ok: false, error: "not_found" });
  res.writeHead(404, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(req.method === "HEAD" ? undefined : body);
}).listen(port, "0.0.0.0", () => {
  console.log(`TeleFLAC Deplexo delivery listening on 0.0.0.0:${port}; Telegram delivery ${delivery ? "enabled" : "disabled"}`);
});