/** A connection must last this long before the next failure counts as a first failure again. */
export const STABLE_MS = 30_000;
const MAX_DELAY_MS = 60_000;

/** Delay before reconnect attempt number `attempt` (0-based): 1s doubling to a minute, ±20%. */
export const reconnectDelay = (attempt: number, random: number = Math.random()): number =>
  Math.min(MAX_DELAY_MS, 1000 * 2 ** Math.min(attempt, 10)) * (0.8 + 0.4 * random);
