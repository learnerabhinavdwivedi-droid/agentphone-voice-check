import { createHmac, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

// Limits come from AgentPhone's docs: an interim chunk within the first second,
// the whole reply within five, and a 30 second default webhook timeout.
export const DEFAULTS = { firstSpeechMs: 1000, totalMs: 5000, timeoutMs: 30_000 };

const MARKUP = /<\/?[a-z][\w:-]*[^>]*>|```|\*\*|"?tool_calls"?\s*:/i;
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export function voiceEvent(transcript, history, callId) {
  return {
    event: "agent.message",
    channel: "voice",
    timestamp: new Date().toISOString(),
    agentId: "agt_voice_check",
    data: {
      callId,
      numberId: "num_voice_check",
      from: "+14155550123",
      to: "+12125550199",
      status: "in-progress",
      transcript,
      confidence: 0.95,
      direction: "inbound",
    },
    conversationState: null,
    recentHistory: history,
  };
}

export function sign(body, secret, timestamp = String(Math.floor(Date.now() / 1000))) {
  const digest = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return { "X-Webhook-Timestamp": timestamp, "X-Webhook-Signature": `sha256=${digest}` };
}

function post(url, body, headers, signal) {
  return fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Webhook-ID": randomUUID(),
      "X-Webhook-Event": "agent.message",
      ...headers,
    },
    body,
    signal,
    redirect: "manual",
  });
}

/** Send one caller turn and record what would be spoken, and when. */
export async function sendTurn({ url, secret, transcript, history = [], callId, timeoutMs = DEFAULTS.timeoutMs, hangUpEarly = false }) {
  const body = JSON.stringify(voiceEvent(transcript, history, callId));
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const turn = { transcript, status: null, stream: false, chunks: [], errors: [], firstSpeechMs: null, totalMs: null };

  const accept = (text) => {
    if (!text.trim()) return;
    let value;
    try {
      value = JSON.parse(text);
    } catch {
      turn.errors.push(`not valid JSON: ${text.trim().slice(0, 80)}`);
      return;
    }
    if (!isObject(value)) {
      turn.errors.push(`not a JSON object, so AgentPhone ignores it: ${text.trim().slice(0, 80)}`);
      return;
    }
    const at = elapsed();
    turn.chunks.push({ at, value });
    if (turn.firstSpeechMs === null && typeof value.text === "string" && value.text.trim()) turn.firstSpeechMs = at;
  };

  try {
    const res = await post(url, body, secret ? sign(body, secret) : {}, abort.signal);
    turn.status = res.status;
    turn.stream = (res.headers.get("content-type") ?? "").includes("application/x-ndjson");
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const bytes of res.body ?? []) {
      buffer += decoder.decode(bytes, { stream: true });
      if (turn.stream) {
        const lines = buffer.split("\n");
        buffer = lines.pop();
        lines.forEach(accept);
      }
      if (hangUpEarly) {
        abort.abort();
        return turn;
      }
    }
    accept(buffer + decoder.decode());
  } catch (error) {
    if (!hangUpEarly) {
      turn.errors.push(
        abort.signal.aborted ? `no complete reply within ${timeoutMs} ms` : `request failed: ${error.cause?.code ?? error.message}`
      );
    }
  } finally {
    clearTimeout(timer);
    turn.totalMs = elapsed();
  }
  return turn;
}

export const spoken = (turn) =>
  turn.chunks.map((c) => c.value.text).filter((t) => typeof t === "string" && t.trim()).join(" ");

const acts = (value) => ["hangup", "action", "digits", "press_digit", "dtmf"].some((key) => value[key]);

/** Judge one turn. level: "pass" | "warn" | "fail" */
export function judgeTurn(turn, limits = DEFAULTS) {
  const results = [];
  const add = (level, name, detail) => results.push({ level, name, detail });

  if (turn.status !== null && (turn.status < 200 || turn.status > 299)) {
    add("fail", "reply", `HTTP ${turn.status}: the caller hears silence`);
    return results;
  }
  for (const error of turn.errors) add("fail", "reply", error);
  if (!turn.chunks.length) {
    if (!turn.errors.length) add("fail", "reply", "empty reply: the caller hears silence");
    return results;
  }

  const last = turn.chunks.at(-1).value;
  const text = spoken(turn);
  if (!text && !turn.chunks.some((c) => acts(c.value))) add("fail", "reply", "nothing to say or do: the caller hears silence");
  else if (!turn.errors.length) add("pass", "reply", text || "(action only)");
  if (last.interim === true) add("fail", "turn closed", "last chunk is still interim, so the turn never closes");
  if (MARKUP.test(text)) add("warn", "speakable", "reply contains markup or tool-call text that may be read aloud");

  if (turn.firstSpeechMs !== null) {
    const slow = turn.firstSpeechMs > limits.firstSpeechMs;
    add(slow ? "warn" : "pass", "first speech", `${turn.firstSpeechMs} ms${slow ? ` (aim for ${limits.firstSpeechMs}): send an interim chunk first` : ""}`);
  }
  const slow = turn.totalMs > limits.totalMs;
  add(slow ? "warn" : "pass", "full reply", `${turn.totalMs} ms${slow ? ` (aim for ${limits.totalMs})` : ""}`);
  return results;
}

/** Requests that a webhook verifying signatures must refuse. */
export async function checkSignatures({ url, secret, timeoutMs = DEFAULTS.timeoutMs }) {
  const body = JSON.stringify(voiceEvent("Hello?", [], "call_signature_check"));
  const old = String(Math.floor(Date.now() / 1000) - 3600);
  const cases = [
    ["missing signature", {}],
    ["wrong signature", sign(body, `${secret}-wrong`)],
    ["changed body", sign(`${body} `, secret)],
    ["replayed after an hour", sign(body, secret, old)],
  ];
  const results = [];
  for (const [name, headers] of cases) {
    try {
      const res = await post(url, body, headers, AbortSignal.timeout(timeoutMs));
      await res.body?.cancel();
      const refused = res.status >= 400 && res.status < 500;
      results.push({ level: refused ? "pass" : "fail", name, detail: refused ? `refused (${res.status})` : `not refused (HTTP ${res.status})` });
    } catch (error) {
      results.push({ level: "fail", name, detail: `request failed: ${error.cause?.code ?? error.message}` });
    }
  }
  return results;
}

/** Drop the connection mid-reply, then check that the next turn still works. */
export async function checkDisconnect(options) {
  const callId = `call_${randomUUID()}`;
  await sendTurn({ ...options, callId, transcript: "Tell me about your opening hours.", hangUpEarly: true });
  await sleep(100); // let the server notice
  const next = await sendTurn({ ...options, callId, transcript: "Sorry, one more question." });
  const bad = judgeTurn(next).find((r) => r.level === "fail");
  return bad
    ? { level: "fail", name: "dropped connection", detail: `next turn failed: ${bad.detail}` }
    : { level: "pass", name: "dropped connection", detail: "next turn still answered" };
}

export async function runChecks({ url, secret, say, limits = {}, timeoutMs = DEFAULTS.timeoutMs }) {
  const merged = { ...DEFAULTS, ...limits };
  const callId = `call_${randomUUID()}`;
  const history = [];
  const turns = [];
  for (const transcript of say) {
    const turn = await sendTurn({ url, secret, transcript, history: [...history], callId, timeoutMs });
    turns.push({ ...turn, results: judgeTurn(turn, merged) });
    const at = new Date().toISOString();
    history.push({ content: transcript, direction: "inbound", channel: "voice", at });
    if (spoken(turn)) history.push({ content: spoken(turn), direction: "outbound", channel: "voice", at });
  }
  // A URL that refuses everything (a wrong path, say) proves nothing about signatures.
  const answers = turns.some((t) => t.status >= 200 && t.status <= 299);
  const security = secret && answers ? await checkSignatures({ url, secret, timeoutMs }) : [];
  const resilience = [await checkDisconnect({ url, secret, timeoutMs })];
  const all = [...turns.flatMap((t) => t.results), ...security, ...resilience];
  return { ok: !all.some((r) => r.level === "fail"), warnings: all.filter((r) => r.level === "warn").length, turns, security, resilience };
}
