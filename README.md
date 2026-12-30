# mcpd for OpenClaw

This OpenClaw plugin records each agent run in [mcpd](https://mcpd.sh): what the agent was asked, each model call
and tool call it made, the sub-agents it started, and what all of it cost.

![A recorded run in mcpd: a turn with two file reads and a sub-agent, each model call and tool call on a time line, and the tokens of the selected call](https://raw.githubusercontent.com/loruorg/mcpd-openclaw/main/store/run.png)

mcpd is open source. It runs on your own machine as one binary, or [hosted](https://mcpd.sh/app).

## Install

You need OpenClaw 2026.12.24 or later.

1. Start mcpd, or take the endpoint and an ingest key from the hosted app:

   ```sh
   docker run -d -p 4317:4317 -v mcpd:/data ghcr.io/loruorg/mcpd
   ```

2. Install the plugin. OpenClaw asks you to confirm the source, and to let the plugin read conversations:

   ```sh
   openclaw plugins install git:github.com/loruorg/mcpd-openclaw
   ```

3. Send your agent a message, then open http://localhost:4317.

## Settings

A local daemon without keys needs none. For another address or a key:

```sh
openclaw config set plugins.entries.mcpd.config.endpoint https://api.mcpd.sh
openclaw config set plugins.entries.mcpd.config.apiKey YOUR_INGEST_KEY
```

| Setting    | Variable                | Default                 |
| ---------- | ----------------------- | ----------------------- |
| `endpoint` | `MCPD_ENDPOINT`         | `http://localhost:4317` |
| `apiKey`   | `MCPD_API_KEY`          | none                    |
| `project`  | `MCPD_PROJECT`          | `default`               |
| `content`  | `MCPD_CAPTURE_PAYLOADS` | `true`                  |

A setting wins over its variable. The variables belong in the environment of the Gateway, for example in
`~/.openclaw/.env`. `apiKey` also takes a [SecretRef](https://docs.openclaw.ai/gateway/secrets).

The plugin needs OpenClaw's diagnostic events. They are on unless `diagnostics.enabled` is `false`.

OpenClaw also has an OpenTelemetry plugin that can send to mcpd.
[The guide](https://mcpd.sh/integrations/openclaw) compares the two. Use one of them for a project: with both, mcpd
counts the tokens of each turn twice.

## What it records

One turn of the agent is one trace.

- The turn: the message, the answer, the channel, what started it (a user, a cron job, a heartbeat), and how it ended.
- Each model call: model, provider, prompt, answer, the tools it asked for, stop reason, time to the first byte,
  tokens with the cached and the reasoning tokens, and the cost that OpenClaw calculates.
- Each tool call: input, output and error, with real start and end times. Calls that ran together overlap.
- Sub-agents, under the run that started them. The turn in which the agent reports their result is in the same trace.
- A stopped run is cancelled, a failed one has the error of the provider.

Turns of one chat share a thread, so mcpd shows them as a conversation. The trace ids are OpenClaw's own: the
`traceId` in its logs finds the run in mcpd.

Some things look different from what you may expect:

- OpenClaw's own work around a turn is in the trace too, with its tokens: `memory` when it takes notes before it
  shortens a session, `background_call` when it asks a model beside the turn. These have no texts, because OpenClaw does
  not give them to plugins.
- When OpenClaw shortens a session in the middle of a turn, the calls that it removed keep times, tokens and cost and
  can lose their texts.
- A prompt over 256 KB loses its oldest messages. `openclaw.messages_left_out` on the call says how many.
- The tests use OpenClaw's built-in runtime. When Claude Code or Codex runs a turn, OpenClaw reports the whole turn as
  [one model call](https://docs.openclaw.ai/gateway/opentelemetry/model-calls-and-metrics#model-call-observation-units).

## Privacy

Data goes to your mcpd endpoint and nowhere else. The plugin has no telemetry.

- Chat ids and sender ids are often phone numbers. mcpd gets a keyed hash in their place, and the key stays in
  OpenClaw's state folder. The same stand-ins replace these ids in the recorded texts. The message in which OpenClaw
  tells the model who wrote and in which chat is not recorded.
- Secrets that OpenClaw knows how to redact are taken out before anything is sent.
- `"content": false` leaves out prompts, answers, tool data and error texts. Times, tokens, cost, model names, tool
  names and error kinds stay.
- Incognito sessions are not recorded.

With content on, the messages themselves are stored as people wrote them.

## When mcpd is down

The agent does not wait for mcpd. The Gateway log gets one line that names the problem, and the runs of that time
are lost. When the Gateway stops, it waits at most 3 seconds for the last spans.

## Development

You need Node 24.16 or later.

```sh
npm ci
npm run lint
npm run check
npm test
npm run test:openclaw   # a real Gateway with a stub model
npm run build           # dist/ is in the repository, because OpenClaw installs from git without a build
```

[CONTRIBUTING.md](CONTRIBUTING.md) has the rest. Questions go to the
[issues](https://github.com/loruorg/mcpd-openclaw/issues) or hi@mcpd.sh.

## Star History

<a href="https://gitdebt.com/loruorg/mcpd-openclaw?ref=readme">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.gitdebt.com/api/repos/loruorg/mcpd-openclaw/chart.svg?theme=dark&animate=1" />
    <img alt="Cumulative GitHub stars for loruorg/mcpd-openclaw over time" src="https://api.gitdebt.com/api/repos/loruorg/mcpd-openclaw/chart.svg?theme=light&animate=1" />
  </picture>
</a>

## Contributors

<a href="https://gitdebt.com/loruorg/mcpd-openclaw?ref=readme">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.gitdebt.com/api/repos/loruorg/mcpd-openclaw/stats/contributors.svg?theme=dark&animate=1" />
    <img alt="Everyone who has landed commits in loruorg/mcpd-openclaw, ranked by commit count" src="https://api.gitdebt.com/api/repos/loruorg/mcpd-openclaw/stats/contributors.svg?theme=light&animate=1" />
  </picture>
</a>

## Licence

[Apache-2.0](LICENSE)
