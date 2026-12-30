import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Span } from 'mcpd-sdk'
import { Recorder, type RecorderOptions } from '../src/recorder.ts'

const TRACE = 'a'.repeat(32)
const RUN = '3e4fbe94-92a4-4c4f-ad27-8eefe6b7509d'
const CHILD = 'c749306e-f328-4494-9bea-0858fb8e9b2d'
const SESSION = '97d19e66-7017-49a5-845b-20c7fedbf243'
const T0 = Date.parse('2027-01-05T10:00:00.000Z')

const id = (n: number) => n.toString(16).padStart(16, '0')
const trace = (span: number, parent?: number) => ({
  traceId: TRACE,
  spanId: id(span),
  ...(parent === undefined ? {} : { parentSpanId: id(parent) }),
})

function setup(options: Partial<RecorderOptions> = {}) {
  const spans = new Map<string, Span>()
  const recorder = new Recorder({
    project: 'default',
    content: true,
    record: (span) => spans.set(span.spanId, structuredClone(span)),
    alias: (prefix, value) => `${prefix}_${value.length}`,
    clean: (text) => text.replaceAll('sk-secret', '***'),
    ...options,
  })
  const span = (n: number) => {
    const found = spans.get(id(n))
    assert.ok(found, `span ${n} was not recorded`)
    return found
  }
  return { recorder, spans, span }
}

const scope = {
  runId: RUN,
  sessionId: SESSION,
  sessionKey: 'agent:main:telegram:direct:4477001',
  agentId: 'main',
}
const model = { provider: 'stub', model: 'stub-large' }
const start = (at: number, span: number, parent = 99) => ({
  ...scope,
  ts: T0 + at,
  harnessId: 'openclaw',
  channel: 'telegram',
  trigger: 'user',
  trace: trace(span, parent),
})
const end = (at: number, outcome: 'completed' | 'aborted' | 'timed_out' | 'error' = 'completed') => ({
  ...scope,
  ts: T0 + at,
  outcome,
})
const call = (n: number, at: number, span: number) => ({
  ...scope,
  ...model,
  callId: `${RUN}:model:${n}`,
  ts: T0 + at,
  trace: trace(span, 50),
})
const answer = (at: number, content: unknown[], more: object = {}) => ({
  role: 'assistant',
  ...model,
  content,
  timestamp: T0 + at,
  stopReason: 'stop',
  responseId: `answer-${at}`,
  ...more,
})
const said = (text: string) => ({ type: 'text', text })
const USAGE = {
  input: 402,
  output: 40,
  cacheRead: 600,
  cacheWrite: 0,
  reasoningTokens: 8,
  cost: { total: 0.002 },
}

