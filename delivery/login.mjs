// Creates TG_STREAM_SESSION. Run locally; never commit or share the output.
import readline from "node:readline";
import { TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
let muted = false;
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const write = rl._writeToOutput?.bind(rl);
if (write) rl._writeToOutput = (s) => { if (!muted) write(s); };
const ask = (q) => new Promise((r) => rl.question(q, (a) => r(a.trim())));
const askHidden = (q) => new Promise((r) => { rl.question(q, (a) => { muted = false; process.stdout.write("\n"); r(a); }); muted = true; });
const apiId = Number(process.env.TG_API_ID || (await ask("API ID (my.telegram.org/apps): ")));
const apiHash = process.env.TG_API_HASH || (await ask("API hash: "));
const client = new TelegramClient(new StringSession(""), apiId, apiHash, { connectionRetries: 5, deviceModel: "TeleFLAC delivery" });
client.setLogLevel("error");
await client.start({
  phoneNumber: () => ask("Phone (with country code): "),
  phoneCode: () => ask("Code Telegram sent you: "),
  password: () => askHidden("2FA password (hidden, if any): "),
  onError: (e) => console.error("[Login Error]", e.errorMessage || "login failed"),
});
const session = client.session.save();
await client.disconnect();
rl.close();
console.log("\nAdd this value privately to Deplexo as TG_STREAM_SESSION. Never commit it.");
console.log("\nTG_STREAM_SESSION=" + session + "\n");
process.exit(0);
