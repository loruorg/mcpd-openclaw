import { createServer, type RequestListener, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gunzipSync } from 'node:zlib'

type Json = Record<string, unknown>

export interface Stub {
  url: string
  close: () => void
}

async function listen(listener: RequestListener): Promise<Stub> {
  const server: Server = createServer(listener)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}

async function bodyOf(request: AsyncIterable<Buffer>): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk)
  return Buffer.concat(chunks)
}

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

interface Message {
  role: string
  content?: string | { text?: string }[]
}

const proseOf = ({ content }: Message): string =>
  typeof content === 'string' ? content : (content ?? []).map((part) => part.text ?? '').join('\n')

interface Reply {
  text: string
  tools?: { id: string; name: string; args: Json }[]
  /** Milliseconds between two words. */
  pace?: number
  /** The status of a refusal. OpenClaw goes on with the next model after a 404, and not after a 400. */
  refused?: number
}

/** The last message of the user names the case, such as `case:parallel`. */
function reply(messages: Message[], model: string): Reply {
  const last = messages.findLastIndex(({ role }) => role === 'user')
  const asked = proseOf(messages[last] ?? { role: 'user' })
  const results = messages.slice(last + 1).filter(({ role }) => role === 'tool')
  const is = (name: string) => asked.includes(`case:${name}`)
  if (results.length > 0)
    return { text: `Done: ${results.map((result) => proseOf(result).trim()).join(' and ')}` }
  if (is('parallel')) {
    const read = (id: string, path: string) => ({ id, name: 'read', args: { path } })
    return { text: 'I will read both files.', tools: [read('call_a', 'a.txt'), read('call_b', 'b.txt')] }
  }
  if (is('tool-error'))
    return { text: '', tools: [{ id: 'call_x', name: 'read', args: { path: 'missing.txt' } }] }
  if (is('spawn')) {
    const args = { task: 'case:parallel read the two files', label: 'reader' }
    return { text: '', tools: [{ id: 'call_s', name: 'sessions_spawn', args }] }
  }
  if (is('slow')) return { text: 'one two three four five six seven eight nine ten', pace: 1_500 }
  if (is('refused')) return { text: '', refused: 400 }
  if (is('fallback') && model === 'stub-large') return { text: '', refused: 404 }
  return { text: 'Hello from the stub.' }
}

/** A model server that speaks the OpenAI chat completions API, with streaming. */
export function stubModel(): Promise<Stub> {
  let count = 0
  return listen(async (request, response) => {
    const body = await bodyOf(request)
    if (request.method === 'GET') return json(response, 200, { object: 'list', data: [] })
    const { messages, model } = JSON.parse(body.toString()) as { messages: Message[]; model: string }
    const { text, tools, pace = 2, refused } = reply(messages, model)
    if (refused) {
      const type = refused === 404 ? 'model_not_found' : 'invalid_request_error'
      return json(response, refused, { error: { message: 'the stub refused this request', type } })
    }
    count += 1
    const base = {
      id: `answer-${count}`,
      object: 'chat.completion.chunk',
      created: 0,
      model: `${model}-2027`,
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (chunk: Json) => response.write(`data: ${JSON.stringify({ ...base, ...chunk })}\n\n`)
    const delta = (value: Json, finish: string | null = null) =>
      send({ choices: [{ index: 0, delta: value, finish_reason: finish }] })
    delta({ role: 'assistant', content: '' })
    for (const word of text.split(/(?<= )/)) {
      if (response.destroyed) return
      if (word) delta({ content: word })
      await wait(pace)
    }
    for (const [index, { id, name, args }] of (tools ?? []).entries()) {
      const call = { index, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }
      delta({ tool_calls: [call] })
    }
    delta({}, tools ? 'tool_calls' : 'stop')
    send({
      choices: [],
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 40,
        total_tokens: 1040,
        prompt_tokens_details: { cached_tokens: 600 },
        completion_tokens_details: { reasoning_tokens: 8 },
      },
    })
    response.end('data: [DONE]\n\n')
  })
}

/** A Telegram Bot API. `push` gives the bot a message, and `sent` counts its answers. */
export async function stubTelegram(): Promise<Stub & { push: (message: Json) => void; sent: () => number }> {
  let id = 100
  let sent = 0
  const updates: { update_id: number; message: Json }[] = []
  const stub = await listen(async (request, response) => {
    const raw = (await bodyOf(request)).toString()
    const body = (raw.startsWith('{') ? JSON.parse(raw) : {}) as { offset?: number; chat_id?: unknown }
    const answer = (result: unknown) => json(response, 200, { ok: true, result })
    const method = (request.url ?? '').split('?')[0]?.split('/').at(-1) ?? ''
    if (method === 'getMe') return answer({ id: 777, is_bot: true, first_name: 'Stub', username: 'stub_bot' })
    if (method === 'getUpdates') {
      while (updates[0] && updates[0].update_id < (body.offset ?? 0)) updates.shift()
      if (updates.length === 0) await wait(300)
      return answer(updates)
    }
    if (method.startsWith('send') && method !== 'sendChatAction') {
      sent += 1
      return answer({ message_id: id++, date: 0, chat: { id: body.chat_id, type: 'private' }, text: '' })
    }
    return answer(true)
  })
  const push = (message: Json) => {
    const date = Math.floor(Date.now() / 1000)
    updates.push({ update_id: id, message: { message_id: id++, date, ...message } })
  }
  return { ...stub, push, sent: () => sent }
}

export interface RecordedSpan {
  trace_id: string
  span_id: string
  parent_span_id?: string
  name: string
  kind: string
  status: string
  start_time: string
  end_time?: string
  input?: unknown
  output?: unknown
  error?: { kind: string; message: string }
  usage?: { input_tokens: number; output_tokens: number }
  cost?: { total_cost: number }
  tags?: string[]
  attributes?: Json
  correlation: { session_id?: string; thread_id?: string; user_id?: string; service_name?: string }
}

/** Takes the place of mcpd and keeps the newest record of each span. */
export async function collector(
  refuse?: number,
): Promise<Stub & { spans: () => RecordedSpan[]; requests: () => number }> {
  const spans = new Map<string, RecordedSpan>()
  let requests = 0
  // With a real mcpd at hand, the runs of the test can also be looked at.
  const forward = process.env.MCPD_TEST_ENDPOINT
  const stub = await listen(async (request, response) => {
    const body = await bodyOf(request)
    requests += 1
    if (refuse) return json(response, refuse, { error: 'unauthorized' })
    const packed = request.headers['content-encoding'] === 'gzip'
    const batch = JSON.parse((packed ? gunzipSync(body) : body).toString()) as { spans?: RecordedSpan[] }
    for (const span of batch.spans ?? []) spans.set(span.span_id, span)
    if (forward) {
      const headers = {
        'content-type': 'application/json',
        ...(packed ? { 'content-encoding': 'gzip' } : {}),
      }
      await fetch(`${forward}/v1/ingest`, { method: 'POST', headers, body: new Uint8Array(body) })
    }
    json(response, 200, { accepted: batch.spans?.length ?? 0, rejected: 0, duplicate: 0 })
  })
  return { ...stub, spans: () => [...spans.values()], requests: () => requests }
}
