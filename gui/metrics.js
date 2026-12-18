"use strict";

// Metric reducers and formatters, ported unchanged from src/metrics.ts of
// opencode-agent-metrics 1.0.1. Pure functions only.

function emptyTotals() {
  return {
    steps: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    streamMs: 0,
    cost: 0,
    compactions: 0,
    untimedGenerated: 0,
  };
}

function emptyMetrics() {
  return {
    running: false,
    totalMs: 0,
    totals: emptyTotals(),
    turnTotals: emptyTotals(),
  };
}

function beginExecution(metrics, startedAt) {
  if (metrics.running) return metrics;
  return {
    ...metrics,
    running: true,
    startedAt,
    endedAt: undefined,
    outcome: undefined,
    stepStartedAt: undefined,
    firstTokenAt: undefined,
    ttftMs: undefined,
    turnTotals: emptyTotals(),
  };
}

function beginStep(metrics, startedAt) {
  const active = metrics.running ? metrics : beginExecution(metrics, startedAt);
  if (active.stepStartedAt !== undefined) return active;
  return {
    ...active,
    stepStartedAt: startedAt,
    firstTokenAt: undefined,
  };
}

function markFirstToken(metrics, firstTokenAt) {
  if (!metrics.running || metrics.stepStartedAt === undefined || metrics.firstTokenAt !== undefined) {
    return metrics;
  }
  return { ...metrics, firstTokenAt };
}

function completeStep(metrics, endedAt, tokens, firstTokenAt, cost = 0, streamMsOverride = undefined) {
  if (metrics.stepStartedAt === undefined) return metrics;
  const streamStart = firstTokenAt ?? metrics.firstTokenAt ?? metrics.stepStartedAt;
  const step = {
    startedAt: metrics.stepStartedAt,
    endedAt,
    tokens,
    cost,
    streamMs: typeof streamMsOverride === "number" && Number.isFinite(streamMsOverride)
      ? Math.max(0, streamMsOverride)
      : Math.max(0, endedAt - streamStart),
  };
  return {
    ...metrics,
    stepStartedAt: undefined,
    firstTokenAt: undefined,
    lastStep: step,
    totals: {
      steps: metrics.totals.steps + 1,
      input: metrics.totals.input + tokens.input,
      output: metrics.totals.output + tokens.output,
      reasoning: metrics.totals.reasoning + tokens.reasoning,
      cacheRead: metrics.totals.cacheRead + tokens.cache.read,
      cacheWrite: metrics.totals.cacheWrite + tokens.cache.write,
      streamMs: metrics.totals.streamMs + step.streamMs,
      cost: metrics.totals.cost + cost,
      compactions: metrics.totals.compactions,
      untimedGenerated: metrics.totals.untimedGenerated,
    },
    turnTotals: {
      steps: metrics.turnTotals.steps + 1,
      input: metrics.turnTotals.input + tokens.input,
      output: metrics.turnTotals.output + tokens.output,
      reasoning: metrics.turnTotals.reasoning + tokens.reasoning,
      cacheRead: metrics.turnTotals.cacheRead + tokens.cache.read,
      cacheWrite: metrics.turnTotals.cacheWrite + tokens.cache.write,
      streamMs: metrics.turnTotals.streamMs + step.streamMs,
      cost: metrics.turnTotals.cost + cost,
      compactions: metrics.turnTotals.compactions,
      untimedGenerated: metrics.turnTotals.untimedGenerated,
    },
  };
}

function finishExecution(metrics, endedAt, outcome) {
  if (!metrics.running) return metrics;
  return {
    ...metrics,
    running: false,
    totalMs: metrics.totalMs + (turnDuration(metrics, endedAt) ?? 0),
    endedAt,
    outcome,
    stepStartedAt: undefined,
    firstTokenAt: undefined,
  };
}

