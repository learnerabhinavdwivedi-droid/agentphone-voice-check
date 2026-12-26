#!/usr/bin/env node
import { parseArgs } from "node:util";
import { DEFAULTS, runChecks } from "./check.js";

const HELP = `Usage: agentphone-voice-check <webhook-url> [options]

Plays a caller against your AgentPhone voice webhook and checks the replies.

  --say <text>          What the caller says. Repeat it for more turns.
  --first-speech <ms>   Warn when speech starts later than this (default ${DEFAULTS.firstSpeechMs})
  --total <ms>          Warn when the full reply takes longer (default ${DEFAULTS.totalMs})
  --timeout <ms>        Give up on a turn after this (default ${DEFAULTS.timeoutMs})
  --strict              Exit 1 on warnings too
  --json                Print the full result as JSON
  --help                Show this help

Set AGENTPHONE_WEBHOOK_SECRET to sign requests and to check that bad signatures are refused.
Your handler really runs, so point this at a development server.`;

function fail(message) {
  console.error(`${message}\n\n${HELP}`);
  process.exit(2);
}

let args;
try {
  args = parseArgs({
    allowPositionals: true,
    options: {
      say: { type: "string", multiple: true },
      "first-speech": { type: "string" },
      total: { type: "string" },
      timeout: { type: "string" },
      strict: { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
} catch (error) {
  fail(error.message);
}
const { values, positionals } = args;
if (values.help) {
  console.log(HELP);
  process.exit(0);
}
if (positionals.length !== 1 || !/^https?:\/\//.test(positionals[0]) || !URL.canParse(positionals[0])) fail("Pass one http(s) webhook URL.");

const ms = (name, fallback) => {
  if (values[name] === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(values[name])) fail(`--${name} must be a positive number of milliseconds.`);
  return Number(values[name]);
};

const secret = process.env.AGENTPHONE_WEBHOOK_SECRET;
const result = await runChecks({
  url: positionals[0],
  secret,
  say: values.say ?? ["Hi, what are your opening hours?", "Can you book me in for tomorrow morning?"],
  limits: { firstSpeechMs: ms("first-speech", DEFAULTS.firstSpeechMs), totalMs: ms("total", DEFAULTS.totalMs) },
  timeoutMs: ms("timeout", DEFAULTS.timeoutMs),
});

if (values.json) {
  console.log(JSON.stringify(result, null, 2));
} else {
  const print = (r) => console.log(`  ${r.level.toUpperCase().padEnd(4)}  ${r.name}: ${r.detail}`);
  for (const turn of result.turns) {
    console.log(`\nCaller: "${turn.transcript}"`);
    turn.results.forEach(print);
  }
  console.log("\nSignatures");
  if (result.security.length) result.security.forEach(print);
  else console.log(`  SKIP  ${secret ? "no signed turn was accepted: check the URL and the secret" : "set AGENTPHONE_WEBHOOK_SECRET to check them"}`);
  console.log("\nResilience");
  result.resilience.forEach(print);
  console.log(`\n${result.ok ? "OK" : "FAILED"}${result.warnings ? `, ${result.warnings} warning(s)` : ""}`);
}
process.exitCode = result.ok && !(values.strict && result.warnings) ? 0 : 1;
