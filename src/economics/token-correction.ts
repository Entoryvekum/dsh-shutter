/** Pure conversion at a business boundary. Raw meter positions always remain in recipe units.
 * Apply once to a complete count, never repeatedly to its constituent pieces. */
export function correctedTokens(tokens: number, correction = 1): number {
  if (!Number.isSafeInteger(tokens) || tokens < 0) throw new Error('Invalid raw token count')
  if (!Number.isFinite(correction) || correction <= 0)
    throw new Error('Token correction must be finite and positive')
  const count = Math.round(tokens * correction)
  if (!Number.isSafeInteger(count)) throw new Error('Corrected token count exceeds safe range')
  return count
}

/** Pure symmetric conversion of signed deltas, including negative history calibration. */
export function correctedDelta(tokens: number, correction?: number): number {
  const absolute = correctedTokens(Math.abs(tokens), correction)
  return tokens < 0 && absolute !== 0 ? -absolute : absolute
}

/** Pure local billing split. Keep rounded hit and miss quantities additive even at half tokens. */
export function localBillQuantities(
  inputTokens: number,
  hitTokens: number,
  outputTokens: number,
  correction?: number,
) {
  const cacheRead = correctedTokens(hitTokens, correction)
  return {
    uncachedInput: 0,
    cacheRead,
    cacheWrite: correctedTokens(inputTokens, correction) - cacheRead,
    output: correctedTokens(outputTokens, correction),
  }
}