function mergeMetrics(current, restored) {
  if (!current) return restored;
  if (!restored) return current;

  const currentEnded = current.endedAt ?? 0;
  const restoredEnded = restored.endedAt ?? 0;
  const running = current.running || restored.running;
  const startedAt = current.running && restored.running
    ? Math.min(current.startedAt ?? Infinity, restored.startedAt ?? Infinity)
    : current.running
      ? current.startedAt
      : restored.running
        ? restored.startedAt
        : current.startedAt ?? restored.startedAt;

  return {
    ...current,
    running,
    totalMs: current.totalMs + restored.totalMs,
    historyEstimated: current.historyEstimated || restored.historyEstimated,
    startedAt: Number.isFinite(startedAt) ? startedAt : undefined,
    ttftMs: current.ttftMs ?? restored.ttftMs,
    endedAt: running ? undefined : currentEnded >= restoredEnded ? current.endedAt : restored.endedAt,
    outcome: running ? undefined : currentEnded >= restoredEnded ? current.outcome : restored.outcome,
    lastStep: (current.lastStep?.endedAt ?? 0) >= (restored.lastStep?.endedAt ?? 0)
      ? current.lastStep
      : restored.lastStep,
    totals: {
      steps: current.totals.steps + restored.totals.steps,
      input: current.totals.input + restored.totals.input,
      output: current.totals.output + restored.totals.output,
      reasoning: current.totals.reasoning + restored.totals.reasoning,
      cacheRead: current.totals.cacheRead + restored.totals.cacheRead,
      cacheWrite: current.totals.cacheWrite + restored.totals.cacheWrite,
      streamMs: current.totals.streamMs + restored.totals.streamMs,
      cost: current.totals.cost + restored.totals.cost,
      compactions: current.totals.compactions + restored.totals.compactions,
      untimedGenerated: current.totals.untimedGenerated + restored.totals.untimedGenerated,
    },
    turnTotals: {
      steps: current.turnTotals.steps + restored.turnTotals.steps,
      input: current.turnTotals.input + restored.turnTotals.input,
      output: current.turnTotals.output + restored.turnTotals.output,
      reasoning: current.turnTotals.reasoning + restored.turnTotals.reasoning,
      cacheRead: current.turnTotals.cacheRead + restored.turnTotals.cacheRead,
      cacheWrite: current.turnTotals.cacheWrite + restored.turnTotals.cacheWrite,
      streamMs: current.turnTotals.streamMs + restored.turnTotals.streamMs,
      cost: current.turnTotals.cost + restored.turnTotals.cost,
      compactions: current.turnTotals.compactions + restored.turnTotals.compactions,
      untimedGenerated: current.turnTotals.untimedGenerated + restored.turnTotals.untimedGenerated,
    },
  };
}

function mergeCompleteHistory(current, restored) {
  if (!current) return restored;
  if (!restored) return current;

  const currentEnded = current.endedAt ?? 0;
  const restoredEnded = restored.endedAt ?? 0;
  const useRestoredTotals = !current.running && restored.totals.steps >= current.totals.steps;
  const useRestoredTurn = !current.running && restored.turnTotals.steps > 0;
  return {
    ...current,
    running: current.running,
    totalMs: Math.max(current.totalMs, restored.totalMs),
    historyEstimated: true,
    startedAt: current.startedAt ?? restored.startedAt,
    ttftMs: current.running ? current.ttftMs : restored.ttftMs ?? current.ttftMs,
    endedAt: current.running ? undefined : currentEnded >= restoredEnded ? current.endedAt : restored.endedAt,
    outcome: current.running ? undefined : currentEnded >= restoredEnded ? current.outcome : restored.outcome,
    lastStep: (current.lastStep?.endedAt ?? 0) >= (restored.lastStep?.endedAt ?? 0)
      ? current.lastStep
      : restored.lastStep,
    totals: {
      steps: Math.max(current.totals.steps, restored.totals.steps),
      input: Math.max(current.totals.input, restored.totals.input),
      output: Math.max(current.totals.output, restored.totals.output),
      reasoning: Math.max(current.totals.reasoning, restored.totals.reasoning),
      cacheRead: Math.max(current.totals.cacheRead, restored.totals.cacheRead),
      cacheWrite: Math.max(current.totals.cacheWrite, restored.totals.cacheWrite),
      streamMs: useRestoredTotals
        ? restored.totals.streamMs
        : Math.max(current.totals.streamMs, restored.totals.streamMs),
      cost: Math.max(current.totals.cost, restored.totals.cost),
      compactions: Math.max(current.totals.compactions, restored.totals.compactions),
      untimedGenerated: Math.max(current.totals.untimedGenerated, restored.totals.untimedGenerated),
    },
    turnTotals: current.running
      ? current.turnTotals
      : (useRestoredTurn ? restored.turnTotals : current.turnTotals),
  };
}

function generatedTokens(tokens) {
  if (!tokens) return undefined;
  return tokens.output + tokens.reasoning;
}

function tokensPerSecond(tokens, streamMs) {
  const generated = generatedTokens(tokens);
  if (generated === undefined || streamMs === undefined || streamMs <= 0) return undefined;
  return generated / (streamMs / 1000);
}

function stepSpeed(step) {
  return tokensPerSecond(step?.tokens, step?.streamMs);
}

const MAX_DECODE_TOKENS_PER_SECOND = 3000;

function tokenCounts(tokens) {
  const cache = tokens && tokens.cache && typeof tokens.cache === "object" ? tokens.cache : {};
  return {
    input: tokens && typeof tokens.input === "number" ? tokens.input : 0,
    output: tokens && typeof tokens.output === "number" ? tokens.output : 0,
    reasoning: tokens && typeof tokens.reasoning === "number" ? tokens.reasoning : 0,
    cacheRead: typeof cache.read === "number" ? cache.read : 0,
    cacheWrite: typeof cache.write === "number" ? cache.write : 0,
  };
}

