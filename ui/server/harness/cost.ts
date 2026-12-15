/**
 * Cost computed by the engine, for a harness that reports tokens but not
 * cost: a price table per model (config `harnesses.<id>.prices`, USD per
 * million tokens) applied to the tokens a run reported.
 */
import type { ModelPrice } from "./types.ts";

/** Key of the price used for a model that has no entry of its own (also for the CLI's default model, whose name the engine does not know). */
export const DEFAULT_PRICE_KEY = "default";

export interface TokenCounts {
  /** Input tokens that were not read from the cache. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export const NO_TOKENS: TokenCounts = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

export function addTokens(a: TokenCounts, b: TokenCounts): TokenCounts {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
  };
}

/** The price of a model: its own entry, else the `default` entry, else none. */
export function priceFor(prices: Record<string, ModelPrice> | undefined, model: string | undefined): ModelPrice | undefined {
  if (!prices) return undefined;
  if (model && Object.hasOwn(prices, model)) return prices[model];
  return Object.hasOwn(prices, DEFAULT_PRICE_KEY) ? prices[DEFAULT_PRICE_KEY] : undefined;
}

/** USD for these tokens at this price; 0 without a price. */
export function costOf(t: TokenCounts, price: ModelPrice | undefined): number {
  if (!price) return 0;
  const usd =
    t.inputTokens * price.input +
    t.cacheReadTokens * (price.cachedInput ?? price.input) +
    t.outputTokens * price.output +
    t.cacheWriteTokens * (price.cacheWrite ?? 0);
  return usd / 1_000_000;
}