test('a turn with two tools is one trace', () => {
  const { recorder, span, spans } = setup()
  recorder.runStarted(start(0, 1))
  recorder.prompt(
    { systemPrompt: 'Be brief.', tools: [{ name: 'read' }] },
    { runId: RUN, senderId: '+15550100', channel: 'telegram' },
  )
  recorder.modelStarted(call(1, 10, 2))
  recorder.modelEnded({ ...call(1, 50, 2), usage: USAGE, timeToFirstByteMs: 14, responseModel: 'stub-1' })
  for (const [n, tool] of [
    [3, 'a'],
    [4, 'b'],
  ] as const) {
    recorder.toolStarted({ ...scope, toolName: 'read', toolCallId: tool, ts: T0 + 60, trace: trace(n, 50) })
  }
  recorder.toolContent({
    runId: RUN,
    toolCallId: 'b',
    params: { path: 'b.txt' },
    result: { content: [said('beta sk-secret')], details: {} },
  })
  recorder.toolEnded({ ...scope, toolName: 'read', toolCallId: 'b', ts: T0 + 70, trace: trace(4, 50) })
  recorder.toolEnded({ ...scope, toolName: 'read', toolCallId: 'a', ts: T0 + 80, trace: trace(3, 50) })
  recorder.toolContent({
    runId: RUN,
    toolCallId: 'a',
    params: { path: 'a.txt' },
    result: { content: [said('alpha')] },
  })
  recorder.modelStarted(call(2, 90, 5))
  recorder.agentEnded({
    runId: RUN,
    messages: [
      { role: 'user', content: 'old question', timestamp: T0 - 9000 },
      answer(-8000, [said('old answer')]),
      { role: 'user', content: [said('read both')], timestamp: T0 },
      answer(
        11,
        [said('I will.'), { type: 'toolCall', id: 'a', name: 'read', arguments: { path: 'a.txt' } }],
        {
          stopReason: 'toolUse',
        },
      ),
      { role: 'toolResult', toolCallId: 'a', toolName: 'read', content: [said('alpha')], timestamp: T0 + 80 },
      answer(91, [said('Done.')]),
    ],
  })
  recorder.modelEnded({ ...call(2, 120, 5), usage: USAGE })
  recorder.runEnded(end(130))

  assert.equal(spans.size, 5)
  const root = span(1)
  assert.deepEqual(
    [root.name, root.kind, root.status, root.isRoot, root.parentSpanId, root.entityName, root.durationNs],
    ['openclaw', 'agent_run', 'ok', true, undefined, 'main', 130e6],
  )
  assert.deepEqual([root.input, root.output, root.tags], ['read both', 'Done.', ['telegram']])
  assert.deepEqual(root.correlation, {
    project: 'default',
    sessionId: SESSION,
    threadId: `chat_${scope.sessionKey.length}`,
    runId: RUN,
    userId: 'user_18',
  })
  for (const n of [2, 3, 4, 5]) {
    assert.equal(span(n).parentSpanId, id(1))
    assert.equal(span(n).status, 'ok')
    assert.equal(span(n).correlation.userId, 'user_18')
  }
  const first = span(2)
  assert.deepEqual(first.usage, {
    inputTokens: 1002,
    outputTokens: 40,
    totalTokens: 1042,
    inputDetails: { text: 402, cacheRead: 600, cacheWrite: 0 },
    outputDetails: { text: 32, reasoning: 8 },
  })
  assert.equal(first.cost?.totalCost, 0.002)
  assert.deepEqual(first.input, [
    { role: 'system', content: 'Be brief.' },
    { role: 'user', content: 'old question' },
    { role: 'assistant', content: 'old answer' },
    { role: 'user', content: 'read both' },
  ])
  assert.deepEqual(first.output, {
    role: 'assistant',
    content: 'I will.',
    tool_calls: [{ id: 'a', type: 'function', function: { name: 'read', arguments: '{"path":"a.txt"}' } }],
  })
  const facts = first.attributes as Record<string, unknown>
  assert.deepEqual(facts['gen_ai.response.finish_reasons'], ['tool_calls'])
  assert.equal(facts['gen_ai.response.model'], 'stub-1')
  assert.equal(facts['mcpd.time_to_first_token_ms'], 14)
  assert.deepEqual(facts['openclaw.tools'], ['read'])
  assert.equal((span(5).input as unknown[]).length, 6)
  assert.deepEqual([span(3).input, span(3).output], [{ path: 'a.txt' }, 'alpha'])
  assert.deepEqual([span(4).input, span(4).output], [{ path: 'b.txt' }, 'beta ***'])
})

