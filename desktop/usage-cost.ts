import type { Provider } from "./chat-provider.js";

export interface TokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  calls: number;
  costUsd: number;
  estimated: boolean;
}

export function emptyUsage(): TokenUsage {
  return { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, calls: 0, costUsd: 0, estimated: false };
}

interface ModelRates {
  inputPerMillion: number;
  cachedInputPerMillion: number;
  outputPerMillion: number;
  estimated?: boolean;
}

// Reference API pricing in USD per 1M tokens. Unknown/future models fall back to a reasonable tier estimate.
function modelRates(provider: Provider, model: string): ModelRates {
  const id = model.toLowerCase();
  if (provider === "claude") {
    if (id.includes("haiku")) return { inputPerMillion: 1.0, cachedInputPerMillion: 0.1, outputPerMillion: 5.0 };
    if (id.includes("opus")) return { inputPerMillion: 15.0, cachedInputPerMillion: 1.5, outputPerMillion: 75.0 };
    if (id.includes("sonnet")) return { inputPerMillion: 3.0, cachedInputPerMillion: 0.3, outputPerMillion: 15.0 };
    return { inputPerMillion: 3.0, cachedInputPerMillion: 0.3, outputPerMillion: 15.0, estimated: true };
  }
  if (id.includes("nano")) return { inputPerMillion: 0.1, cachedInputPerMillion: 0.025, outputPerMillion: 0.4 };
  if (id.includes("mini")) {
    if (id.startsWith("o4-mini")) return { inputPerMillion: 1.1, cachedInputPerMillion: 0.275, outputPerMillion: 4.4 };
    if (id.startsWith("gpt-5")) return { inputPerMillion: 0.25, cachedInputPerMillion: 0.025, outputPerMillion: 2.0 };
    return { inputPerMillion: 0.4, cachedInputPerMillion: 0.1, outputPerMillion: 1.6 };
  }
  if (id.startsWith("gpt-5")) return { inputPerMillion: 1.25, cachedInputPerMillion: 0.125, outputPerMillion: 10.0 };
  if (id.startsWith("gpt-4.1")) return { inputPerMillion: 2.0, cachedInputPerMillion: 0.5, outputPerMillion: 8.0 };
  if (id.startsWith("o3")) return { inputPerMillion: 2.0, cachedInputPerMillion: 0.5, outputPerMillion: 8.0 };
  // Future OpenAI models (e.g. gpt-6*) use flagship estimate until explicit rates are known.
  return { inputPerMillion: 2.0, cachedInputPerMillion: 0.25, outputPerMillion: 10.0, estimated: true };
}

export function calculateCost(
  provider: Provider,
  model: string,
  uncachedInputTokens: number,
  cachedInputTokens: number,
  outputTokens: number,
): { costUsd: number; estimated: boolean } {
  const rates = modelRates(provider, model);
  const costUsd =
    (Math.max(0, uncachedInputTokens) * rates.inputPerMillion +
      Math.max(0, cachedInputTokens) * rates.cachedInputPerMillion +
      Math.max(0, outputTokens) * rates.outputPerMillion) / 1_000_000;
  return { costUsd, estimated: Boolean(rates.estimated) };
}

export function mergeUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    calls: a.calls + b.calls,
    costUsd: a.costUsd + b.costUsd,
    estimated: a.estimated || b.estimated,
  };
}

export function formatUsd(costUsd: number): string {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return "$0.00";
  if (costUsd < 0.0001) return "<$0.0001";
  if (costUsd < 0.01) return "$" + costUsd.toFixed(4);
  if (costUsd < 1) return "$" + costUsd.toFixed(3);
  return "$" + costUsd.toFixed(2);
}
