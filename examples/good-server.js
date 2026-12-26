// A webhook that follows AgentPhone's voice guidance: verify, acknowledge at once, then answer.
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

function verified(body, headers, secret) {
  const timestamp = headers["x-webhook-timestamp"] ?? "";
  const signature = Buffer.from(headers["x-webhook-signature"] ?? "");
  if (!/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest("hex")}`);
  return signature.length === expected.length && timingSafeEqual(signature, expected);
}

export function goodServer(secret, thinkMs = 600) {
  return createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = Buffer.concat(parts);
    if (!verified(body, req.headers, secret)) return res.writeHead(401).end();
    const event = JSON.parse(body);
    if (event.event !== "agent.message" || event.channel !== "voice") return res.writeHead(200).end();

    res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    res.write(`${JSON.stringify({ text: "Let me check that.", interim: true })}\n`);
    await sleep(thinkMs); // your model or database call
    res.end(`${JSON.stringify({ text: `You asked: ${event.data.transcript}` })}\n`);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 3000);
  goodServer(process.env.AGENTPHONE_WEBHOOK_SECRET ?? "dev-secret").listen(port, "127.0.0.1", () => console.log(`http://127.0.0.1:${port}`));
}