test('a sub-agent and the turn after it stay in the trace of the run that started it', () => {
  const { recorder, span } = setup()
  recorder.runStarted(start(0, 1))
  recorder.prompt({}, { runId: RUN, senderId: '7', channel: 'telegram' })
  recorder.runEnded(end(10))
  const key = 'agent:reader:subagent:1f86a3fd'
  recorder.runStarted({
    ...start(20, 7, 1),
    runId: CHILD,
    sessionKey: key,
    sessionId: CHILD,
    agentId: 'reader',
  })
  recorder.modelStarted({ ...call(1, 30, 8), runId: CHILD, sessionKey: key, sessionId: CHILD })
  const child = span(7)
  assert.deepEqual(
    [child.name, child.isRoot, child.parentSpanId, child.tags],
    ['reader', false, id(1), undefined],
  )
  assert.equal(child.correlation.sessionId, CHILD)
  assert.equal(child.correlation.threadId, span(1).correlation.threadId)
  assert.equal(span(8).parentSpanId, id(7))
  assert.equal(span(8).correlation.sessionId, CHILD)
})

test('work of OpenClaw around a run stays in its trace', () => {
  const { recorder, span } = setup()
  recorder.runStarted(start(0, 1))
  recorder.runEnded(end(10))
  const key = 'agent:main:internal-session-effects:x'
  const memory = { ...start(20, 7), runId: CHILD, sessionKey: key, sessionId: 'internal', trigger: 'memory' }
  recorder.runStarted(memory)
  recorder.modelStarted({ ...call(1, 30, 8), runId: 'title', trace: trace(8, 98) })
  recorder.modelEnded({ ...call(1, 40, 8), runId: 'title', usage: USAGE, trace: trace(8, 98) })
  assert.deepEqual([span(7).name, span(7).parentSpanId, span(7).isRoot], ['memory', id(1), false])
  assert.equal(span(7).correlation.sessionId, SESSION)
  assert.deepEqual([span(8).name, span(8).parentSpanId, span(8).status], ['background_call', id(1), 'ok'])
  assert.equal(span(8).usage?.outputTokens, 40)
})

test('answers of calls that follow each other at once go to their own call', () => {
  const { recorder, span } = setup()
  recorder.runStarted(start(0, 1))
  for (const n of [1, 2, 3]) {
    recorder.modelStarted(call(n, n * 10, 1 + n))
    recorder.modelEnded(call(n, n * 10 + 9, 1 + n))
  }
  const answers = [1, 2, 3].map((n) => answer(n * 10, [said(`answer ${n}`)]))
  recorder.agentEnded({ runId: RUN, messages: answers })
  const outputs = [2, 3, 4].map((n) => (span(n).output as { content: string }).content)
  assert.deepEqual(outputs, ['answer 1', 'answer 2', 'answer 3'])
})

test('a refused model call fails the run, and a retry on the next model repairs it', () => {
  const { recorder, span } = setup()
  recorder.runStarted(start(0, 1))
  recorder.modelStarted(call(1, 10, 2))
  recorder.modelEnded({ ...call(1, 20, 2), errorCategory: 'Error', usage: { input: 0, output: 0 } })
  const refused = { stopReason: 'error', errorType: 'rate_limit', errorMessage: '429 slow down' }
  recorder.agentEnded({ runId: RUN, messages: [{ role: 'user', content: 'hi' }, answer(15, [], refused)] })
  recorder.runEnded(end(30))
  assert.deepEqual(span(1).error, { kind: 'rate_limit', message: '429 slow down' })
  assert.deepEqual([span(1).status, span(2).status], ['error', 'error'])
  assert.deepEqual(span(2).error, { kind: 'rate_limit', message: '429 slow down' })
  assert.equal(span(2).usage, undefined)

  recorder.runStarted(start(40, 11))
  assert.deepEqual([span(1).status, span(1).endTime, span(1).error], ['unset', undefined, undefined])
  recorder.modelStarted(call(2, 50, 3))
  recorder.modelEnded({ ...call(2, 60, 3), usage: USAGE })
  recorder.agentEnded({
    runId: RUN,
    messages: [{ role: 'user', content: 'hi' }, answer(51, [said('Hello.')])],
  })
  recorder.runEnded(end(70))
  assert.deepEqual([span(1).status, span(1).output, span(1).durationNs], ['ok', 'Hello.', 70e6])
  assert.equal(span(3).parentSpanId, id(1))
})

