import type { Correlation, Span, SpanKind, SpanStatus } from 'mcpd-sdk'
import { type Alias, mask } from './identity.ts'
import { type Answer, cut, proseOf, Transcript } from './transcript.ts'
import { costOf, type Tokens, usageOf } from './usage.ts'

/** What each event of OpenClaw says about the run it belongs to. */
export interface Scope {
  ts: number
  runId?: string
  sessionKey?: string
  sessionId?: string
  agentId?: string
  trace?: { traceId: string; spanId?: string; parentSpanId?: string }
}

export interface RunStart extends Scope {
  runId: string
  harnessId: string
  channel?: string
  trigger?: string
}

export interface RunEnd extends Scope {
  runId: string
  outcome: 'completed' | 'aborted' | 'timed_out' | 'error'
  errorCategory?: string
}

export interface ModelEvent extends Scope {
  runId: string
  callId: string
  provider: string
  model: string
  observationUnit?: 'request' | 'turn'
  contextTokenBudget?: number
}

export interface ModelEnd extends ModelEvent {
  timeToFirstByteMs?: number
  usage?: Tokens
  responseModel?: string
  errorCategory?: string
  failureKind?: string
}

export interface ToolEvent extends Scope {
  toolName: string
  toolCallId?: string
  toolSource?: string
  toolOwner?: string
}

export interface ToolEnd extends ToolEvent {
  errorCategory?: string
  errorCode?: string
  terminalReason?: string
  deniedReason?: string
  reason?: string
}

export interface ToolContent {
  runId?: string
  toolCallId?: string
  params: Record<string, unknown>
  result?: unknown
  error?: string
}

export interface PromptContext {
  runId?: string
  sessionKey?: string
  senderId?: string
  chatId?: string
  channelId?: string
  channel?: string
  messageProvider?: string
}

interface Failure {
  kind: string
  message?: string
}

interface ModelCall {
  span: Span
  ended: boolean
  /** The transcript has given the prompt and the answer. */
  read: boolean
}

interface ToolCall {
  span?: Span
  content?: Partial<Span>
  message?: string
  failure?: Failure
}

interface Run {
  span: Span
  parent: Origin | undefined
  models: Map<string, ModelCall>
  tools: Map<string, ToolCall>
  /** The ids of the chat and the sender, with their stand-ins. */
  ids: Map<string, string>
  system?: string
  toolNames?: string[]
  end?: RunEnd
  last?: Answer
  error?: string
  timer?: NodeJS.Timeout
}

/** A run that other runs can start from. */
interface Origin {
  spanId: string
  correlation: Correlation
}

export interface RecorderOptions {
  project: string
  content: boolean
  record: (span: Span) => void
  alias: Alias
  /** Takes secrets out of a text. */
  clean: (text: string) => string
}

/** Late events of a run, such as a retry on another model, still find it for this long. */
const KEEP_MS = 60_000
/** Runs whose sub-agents still find their parent. */
const MAX_ORIGINS = 2_000

/** A shorter id would also be found inside other words and numbers. */
const MIN_ID = 5

/** Sessions that OpenClaw keeps out of its own history. */
const INCOGNITO = /^\s*agent:[^:]+:[^:]+:incognito-/i
/** Sessions of OpenClaw's own work, such as the notes it keeps before it shortens a session. */
const INTERNAL = /^\s*agent:[^:]+:internal-session-effects:/i
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/**
 * Builds the spans of each run from OpenClaw's events. The diagnostic events give the order, the times
 * and the tokens. The hooks give the texts, and can arrive before or after the event they belong to.
 */
export class Recorder {
  readonly #options: RecorderOptions
  readonly #runs = new Map<string, Run>()
  /** By the span id that OpenClaw gave the run, which a sub-agent names as its parent. */
  readonly #origins = new Map<string, Origin>()
  /** The first run of each trace. OpenClaw's own work around a run names a parent that no event tells of. */
  readonly #first = new Map<string, Origin>()
  /** Open calls outside a run, such as the one that names a session. By call id or span id. */
  readonly #loose = new Map<string, Span>()

