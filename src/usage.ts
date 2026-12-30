import type { Cost, InputTokenDetails, TokenUsage } from 'mcpd-sdk'

/** Tokens as OpenClaw counts them: `input` leaves the cached tokens out, `output` holds the reasoning. */
export interface Tokens {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  cacheWrite5m?: number
  cacheWrite1h?: number
  reasoningTokens?: number
}

/** mcpd counts the cached tokens in the input. Nothing at all when the provider reported no tokens. */
export function usageOf(tokens: Tokens | undefined): TokenUsage | undefined {
  const { input = 0, output = 0, cacheRead = 0, cacheWrite = 0 } = tokens ?? {}
  const inputTokens = input + cacheRead + cacheWrite
  if (inputTokens + output === 0) return undefined
  const inputDetails: InputTokenDetails = { text: input, cacheRead, cacheWrite }
  if (tokens?.cacheWrite5m) inputDetails.cacheWrite5m = tokens.cacheWrite5m
  if (tokens?.cacheWrite1h) inputDetails.cacheWrite1h = tokens.cacheWrite1h
  const reasoning = tokens?.reasoningTokens
  return {
    inputTokens,
    outputTokens: output,
    totalTokens: inputTokens + output,
    inputDetails,
    ...(reasoning === undefined
      ? {}
      : { outputDetails: { text: Math.max(0, output - reasoning), reasoning } }),
  }
}

/**
 * The price that OpenClaw gives the call. It says 0 when it has no price for a model, and then mcpd uses
 * its own price book.
 */
export function costOf(usage: unknown): Cost | undefined {
  const total = (usage as { cost?: { total?: unknown } } | undefined)?.cost?.total
  if (typeof total !== 'number' || !(total > 0)) return undefined
  return { currency: 'USD', totalCost: total, isEstimated: false }
}