// OpenCode's tokens-per-second denominator for one step (`opencode-kit` model/turn.rs):
// time from first token to the end of the provider body, or from request dispatch when the
// decode window is missing/implausible or the reasoning was hidden.
function streamDurationMs(created, firstToken, streamed, tokens, visibleReasoningChars) {
  if (typeof created !== "number" || !Number.isFinite(created)) return undefined;
  if (typeof streamed !== "number" || !Number.isFinite(streamed)) return undefined;
  const request = Math.max(0, streamed - created);
  if (typeof firstToken !== "number" || !Number.isFinite(firstToken)) return request;
  const decode = Math.max(0, streamed - firstToken);
  const counts = tokenCounts(tokens);
  const generated = counts.output + counts.reasoning;
  const hiddenReasoning = counts.reasoning > 0
    && typeof visibleReasoningChars === "number"
    && visibleReasoningChars < counts.reasoning;
  if (hiddenReasoning) return request;
  if (generated > (decode / 1000) * MAX_DECODE_TOKENS_PER_SECOND) return request;
  return decode;
}

function cacheHitRate(tokens) {
  if (!tokens) return undefined;
  const totalInput = tokens.input + tokens.cache.read + tokens.cache.write;
  if (totalInput <= 0) return undefined;
  return tokens.cache.read / totalInput;
}

function sessionSpeed(totals) {
  if (totals.streamMs <= 0) return undefined;
  const timedGenerated = Math.max(0, totals.output + totals.reasoning - totals.untimedGenerated);
  return timedGenerated / (totals.streamMs / 1000);
}

function sessionCacheHitRate(totals) {
  const totalInput = totals.input + totals.cacheRead + totals.cacheWrite;
  if (totalInput <= 0) return undefined;
  return totals.cacheRead / totalInput;
}

function turnDuration(metrics, now) {
  if (metrics.startedAt === undefined) return undefined;
  return Math.max(0, (metrics.running ? now : metrics.endedAt ?? now) - metrics.startedAt);
}

function sessionDuration(metrics, now) {
  return metrics.totalMs + (metrics.running ? turnDuration(metrics, now) ?? 0 : 0);
}

