import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { goodServer } from "../examples/good-server.js";
import { runChecks } from "../src/check.js";

const SECRET = "test-secret";
const NDJSON = { "Content-Type": "application/x-ndjson" };

async function serve(t, server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}
const replying = (handler) => createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d)).on("end", () => handler(res, JSON.parse(body)));
});
const check = async (t, handler, options = {}) =>
  runChecks({ url: await serve(t, replying(handler)), say: ["Hi"], timeoutMs: 1000, ...options });
const failures = (result) => result.turns[0].results.filter((r) => r.level === "fail").map((r) => r.detail).join("; ");

test("a webhook that follows the docs passes, with time to first speech measured separately", async (t) => {
  const url = await serve(t, goodServer(SECRET, 300));
  const result = await runChecks({ url, secret: SECRET, say: ["Hi", "Bye"] });
  assert.equal(result.ok, true, JSON.stringify(result, null, 2));
  assert.equal(result.warnings, 0);
  assert.equal(result.security.length, 4);
  for (const turn of result.turns) {
    assert.ok(turn.firstSpeechMs < 300, `first speech ${turn.firstSpeechMs}`);
    assert.ok(turn.totalMs >= 290, `total ${turn.totalMs}`);
  }
});

test("replies that leave the caller in silence fail", async (t) => {
  const cases = [
    [(res) => res.end(), /empty reply/],
    [(res) => res.end('"hello"'), /not a JSON object/],
    [(res) => res.end("[]"), /not a JSON object/],
    [(res) => res.end("hello"), /not valid JSON/],
    [(res) => res.end("{}"), /nothing to say/],
    [(res) => res.writeHead(500).end("{}"), /HTTP 500/],
    [(res) => res.writeHead(200, NDJSON).end('{"text":"One moment","interim":true}\n'), /never closes/],
    [() => {}, /no complete reply within/],
  ];
  for (const [handler, expected] of cases) {
    const result = await check(t, handler, { timeoutMs: 300 });
    assert.equal(result.ok, false);
    assert.match(failures(result), expected);
  }
});

test("a hangup or transfer without text is a valid reply", async (t) => {
  for (const reply of [{ hangup: true }, { action: "transfer" }, { digits: "1" }]) {
    assert.equal((await check(t, (res) => res.end(JSON.stringify(reply)))).ok, true);
  }
});

test("chunks split in the middle of a line or character are joined", async (t) => {
  const bytes = Buffer.from('{"text":"Olá","interim":true}\n{"text":"Pronto"}');
  const cut = bytes.indexOf(0xc3) + 1;
  const result = await check(t, (res) => {
    res.writeHead(200, NDJSON).write(bytes.subarray(0, cut));
    setTimeout(() => res.end(bytes.subarray(cut)), 30);
  });
  assert.equal(result.ok, true);
  assert.equal(result.turns[0].results[0].detail, "Olá Pronto");
});

test("slow speech and markup are warnings, not failures", async (t) => {
  const result = await check(t, (res) => setTimeout(() => res.end('{"text":"**Hi** <function_call>"}'), 80), { limits: { firstSpeechMs: 20 } });
  assert.equal(result.ok, true);
  assert.equal(result.warnings, 2);
});

test("a webhook that skips signature checks fails", async (t) => {
  const result = await check(t, (res) => res.end('{"text":"Hi"}'), { secret: SECRET });
  assert.equal(result.ok, false);
  assert.deepEqual(result.security.map((r) => r.level), ["fail", "fail", "fail", "fail"]);
});

test("signatures are not judged when no signed turn was accepted", async (t) => {
  const result = await check(t, (res) => res.writeHead(405).end(), { secret: SECRET });
  assert.equal(result.ok, false);
  assert.deepEqual(result.security, []);
});

test("later turns carry the conversation so far, but not the current line", async (t) => {
  const seen = [];
  await check(t, (res, event) => { seen.push(event); res.end('{"text":"Hello"}'); }, { say: ["One", "Two"] });
  assert.deepEqual(seen[0].recentHistory, []);
  assert.deepEqual(seen[1].recentHistory.map((h) => [h.direction, h.content]), [["inbound", "One"], ["outbound", "Hello"]]);
  assert.equal(seen[1].data.transcript, "Two");
});

test("a server that breaks after a dropped connection fails", async (t) => {
  let broken = false;
  const result = await check(t, (res) => {
    if (broken) return res.writeHead(500).end();
    res.on("close", () => { if (!res.writableFinished) broken = true; });
    res.writeHead(200, NDJSON).write('{"text":"Hm","interim":true}\n');
    setTimeout(() => res.end('{"text":"Hi"}\n'), 100);
  });
  assert.equal(result.turns[0].results[0].level, "pass");
  assert.equal(result.resilience[0].level, "fail");
});

test("the command line reports results through its exit code", async (t) => {
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const run = (args) => new Promise((resolve) =>
    execFile(process.execPath, [cli, ...args], { env: { ...process.env, AGENTPHONE_WEBHOOK_SECRET: SECRET } }, (error, stdout) => resolve({ code: error?.code ?? 0, stdout })));
  const url = await serve(t, goodServer(SECRET, 10));
  const good = await run([url, "--say", "Hi"]);
  assert.equal(good.code, 0, good.stdout);
  assert.match(good.stdout, /first speech/);
  assert.equal((await run([url, "--json"])).code, 0);
  assert.equal((await run(["not-a-url"])).code, 2);
  assert.equal((await run([url, "--timeout", "0"])).code, 2);
  assert.equal((await run(["http://127.0.0.1:9", "--say", "Hi"])).code, 1);
});
