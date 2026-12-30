import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { Home, pack, until } from './gateway.ts'
import { collector, type RecordedSpan, stubModel, stubTelegram } from './stubs.ts'

type Awaited1<T extends (...args: never[]) => Promise<unknown>> = Awaited<ReturnType<T>>

let plugin: Awaited1<typeof pack>
let model: Awaited1<typeof stubModel>
before(async () => {
  ;[plugin, model] = await Promise.all([pack(), stubModel()])
})
after(() => {
  plugin.remove()
  model.close()
})

/** The spans of the run that was asked this, when all of them have ended. */
function runOf(spans: RecordedSpan[], question: string): RecordedSpan[] | undefined {
  const root = spans.find(({ parent_span_id, input }) => !parent_span_id && input === question)
  const run = spans.filter(({ trace_id }) => trace_id === root?.trace_id)
  return root?.end_time && run.every(({ end_time }) => end_time) ? run : undefined
}

const kinds = (run: RecordedSpan[]) => run.map(({ name }) => name).sort()
const one = (run: RecordedSpan[], name: string) => {
  const span = run.find((candidate) => candidate.name === name)
  assert.ok(span, `no span ${name} in ${kinds(run)}`)
  return span
}

describe('OpenClaw with the plugin', { concurrency: true }, () => {
  describe('a Gateway that records', { concurrency: true }, () => {
    let mcpd: Awaited1<typeof collector>
    let telegram: Awaited1<typeof stubTelegram>
    let home: Home
    const find = (question: string) => until(() => runOf(mcpd.spans(), question), `the run "${question}"`)

    before(async () => {
      ;[mcpd, telegram] = await Promise.all([collector(), stubTelegram()])
      home = await Home.create({
        plugin: plugin.file,
        model: model.url,
        config: { endpoint: mcpd.url },
        openclaw: {
          channels: {
            telegram: {
              enabled: true,
              botToken: '123456:stub',
              apiRoot: telegram.url,
              dmPolicy: 'open',
              allowFrom: ['*'],
              network: { dangerouslyAllowPrivateNetwork: true },
            },
          },
          bindings: [{ agentId: 'main', match: { channel: 'telegram', accountId: 'default' } }],
        },
      })
      await home.start()
    })
    after(async () => {
      await home?.remove()
      mcpd?.close()
      telegram?.close()
    })

    test('tools that run together', async () => {
      await home.agent('parallel', 'case:parallel please')
      const run = await find('case:parallel please')
      assert.deepEqual(kinds(run), ['model_call', 'model_call', 'openclaw', 'read', 'read'])
      const root = one(run, 'openclaw')
      assert.ok(
        run.every(
          ({ parent_span_id, span_id }) => span_id === root.span_id || parent_span_id === root.span_id,
        ),
      )
      assert.ok(run.every(({ status }) => status === 'ok'))
      assert.equal(root.output, 'Done: alpha and beta')
      assert.equal(root.correlation.service_name, 'openclaw')
      const [first, second] = run.filter(({ name }) => name === 'model_call')
      assert.deepEqual([first?.usage?.input_tokens, first?.usage?.output_tokens], [1000, 40])
      assert.ok((first?.cost?.total_cost ?? 0) > 0)
      const roles = ((second?.input ?? []) as { role: string }[]).map(({ role }) => role)
      assert.deepEqual(roles, ['system', 'user', 'assistant', 'tool', 'tool'])
      const outputs = run.filter(({ name }) => name === 'read').map(({ output }) => output)
      assert.deepEqual(outputs.sort(), ['alpha\n', 'beta\n'])
    })

    test('a tool that fails', async () => {
      await home.agent('tool-error', 'case:tool-error please')
      const read = one(await find('case:tool-error please'), 'read')
      assert.equal(read.status, 'error')
      assert.match(read.error?.message ?? '', /not found.*missing\.txt/i)
    })

    test('a sub-agent', async () => {
      await home.agent('spawn', 'case:spawn please')
      const run = await until(() => {
        const found = runOf(mcpd.spans(), 'case:spawn please')
        return found && found.filter(({ kind }) => kind === 'agent_run').length === 3 && found
      }, 'the sub-agent and the turn after it')
      const root = one(run, 'openclaw')
      const nested = run.filter(({ name }) => name === 'main')
      assert.ok(nested.every(({ parent_span_id }) => parent_span_id === root.span_id))
      const child = nested.find(({ span_id }) =>
        run.some((s) => s.name === 'read' && s.parent_span_id === span_id),
      )
      assert.ok(child)
      assert.notEqual(child.correlation.session_id, root.correlation.session_id)
      assert.equal(child.correlation.thread_id, root.correlation.thread_id)
    })

    test('a model that refuses, and the next model that answers', async () => {
      await home.agent('fallback', 'case:fallback please')
      const run = await until(() => {
        const found = runOf(mcpd.spans(), 'case:fallback please')
        return found?.some(({ name, status }) => name === 'model_call' && status === 'ok') && found
      }, 'the second model')
      const calls = run.filter(({ name }) => name === 'model_call')
      assert.equal(calls.length, run.length - 1)
      const refused = calls.find(({ status }) => status === 'error')
      assert.match(refused?.error?.message ?? '', /the stub refused this request/)
      assert.equal(one(run, 'openclaw').status, 'ok')
    })

    test('a run that fails', async () => {
      await home.agent('refused', 'case:refused please')
      const root = one(await find('case:refused please'), 'openclaw')
      assert.equal(root.status, 'error')
      assert.match(root.error?.message ?? '', /the stub refused this request/)
    })

    test('a run that is stopped', async () => {
      const turn = home.agent('slow', 'case:slow please')
      const open = await until(() => {
        const call = mcpd.spans().find(({ status, name }) => status === 'unset' && name === 'model_call')
        return call && Date.now() - Date.parse(call.start_time) > 6_000 && call
      }, 'the open model call')
      await home.call('chat.abort', { sessionKey: 'agent:main:slow' })
      await turn
      const run = await until(() => {
        const spans = mcpd.spans().filter(({ trace_id }) => trace_id === open.trace_id)
        return spans.every(({ end_time }) => end_time) && spans
      }, 'the end of the stopped run')
      assert.deepEqual(
        run.map(({ status }) => status),
        ['cancelled', 'cancelled'],
      )
    })

    test('a message from a chat, without the ids and the name of the person', async () => {
      const person = { id: 4477001122, first_name: 'Priya', last_name: 'Raman', username: 'priya_r' }
      telegram.push({
        from: { is_bot: false, ...person },
        chat: { type: 'private', ...person },
        text: 'hello from a chat',
      })
      const run = await find('hello from a chat')
      const root = one(run, 'openclaw')
      assert.deepEqual(root.tags, ['telegram'])
      assert.match(root.correlation.user_id ?? '', /^user_[0-9a-f]{16}$/)
      assert.match(root.correlation.thread_id ?? '', /^chat_[0-9a-f]{16}$/)
      assert.doesNotMatch(JSON.stringify(run), /4477001122|Priya|Raman|priya_r/)
      await until(() => telegram.sent() > 0, 'the answer in the chat')
    })
  })

  describe('a Gateway without content', () => {
    let mcpd: Awaited1<typeof collector>
    let home: Home
    before(async () => {
      mcpd = await collector()
      home = await Home.create({
        plugin: plugin.file,
        model: model.url,
        config: { endpoint: mcpd.url, content: false },
      })
    })
    after(async () => {
      await home?.remove()
      mcpd?.close()
    })

    test('keeps the numbers, and sends the last spans before it stops', async () => {
      await home.start()
      await Promise.all([
        home.agent('one', 'case:parallel secret-word'),
        home.agent('two', 'case:tool-error secret-word'),
      ])
      await home.stop()
      const spans = mcpd.spans()
      assert.equal(spans.filter(({ name }) => name === 'openclaw').length, 2)
      assert.equal(spans.length, 9)
      assert.ok(spans.every(({ end_time }) => end_time))
      assert.ok(spans.every(({ input, output }) => input === undefined && output === undefined))
      assert.doesNotMatch(JSON.stringify(spans), /secret-word|alpha|missing\.txt/)
      assert.ok(spans.filter(({ usage }) => usage?.input_tokens === 1000).length === 4)
    })

    test('a turn without a Gateway is recorded too', async () => {
      let turn = await home.agent('local', 'case:parallel please', '--local')
      // OpenClaw looks for plugin updates in a process that can outlive the Gateway and holds its state.
      for (let n = 0; n < 15 && turn.code !== 0 && /maintenance|state ownership/.test(turn.output); n++) {
        await new Promise((done) => setTimeout(done, 3_000))
        turn = await home.agent('local', 'case:parallel please', '--local')
      }
      assert.equal(turn.code, 0, turn.output)
      assert.equal(mcpd.spans().length, 14)
      assert.ok(mcpd.spans().every(({ end_time }) => end_time))
    })
  })

  describe('a Gateway whose mcpd is not there', { concurrency: true }, () => {
    const cases = [
      { name: 'refuses the key', pattern: /refused the key/, server: () => collector(401) },
      {
        name: 'is down',
        pattern: /no answer from/,
        server: async () => ({ url: 'http://127.0.0.1:1', close: () => {} }),
      },
    ]
    for (const { name, pattern, server } of cases)
      test(`mcpd ${name}: the agent works, and the log has one line`, async () => {
        const mcpd = await server()
        const home = await Home.create({
          plugin: plugin.file,
          model: model.url,
          config: { endpoint: mcpd.url, apiKey: 'wrong' },
        })
        try {
          await home.start()
          const turns = await Promise.all(
            ['one', 'two', 'three'].map((key) => home.agent(key, 'case:parallel please')),
          )
          for (const { code, output } of turns) {
            assert.equal(code, 0)
            assert.match(output, /Done: alpha and beta/)
          }
          await until(() => home.warnings().length > 0, 'the warning')
          await home.stop()
          assert.equal(home.warnings().length, 1, home.warnings().join('\n'))
          assert.match(home.warnings()[0] ?? '', pattern)
        } finally {
          await home.remove()
          mcpd.close()
        }
      })
  })
})