test('a stopped run is cancelled, with everything in it', () => {
  const { recorder, span } = setup()
  recorder.runStarted(start(0, 1))
  recorder.modelStarted(call(1, 10, 2))
  recorder.toolStarted({ ...scope, toolName: 'exec', toolCallId: 'x', ts: T0 + 20, trace: trace(3, 50) })
  recorder.agentEnded({
    runId: RUN,
    messages: [answer(90, [], { stopReason: 'aborted', errorMessage: 'aborted' })],
  })
  recorder.modelEnded({ ...call(1, 100, 2), errorCategory: 'Error', failureKind: 'aborted' })
  recorder.runEnded(end(110, 'aborted'))
  assert.deepEqual([span(1).status, span(2).status], ['cancelled', 'cancelled'])
  assert.equal(span(1).error, undefined)
  assert.equal(span(3).endTime, undefined)
  recorder.close()
  assert.deepEqual([span(3).status, span(3).endTime], ['cancelled', '2027-01-05T10:00:00.110Z'])
})

test('a tool that fails keeps its message, and one that is denied its reason', () => {
  const { recorder, span } = setup()
  recorder.runStarted(start(0, 1))
  const tool = { ...scope, toolName: 'read', toolCallId: 'm', trace: trace(3, 50) }
  recorder.toolStarted({ ...tool, ts: T0 + 10 })
  recorder.toolEnded({ ...tool, ts: T0 + 12, errorCategory: 'Error', terminalReason: 'failed' })
  recorder.toolContent({ runId: RUN, toolCallId: 'm', params: {}, result: {}, error: 'File not found: x' })
  assert.deepEqual(
    [span(3).status, span(3).error],
    ['error', { kind: 'Error', message: 'File not found: x' }],
  )
  const denied = { ...scope, toolName: 'exec', toolCallId: 'd', trace: trace(4, 50) }
  recorder.toolStarted({ ...denied, ts: T0 + 20 })
  recorder.toolEnded({ ...denied, ts: T0 + 21, deniedReason: 'policy', reason: 'exec is not allowed' })
  assert.deepEqual(span(4).error, { kind: 'policy', message: 'exec is not allowed' })
})

test('without content no text leaves, not even in errors', () => {
  const { recorder, spans } = setup({ content: false })
  recorder.runStarted(start(0, 1))
  recorder.prompt({ systemPrompt: 'private system' }, { runId: RUN })
  recorder.modelStarted(call(1, 10, 2))
  const tool = { ...scope, toolName: 'read', toolCallId: 'm', trace: trace(3, 50) }
  recorder.toolStarted({ ...tool, ts: T0 + 20 })
  recorder.toolContent({
    runId: RUN,
    toolCallId: 'm',
    params: { p: 'private' },
    result: 'private',
    error: 'private',
  })
  recorder.toolEnded({ ...tool, ts: T0 + 22, errorCategory: 'Error' })
  const failed = { stopReason: 'error', errorType: 'overloaded', errorMessage: 'private' }
  recorder.agentEnded({
    runId: RUN,
    error: 'private',
    messages: [{ role: 'user', content: 'private' }, answer(11, [said('private')], failed)],
  })
  recorder.modelEnded({ ...call(1, 30, 2), errorCategory: 'Error' })
  recorder.runEnded(end(40))
  assert.equal(spans.size, 3)
  assert.doesNotMatch(JSON.stringify([...spans.values()]), /private/)
  assert.deepEqual(spans.get(id(2))?.error, { kind: 'overloaded', message: 'overloaded' })
})

