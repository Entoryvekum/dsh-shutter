import { correctedDelta } from './token-correction.js'
/** Pure retention threshold shared by the actual expiry writer and read-only formatters.
 * L0 is due at age zero. This neither clamps signed age nor creates/revokes an expiry fact. */
export function checkpointForLevel(level: number): number {
  if (!Number.isInteger(level) || level < 0 || level > 4)
    throw new TypeError('Invalid retention level')
  return [0, 4000, 32000, 128000, 384000][level]!
}

/** Pure age comparison. Subtract raw clock positions before conversion to avoid clock jumps. */
export function retentionDue(level: number, age: number, correction?: number): boolean {
  return correctedDelta(age, correction) >= checkpointForLevel(level)
}
