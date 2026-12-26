# agentphone-voice-check

Test an [AgentPhone](https://agentphone.ai) voice webhook from your terminal. No phone call, no account, no dependencies.

AgentPhone's own webhook test covers messaging, not voice, so mistakes in a voice handler usually show up as silence on a real call. This tool plays the caller: it sends signed voice turns to your webhook, checks each reply, and measures how long the caller would wait to hear something.

This is an independent project, not made by AgentPhone.

## Try it

Needs Node 20 or newer.

```bash
node examples/good-server.js &
AGENTPHONE_WEBHOOK_SECRET=dev-secret node src/cli.js http://127.0.0.1:3000 --say "What are your opening hours?"
```

```
Caller: "What are your opening hours?"
  PASS  reply: Let me check that. You asked: What are your opening hours?
  PASS  first speech: 83 ms
  PASS  full reply: 690 ms

Signatures
  PASS  missing signature: refused (401)
  ...
```

Your handler really runs, including any bookings or messages it makes, so point this at a development server.

## What it checks

| Check | Fails when |
|---|---|
| Reply | It is empty, not a JSON object, an error status, or has nothing to say or do |
| Turn closed | The last streamed chunk is still `interim` |
| Signatures | A missing, wrong, altered or hour-old signature is accepted |
| Dropped connection | The next turn fails after a caller's connection drops mid-reply |

It warns, without failing, when speech starts after 1 second, the full reply takes over 5 seconds, or the text contains markup that may be read aloud. The time limits come from AgentPhone's [best practices](https://docs.agentphone.ai/documentation/reference/best-practices). Use `--strict` to fail on warnings in CI, and `--help` for all options.

## What it does not check

Times are for your webhook only. Speech recognition, speech synthesis and the phone network add to what a real caller waits. Make a real or browser call before going live.

## Tests

```bash
npm test
```

MIT licensed.
