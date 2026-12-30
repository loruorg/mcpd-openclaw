/** mcpd counts the cached tokens in the input. Nothing at all when the provider reported no tokens. */
export function usageOf(tokens) {
    const { input = 0, output = 0, cacheRead = 0, cacheWrite = 0 } = tokens ?? {};
    const inputTokens = input + cacheRead + cacheWrite;
    if (inputTokens + output === 0)
        return undefined;
    const inputDetails = { text: input, cacheRead, cacheWrite };
    if (tokens?.cacheWrite5m)
        inputDetails.cacheWrite5m = tokens.cacheWrite5m;
    if (tokens?.cacheWrite1h)
        inputDetails.cacheWrite1h = tokens.cacheWrite1h;
    const reasoning = tokens?.reasoningTokens;
    return {
        inputTokens,
        outputTokens: output,
        totalTokens: inputTokens + output,
        inputDetails,
        ...(reasoning === undefined
            ? {}
            : { outputDetails: { text: Math.max(0, output - reasoning), reasoning } }),
    };
}
/**
 * The price that OpenClaw gives the call. It says 0 when it has no price for a model, and then mcpd uses
 * its own price book.
 */
export function costOf(usage) {
    const total = usage?.cost?.total;
    if (typeof total !== 'number' || !(total > 0))
        return undefined;
    return { currency: 'USD', totalCost: total, isEstimated: false };
}