  constructor(options: RecorderOptions) {
    this.#options = options
  }

  runStarted(event: RunStart): void {
    if (hidden(event)) return
    const { runId, trace } = event
    if (!trace?.spanId) return
    const known = this.#runs.get(runId)
    if (known) {
      // The run goes on after a failure, on the same model or on the next one.
      clearTimeout(known.timer)
      delete known.end
      delete known.last
      delete known.error
      const { endTime: _end, durationNs: _duration, error: _error, ...open } = known.span
      known.span = { ...open, status: 'unset' }
      this.#remember(trace.spanId, known.span)
      this.#options.record(known.span)
      return
    }
    const { agentId, channel, trigger, harnessId } = event
    const internal = event.sessionKey !== undefined && INTERNAL.test(event.sessionKey)
    const parent =
      (trace.parentSpanId ? this.#origins.get(trace.parentSpanId) : undefined) ??
      (internal ? this.#first.get(trace.traceId) : undefined)
    const name = internal ? (trigger ?? 'internal') : (agentId ?? 'agent')
    const tags = [channel, trigger === 'user' ? undefined : trigger].filter((tag) => tag !== undefined)
    const span = this.#span('agent_run', parent ? name : 'openclaw', event, {
      spanId: trace.spanId,
      ...(parent ? { parentSpanId: parent.spanId } : {}),
      isRoot: parent === undefined,
      entityKind: 'agent',
      ...(agentId ? { entityId: agentId, entityName: agentId } : {}),
      ...(parent || tags.length === 0 ? {} : { tags }),
      attributes: {
        ...(channel ? { 'openclaw.channel': channel } : {}),
        ...(trigger ? { 'openclaw.trigger': trigger } : {}),
        'openclaw.runtime': harnessId,
      },
      correlation: this.#correlation(event, parent),
    })
    this.#runs.set(runId, { span, parent, models: new Map(), tools: new Map(), ids: new Map() })
    this.#remember(trace.spanId, span)
    if (!parent && !this.#first.has(trace.traceId)) keep(this.#first, trace.traceId, span)
    this.#options.record(span)
  }

  /** The run is about to call the model. */
  prompt(event: { systemPrompt?: string; tools?: readonly unknown[] }, context: PromptContext): void {
    const run = context.runId ? this.#runs.get(context.runId) : undefined
    if (!run) return
    if (event.systemPrompt !== undefined) run.system = event.systemPrompt
    const names = event.tools?.map((tool) => (tool as { name?: unknown } | null)?.name)
    run.toolNames = names?.filter((name) => typeof name === 'string') ?? []
    const { alias } = this.#options
    const { senderId } = context
    for (const id of [context.chatId, context.channelId])
      if (id && id.length >= MIN_ID) run.ids.set(id, alias('chat', id))
    if (!senderId || run.parent) return
    const userId = alias('user', `${context.channel ?? context.messageProvider ?? ''}:${senderId}`)
    if (senderId.length >= MIN_ID) run.ids.set(senderId, userId)
    run.span.correlation = { ...run.span.correlation, userId }
    this.#options.record(run.span)
  }

  modelStarted(event: ModelEvent): void {
    if (hidden(event)) return
    const run = this.#runs.get(event.runId)
    // OpenClaw also asks a model for its own ends, for example to name a session.
    const span = this.#child('model_generation', run ? 'model_call' : 'background_call', event, run, {
      model: event.model,
      provider: event.provider,
      attributes: {
        ...(event.observationUnit === 'turn' ? { 'openclaw.covers': 'turn' } : {}),
        ...(event.contextTokenBudget ? { 'openclaw.context_window': event.contextTokenBudget } : {}),
        ...(run?.toolNames?.length ? { 'openclaw.tools': run.toolNames } : {}),
      },
    })
    if (!span) return
    run?.models.set(event.callId, { span, ended: false, read: false })
    this.#options.record(span)
    if (!run) this.#loose.set(event.callId, span)
  }

  modelEnded(event: ModelEnd): void {
    const run = this.#runs.get(event.runId)
    const call = run?.models.get(event.callId)
    const span = call?.span ?? this.#loose.get(event.callId)
    this.#loose.delete(event.callId)
    if (!span) return
    const usage = usageOf(event.usage)
    const cost = usage ? costOf(event.usage) : undefined
    if (usage) span.usage = usage
    if (cost) span.cost = cost
    attributes(span, {
      ...(event.responseModel ? { 'gen_ai.response.model': event.responseModel } : {}),
      ...(event.timeToFirstByteMs === undefined
        ? {}
        : { 'mcpd.time_to_first_token_ms': event.timeToFirstByteMs }),
    })
    if (event.failureKind === 'aborted') this.#end(span, event.ts, 'cancelled')
    else if (event.errorCategory)
      this.#end(span, event.ts, 'error', {
        kind: event.failureKind ?? span.error?.kind ?? event.errorCategory,
        ...(span.error ? { message: span.error.message } : {}),
      })
    else this.#end(span, event.ts, 'ok')
    this.#options.record(span)
    if (call) call.ended = true
    if (call?.read) run?.models.delete(event.callId)
  }

  toolStarted(event: ToolEvent): void {
    if (hidden(event)) return
    const run = event.runId ? this.#runs.get(event.runId) : undefined
    const remote = event.toolSource === 'mcp'
    const span = this.#child(remote ? 'mcp_tool_call' : 'tool_call', event.toolName, event, run, {
      entityKind: 'tool',
      entityName: event.toolName,
      attributes: {
        ...(event.toolSource ? { 'openclaw.tool.source': event.toolSource } : {}),
        ...(remote && event.toolOwner ? { 'mcp.server.name': event.toolOwner } : {}),
      },
    })
    if (!span) return
    if (run && event.toolCallId) {
      const early = run.tools.get(event.toolCallId)
      const call: ToolCall = early?.span ? { span } : { ...early, span }
      Object.assign(span, call.content)
      run.tools.set(event.toolCallId, call)
    } else this.#loose.set(span.spanId, span)
    this.#options.record(span)
  }

  toolEnded(event: ToolEnd): void {
    const run = event.runId ? this.#runs.get(event.runId) : undefined
    const call = event.toolCallId ? run?.tools.get(event.toolCallId) : undefined
    const id = event.trace?.spanId ?? ''
    const span = call?.span ?? this.#loose.get(id)
    this.#loose.delete(id)
    if (!span) return
    const { terminalReason, deniedReason } = event
    if (terminalReason === 'cancelled' || terminalReason === 'timed_out') {
      attributes(span, { 'openclaw.ended_by': terminalReason })
      this.#end(span, event.ts, 'cancelled')
    } else if (deniedReason ?? event.errorCategory) {
      const failure: Failure = { kind: deniedReason ?? event.errorCode ?? event.errorCategory ?? 'Error' }
      const message = call?.message ?? event.reason
      if (message) failure.message = message
      if (call) call.failure = failure
      this.#end(span, event.ts, 'error', failure, run)
    } else this.#end(span, event.ts, 'ok')
    this.#options.record(span)
    if (call?.content && event.toolCallId) run?.tools.delete(event.toolCallId)
  }

  /** What a tool was given and what it answered. */
  toolContent(event: ToolContent): void {
    const run = event.runId ? this.#runs.get(event.runId) : undefined
    if (!run || !event.toolCallId) return
    const known = run.tools.get(event.toolCallId)
    const call = known ?? {}
    call.content = this.#options.content
      ? { input: this.#data(event.params, run), output: this.#output(event.result, run) }
      : {}
    if (event.error) call.message = event.error
    if (!known) run.tools.set(event.toolCallId, call)
    const { span, failure } = call
    if (!span) return
    Object.assign(span, call.content)
    if (failure && call.message) span.error = this.#error({ ...failure, message: call.message }, run)
    this.#options.record(span)
    if (span.endTime) run.tools.delete(event.toolCallId)
  }

  /** Give each model call its texts from the transcript of the session. */
  #read(run: Run, messages: readonly unknown[]): void {
    const { content } = this.#options
    const transcript = new Transcript(messages, (text) => this.#clean(text, run))
    const calls = [...run.models.values()]
    for (const answer of transcript.answers) {
      // Calls of one run do not overlap, and OpenClaw dates an answer after its call began.
      const call = calls.findLast(({ span }) => Date.parse(span.startTime) <= answer.at)
      if (!call) continue
      run.last = answer
      if (call.read) continue
      call.read = true
      const { span } = call
      attributes(span, {
        ...(answer.stopReason ? { 'gen_ai.response.finish_reasons': [answer.stopReason] } : {}),
        ...(answer.responseId ? { 'gen_ai.response.id': answer.responseId } : {}),
      })
      if (answer.failure) span.error = this.#error(answer.failure, run)
      if (content) {
        const prompt = transcript.prompt(answer, run.system, calls.length)
        span.input = prompt.messages
        const message = transcript.message(answer)
        if (message?.content || message?.tool_calls) span.output = message
        if (prompt.omitted > 0) attributes(span, { 'openclaw.messages_left_out': prompt.omitted })
        const question = run.span.input === undefined ? transcript.question(answer) : undefined
        if (question !== undefined) run.span.input = question
        if (message?.content) run.span.output = message.content
      }
      this.#options.record(span)
    }
    for (const [id, call] of run.models) if (call.read && call.ended) run.models.delete(id)
  }

  /** The agent is done. OpenClaw can still retry the run. */
  agentEnded(event: { runId?: string; error?: string; messages: readonly unknown[] }): void {
    const run = event.runId ? this.#runs.get(event.runId) : undefined
    if (!run) return
    this.#read(run, event.messages)
    if (event.error) run.error = event.error
    this.#finish(run)
  }

  runEnded(event: RunEnd): void {
    const run = this.#runs.get(event.runId)
    if (!run) return
    run.end = event
    this.#finish(run)
    clearTimeout(run.timer)
    run.timer = setTimeout(() => this.#forget(event.runId), KEEP_MS).unref()
  }

  /** Close what is still open, because no more events come. */
  close(): void {
    for (const id of [...this.#runs.keys()]) this.#forget(id)
  }

  #finish(run: Run): void {
    const { end, last, error, span } = run
    if (!end) return
    if (end.outcome === 'aborted' || end.outcome === 'timed_out' || last?.stopReason === 'aborted') {
      if (end.outcome === 'timed_out') attributes(span, { 'openclaw.ended_by': 'timed_out' })
      this.#end(span, end.ts, 'cancelled')
    } else if (last?.failure) this.#end(span, end.ts, 'error', last.failure, run)
    else if (error || end.outcome === 'error')
      this.#end(
        span,
        end.ts,
        'error',
        {
          kind: end.errorCategory ?? 'Error',
          ...(error ? { message: error } : {}),
        },
        run,
      )
    else this.#end(span, end.ts, 'ok')
    this.#options.record(span)
  }

  #forget(runId: string): void {
    const run = this.#runs.get(runId)
    if (!run) return
    clearTimeout(run.timer)
    this.#runs.delete(runId)
    const at = run.end?.ts ?? Date.now()
    const open = [...run.models.values(), ...run.tools.values()].map(({ span }) => span)
    for (const span of [...open, run.span]) {
      if (!span || span.endTime) continue
      this.#end(span, at, 'cancelled')
      this.#options.record(span)
    }
  }

  #remember(spanId: string, span: Span): void {
    keep(this.#origins, spanId, span)
  }

  #child(
    kind: SpanKind,
    name: string,
    event: Scope,
    run: Run | undefined,
    rest: Partial<Span>,
  ): Span | undefined {
    const { spanId, traceId, parentSpanId } = event.trace ?? {}
    if (!spanId || !traceId) return undefined
    const parent = run?.span ?? this.#origins.get(parentSpanId ?? '') ?? this.#first.get(traceId)
    return this.#span(kind, name, event, {
      spanId,
      ...(parent ? { parentSpanId: parent.spanId } : {}),
      isRoot: parent === undefined,
      correlation: parent?.correlation ?? this.#correlation(event, undefined),
      ...rest,
    })
  }

  #span(
    kind: SpanKind,
    name: string,
    event: Scope,
    rest: Partial<Span> & Pick<Span, 'spanId' | 'isRoot' | 'correlation'>,
  ): Span {
    const startTime = new Date(event.ts).toISOString()
    return {
      traceId: event.trace?.traceId ?? '',
      kind,
      name,
      status: 'unset',
      startTime,
      receivedAt: startTime,
      isEvent: false,
      ...rest,
    }
  }

  /** A sub-agent has its own session, and belongs to the chat and the user of the run that started it. */
  #correlation(event: Scope, parent: Origin | undefined): Correlation {
    const { runId, sessionId, sessionKey } = event
    const { alias, project } = this.#options
    const internal = sessionKey !== undefined && INTERNAL.test(sessionKey)
    const session = internal ? parent?.correlation.sessionId : sessionId
    const thread = parent?.correlation.threadId ?? (sessionKey ? alias('chat', sessionKey) : undefined)
    const user = parent?.correlation.userId
    return {
      project,
      ...(session ? { sessionId: UUID.test(session) ? session : alias('session', session) } : {}),
      ...(thread ? { threadId: thread } : {}),
      ...(user ? { userId: user } : {}),
      ...(runId ? { runId: UUID.test(runId) ? runId : alias('run', runId) } : {}),
    }
  }

  #end(span: Span, at: number, status: SpanStatus, failure?: Failure, run?: Run): void {
    const start = Date.parse(span.startTime)
    const end = Math.max(start, at)
    span.endTime = new Date(end).toISOString()
    span.durationNs = (end - start) * 1e6
    span.status = status
    if (failure) span.error = this.#error(failure, run)
    else delete span.error
  }

  /** The text of a failure can quote a file or a command, so it follows the content setting. */
  #error({ kind, message }: Failure, run: Run | undefined): { kind: string; message: string } {
    return { kind, message: this.#options.content && message ? cut(this.#clean(message, run)) : kind }
  }

  #clean(text: string, run: Run | undefined): string {
    const { clean, alias } = this.#options
    return mask(clean(text), alias, run?.ids ?? new Map())
  }

  #data(value: unknown, run: Run): unknown {
    if (typeof value === 'string') return cut(this.#clean(value, run))
    const json = this.#clean(JSON.stringify(value) ?? '', run)
    if (json.length > cut(json).length) return cut(json)
    try {
      return JSON.parse(json) as unknown
    } catch {
      return json
    }
  }

  #output(result: unknown, run: Run): unknown {
    const prose = proseOf((result as { content?: unknown } | null | undefined)?.content)
    return this.#data(prose || (result ?? null), run)
  }
}

function keep(origins: Map<string, Origin>, id: string, { spanId, correlation }: Span): void {
  origins.set(id, { spanId, correlation })
  if (origins.size <= MAX_ORIGINS) return
  const oldest = origins.keys().next().value
  if (oldest !== undefined) origins.delete(oldest)
}

function hidden(event: Scope): boolean {
  return event.sessionKey !== undefined && INCOGNITO.test(event.sessionKey)
}

function attributes(span: Span, more: Record<string, unknown>): void {
  span.attributes = { ...(span.attributes as object | undefined), ...more }
}
