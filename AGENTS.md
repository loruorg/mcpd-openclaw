# mcpd for OpenClaw

- `src/index.ts` connects OpenClaw's events and hooks. `src/recorder.ts` builds the spans and knows nothing of
  OpenClaw's modules, so `test/recorder.test.ts` runs without a Gateway.
- Register only hooks that observe. `before_tool_call` blocks a tool when it fails, and OpenClaw writes transcripts
  in another way when a plugin has `before_message_write`.
- A span is written again when more is known, and mcpd replaces the whole span. So a span must keep all its fields
  until its last write.
- Never throw into OpenClaw, never wait for the network in a hook, and keep each map bounded.
- No raw chat id, sender id or session key in a span.
- `npm run build` before each commit: OpenClaw installs `dist/` from git.

Release: raise `version` in `package.json` and `package-lock.json`, push, then push the tag `vX.Y.Z`.