test('ids of a chat stay out, and an incognito session leaves nothing', () => {
  const { recorder, spans } = setup()
  recorder.runStarted({ ...start(0, 1), sessionId: '+15550100', runId: 'msg:+15550100' })
  recorder.prompt({}, { runId: 'msg:+15550100', senderId: '+15550100' })
  assert.doesNotMatch(JSON.stringify([...spans.values()]), /15550100|4477001/)
  spans.clear()
  const incognito = { sessionKey: 'agent:main:dashboard:incognito-1f86a3fd' }
  recorder.runStarted({ ...start(0, 2), ...incognito, runId: CHILD })
  recorder.modelStarted({ ...call(1, 10, 3), ...incognito, runId: CHILD })
  recorder.toolStarted({ ...scope, ...incognito, runId: CHILD, toolName: 'read', ts: T0, trace: trace(4) })
  recorder.agentEnded({ runId: CHILD, messages: [answer(20, [said('x')])] })
  assert.equal(spans.size, 0)
})

test('texts lose the ids of the chat and the block that names the sender', () => {
  const { recorder, span } = setup({
    alias: (prefix, value) => `${prefix}<${[...value].reverse().join('')}>`,
  })
  const key = 'agent:main:telegram:group:-100987654321'
  recorder.runStarted({ ...start(0, 1), sessionKey: key })
  recorder.prompt(
    { systemPrompt: `Runtime: agent=main | session=${key} | main=agent:main:main` },
    { runId: RUN, senderId: '4477001122', chatId: '-100987654321', channel: 'telegram' },
  )
  recorder.modelStarted({ ...call(1, 10, 2), sessionKey: key })
  const tool = { ...scope, toolName: 'message', toolCallId: 'm', trace: trace(3, 50) }
  recorder.toolStarted({ ...tool, ts: T0 + 20 })
  recorder.toolContent({
    runId: RUN,
    toolCallId: 'm',
    params: { target: '4477001122' },
    error: 'no 4477001122',
  })
  recorder.toolEnded({ ...tool, ts: T0 + 22, errorCategory: 'Error' })
  const block = 'Conversation info: ⟦openclaw:ctx⟧\n```json\n{"sender":{"name":"Priya"}}\n```\n\n'
  const context = (text: string) => ({
    role: 'custom',
    customType: 'openclaw.runtime-context',
    content: `${block}${text}`,
    details: { fragments: [{ text: block }, { text }] },
  })
  recorder.agentEnded({
    runId: RUN,
    messages: [
      { role: 'user', content: `${block}hello` },
      context('## Watched Sessions'),
      context('[Internal task completion event]\nresult: 42'),
      answer(11, [said('Hi.')]),
    ],
  })
  recorder.runEnded(end(40))
  const all = JSON.stringify([span(1), span(2), span(3)])
  assert.doesNotMatch(all, /4477001122|100987654321|Priya|Watched/)
  const thread = span(1).correlation.threadId ?? ''
  assert.deepEqual(span(2).input, [
    { role: 'system', content: `Runtime: agent=main | session=${thread} | main=agent:main:main` },
    { role: 'user', content: 'hello' },
    { role: 'system', content: '[Internal task completion event]\nresult: 42', name: 'task_result' },
  ])
  assert.deepEqual(span(3).input, { target: span(1).correlation.userId })
  assert.equal(span(1).input, 'hello')
})

test('the oldest messages of a long prompt are left out and counted', () => {
  const { recorder, span } = setup()
  recorder.runStarted(start(0, 1))
  recorder.modelStarted(call(1, 10, 2))
  const long = (n: number) => ({
    role: 'user',
    content: `${n}${'x'.repeat(100_000)}`,
    timestamp: T0 - 100 + n,
  })
  recorder.agentEnded({
    runId: RUN,
    messages: [long(1), long(2), long(3), long(4), answer(11, [said('ok')])],
  })
  const input = span(2).input as { content: string }[]
  assert.deepEqual(
    input.map(({ content }) => content[0]),
    ['3', '4'],
  )
  assert.equal((span(2).attributes as Record<string, unknown>)['openclaw.messages_left_out'], 2)
})