function formatDuration(ms) {
  if (ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
}

function formatTtft(ms) {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(2)}s`;
}

function formatSpeed(tokensPerSecondValue) {
  if (tokensPerSecondValue === undefined || !Number.isFinite(tokensPerSecondValue)) return "—";
  return tokensPerSecondValue < 10
    ? tokensPerSecondValue.toFixed(1)
    : String(Math.round(tokensPerSecondValue));
}

function formatPercent(rate, digits = 0) {
  if (rate === undefined || !Number.isFinite(rate)) return "—";
  return `${(rate * 100).toFixed(digits)}%`;
}

function formatTokens(tokens) {
  const value = Math.round(tokens);
  const absolute = Math.abs(value);
  if (absolute >= 1_000_000_000) return `${trimCompact(value / 1_000_000_000)}B`;
  if (absolute >= 1_000_000) return `${trimCompact(value / 1_000_000)}M`;
  if (absolute >= 1_000) return `${trimCompact(value / 1_000)}K`;
  return String(value);
}

function formatCost(cost) {
  if (!Number.isFinite(cost)) return "—";
  if (cost === 0) return "$0.00";
  return `$${Math.abs(cost) < 0.01 ? cost.toFixed(4) : cost.toFixed(2)}`;
}

function trimCompact(value) {
  return Math.abs(value) >= 100
    ? String(Math.round(value))
    : value.toFixed(1).replace(/\.0$/, "");
}

function estimateTokens(text) {
  const cjk = text.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g)?.length ?? 0;
  const other = text.length - cjk;
  return cjk + other / 4;
}

function attributedStreamMs(message) {
  const time = message.time || {};
  const streamed = typeof time.streamed === "number" ? time.streamed : time.completed;
  const ms = streamDurationMs(time.created, time.firstToken, streamed, message.tokens, message.visibleReasoningChars);
  if (ms !== undefined) return ms;
  const start = time.firstToken ?? time.created;
  const end = time.streamed ?? time.completed ?? time.created ?? 0;
  return Math.max(0, end - (start ?? 0));
}

function lastTurnStartIndex(messages) {
  let legacy = true;
  for (const message of messages) {
    if (message && message.type === "idle") {
      legacy = false;
      break;
    }
  }
  let found = -1;
  if (legacy) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message && (message.type === "user" || message.type === "synthetic")) return i + 1;
    }
    return 0;
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message) continue;
    if (message.type === "idle") return (found >= 0 ? found : i) + 1;
    if (message.type === "user" || message.type === "synthetic") found = i;
  }
  return found >= 0 ? found + 1 : 0;
}

function metricsFromAssistantMessage(message) {
  return metricsFromAssistantMessages([{ type: "assistant", ...message }]);
}

function metricsFromAssistantMessages(messages) {
  const totals = emptyMetrics().totals;
  let totalMs = 0;
  let latest;
  let startedAt;
  let endedAt;
  let hasUsage = false;

  for (const message of messages) {
    if (!message || !message.time) continue;
    if (message.type === "compaction") {
      if (message.status !== "completed" || !message.tokens) continue;
      const counts = tokenCounts(message.tokens);
      totals.steps += 1;
      totals.input += counts.input;
      totals.output += counts.output;
      totals.reasoning += counts.reasoning;
      totals.cacheRead += counts.cacheRead;
      totals.cacheWrite += counts.cacheWrite;
      totals.cost += message.cost ?? 0;
      totals.compactions += 1;
      totals.untimedGenerated += counts.output + counts.reasoning;
      startedAt ??= message.time.created;
      endedAt = message.time.created;
      hasUsage = true;
      continue;
    }

    if (message.type !== "assistant" || !message.tokens) continue;
    const counts = tokenCounts(message.tokens);
    if (message.time.completed === undefined) {
      totals.steps += 1;
      totals.input += counts.input;
      totals.output += counts.output;
      totals.reasoning += counts.reasoning;
      totals.cacheRead += counts.cacheRead;
      totals.cacheWrite += counts.cacheWrite;
      totals.cost += message.cost ?? 0;
      totals.untimedGenerated += counts.output + counts.reasoning;
      startedAt ??= message.time.created;
      endedAt = message.time.streamed ?? message.time.created;
      hasUsage = true;
      continue;
    }

    const step = {
      startedAt: message.time.created,
      endedAt: message.time.completed,
      tokens: message.tokens,
      cost: message.cost ?? 0,
      streamMs: attributedStreamMs(message),
    };
    totalMs += Math.max(0, message.time.completed - message.time.created);
    totals.steps += 1;
    totals.input += counts.input;
    totals.output += counts.output;
    totals.reasoning += counts.reasoning;
    totals.cacheRead += counts.cacheRead;
    totals.cacheWrite += counts.cacheWrite;
    totals.streamMs += step.streamMs;
    totals.cost += step.cost;
    startedAt ??= message.time.created;
    endedAt = message.time.completed;
    latest = step;
    hasUsage = true;
  }

  if (!hasUsage || startedAt === undefined || endedAt === undefined) return undefined;

  // Latest turn: same boundary as OpenCode's SessionTurn tokensPerSecond, so "this turn"
  // and TTFT survive reloads from sanitized history.
  const turnTotals = emptyTotals();
  let ttftMs;
  let turnFirst = false;
  const turnStart = lastTurnStartIndex(messages);
  for (let i = turnStart; i < messages.length; i++) {
    const message = messages[i];
    if (!message || message.type !== "assistant" || !message.time) continue;
    if (!turnFirst) {
      turnFirst = true;
      if (typeof message.time.firstToken === "number" && typeof message.time.created === "number") {
        ttftMs = Math.max(0, message.time.firstToken - message.time.created);
      }
    }
    if (!message.tokens) continue;
    const counts = tokenCounts(message.tokens);
    turnTotals.steps += 1;
    turnTotals.input += counts.input;
    turnTotals.output += counts.output;
    turnTotals.reasoning += counts.reasoning;
    turnTotals.cacheRead += counts.cacheRead;
    turnTotals.cacheWrite += counts.cacheWrite;
    turnTotals.cost += message.cost ?? 0;
    if (message.time.completed === undefined) {
      turnTotals.untimedGenerated += counts.output + counts.reasoning;
    } else {
      turnTotals.streamMs += attributedStreamMs(message);
    }
  }

  return {
    running: false,
    totalMs,
    historyEstimated: true,
    startedAt,
    endedAt,
    ttftMs,
    lastStep: latest,
    totals,
    turnTotals,
  };
}

module.exports = {
  emptyTotals,
  emptyMetrics,
  beginExecution,
  beginStep,
  markFirstToken,
  completeStep,
  finishExecution,
  mergeMetrics,
  mergeCompleteHistory,
  generatedTokens,
  tokensPerSecond,
  stepSpeed,
  tokenCounts,
  streamDurationMs,
  cacheHitRate,
  sessionSpeed,
  sessionCacheHitRate,
  turnDuration,
  sessionDuration,
  formatDuration,
  formatTtft,
  formatSpeed,
  formatPercent,
  formatTokens,
  formatCost,
  estimateTokens,
  metricsFromAssistantMessage,
  metricsFromAssistantMessages,
};
