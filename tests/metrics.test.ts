import assert from "node:assert/strict"
import test from "node:test"
import {
  beginExecution,
  beginStep,
  cacheHitRate,
  completeStep,
  emptyMetrics,
  estimateTokens,
  finishExecution,
  formatCost,
  formatDuration,
  formatPercent,
  formatTokens,
  markFirstToken,
  mergeMetrics,
  metricsFromAssistantMessage,
  metricsFromAssistantMessages,
  sessionCacheHitRate,
  sessionDuration,
  sessionSpeed,
  stepSpeed,
  tokensPerSecond,
  turnDuration,
  type TokenUsage,
} from "../src/metrics.ts"

const tokens: TokenUsage = {
  input: 1_000,
  output: 400,
  reasoning: 100,
  cache: { read: 9_000, write: 0 },
}

test("cache hit rate uses fresh, read, and write input tokens", () => {
  assert.equal(cacheHitRate(tokens), 0.9)
  assert.equal(cacheHitRate({ ...tokens, cache: { read: 0, write: 0 } }), 0)
  assert.equal(cacheHitRate({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }), undefined)
})

test("speed includes output and reasoning tokens", () => {
  assert.equal(tokensPerSecond(tokens, 2_000), 250)
  assert.equal(tokensPerSecond(tokens, 0), undefined)
})

test("execution and step lifecycle produces exact metrics", () => {
  let current = beginExecution(emptyMetrics(), 1_000)
  current = beginStep(current, 1_100)
  current = markFirstToken(current, 1_500)
  current = completeStep(current, 3_500, tokens, 1_500, 0.0123)
  current = finishExecution(current, 5_000, "succeeded")

  assert.equal(current.running, false)
  assert.equal(current.outcome, "succeeded")
  assert.equal(current.lastStep?.streamMs, 2_000)
  assert.equal(stepSpeed(current.lastStep), 250)
  assert.equal(cacheHitRate(current.lastStep?.tokens), 0.9)
  assert.equal(turnDuration(current, 99_000), 4_000)
  assert.equal(sessionDuration(current, 99_000), 4_000)
  assert.equal(sessionSpeed(current.totals), 250)
  assert.equal(sessionCacheHitRate(current.totals), 0.9)
  assert.equal(current.totals.steps, 1)
  assert.equal(current.totals.cacheRead, 9_000)
  assert.equal(current.totals.cost, 0.0123)
})

test("a new execution preserves session totals", () => {
  let current = beginExecution(emptyMetrics(), 1_000)
  current = beginStep(current, 1_100)
  current = completeStep(current, 2_000, tokens)
  current = finishExecution(current, 2_100, "succeeded")
  current = beginExecution(current, 3_000)

  assert.equal(current.running, true)
  assert.equal(current.startedAt, 3_000)
  assert.equal(current.totalMs, 1_100)
  assert.equal(current.totals.steps, 1)
  assert.equal(current.totals.cacheRead, 9_000)
})

test("multiple executions accumulate duration, speed, and cache across the session", () => {
  let current = beginExecution(emptyMetrics(), 1_000)
  current = beginStep(current, 1_100)
  current = markFirstToken(current, 1_500)
  current = completeStep(current, 3_500, tokens, 1_500)
  current = finishExecution(current, 5_000, "succeeded")

  const second: TokenUsage = {
    input: 2_000,
    output: 100,
    reasoning: 50,
    cache: { read: 8_000, write: 0 },
  }
  current = beginExecution(current, 6_000)
  current = beginStep(current, 6_100)
  current = markFirstToken(current, 6_500)
  current = completeStep(current, 7_500, second, 6_500)
  current = finishExecution(current, 9_000, "succeeded")

  assert.equal(sessionDuration(current, 99_000), 7_000)
  assert.equal(current.totals.steps, 2)
  assert.equal(current.totals.streamMs, 3_000)
  assert.equal(sessionSpeed(current.totals), 650 / 3)
  assert.equal(sessionCacheHitRate(current.totals), 0.85)
  assert.equal(current.turnTotals.steps, 1)
  assert.equal(sessionSpeed(current.turnTotals), 150)
})

test("history and exact event metrics merge without losing or double counting data", () => {
  let exact = beginExecution(emptyMetrics(), 10_000)
  exact = beginStep(exact, 10_100)
  exact = markFirstToken(exact, 10_500)
  exact = completeStep(exact, 12_500, tokens, 10_500)
  exact = finishExecution(exact, 15_000, "succeeded")

  const restored = metricsFromAssistantMessages([
    {
      type: "assistant",
      time: { created: 20_000, firstToken: 20_500, streamed: 22_500, completed: 22_600 },
      tokens,
    },
  ])
  assert.ok(restored)
  const merged = mergeMetrics(exact, restored)
  assert.ok(merged)

  // Exact execution time wins because it includes tool time; token totals stay complete.
  assert.equal(sessionDuration(merged, 99_000), 7_600)
  assert.equal(merged.totals.steps, 2)
  assert.equal(merged.totals.output, 800)
  assert.equal(merged.totals.cacheRead, 18_000)
  assert.equal(merged.historyEstimated, true)
})

test("duration and percentage formatting are compact", () => {
  assert.equal(formatDuration(12_345), "12.3s")
  assert.equal(formatDuration(63_000), "1m 03s")
  assert.equal(formatDuration(3_630_000), "1h 00m")
  assert.equal(formatPercent(0.966), "97%")
  assert.equal(formatPercent(0.966, 1), "96.6%")
  assert.equal(formatPercent(undefined, 1), "—")
})

test("cost formatting keeps small amounts readable", () => {
  assert.equal(formatCost(0), "$0.00")
  assert.equal(formatCost(0.0012), "$0.0012")
  assert.equal(formatCost(1.234), "$1.23")
})

test("token counts use compact K, M, and B units", () => {
  assert.equal(formatTokens(999), "999")
  assert.equal(formatTokens(1_000), "1K")
  assert.equal(formatTokens(12_345), "12.3K")
  assert.equal(formatTokens(123_456), "123K")
  assert.equal(formatTokens(1_234_567), "1.2M")
  assert.equal(formatTokens(3_400_000_000), "3.4B")
})

test("streaming token estimate handles CJK and non-CJK text", () => {
  assert.equal(estimateTokens("abcd"), 1)
  assert.equal(estimateTokens("你好"), 2)
  assert.equal(estimateTokens("你好abcd"), 3)
})

test("completed assistant messages can restore the latest metrics", () => {
  const restored = metricsFromAssistantMessage({
    time: { created: 1_000, firstToken: 1_500, streamed: 3_500, completed: 3_600 },
    tokens,
  })

  assert.ok(restored)
  assert.equal(restored.running, false)
  assert.equal(stepSpeed(restored.lastStep), 250)
  assert.equal(turnDuration(restored, 99_000), 2_600)
})

test("interrupted assistant usage is counted without inventing duration", () => {
  const restored = metricsFromAssistantMessages([
    {
      type: "assistant",
      time: { created: 1_000, firstToken: 1_500 },
      tokens,
      cost: 0.01,
    },
  ])

  assert.ok(restored)
  assert.equal(restored.totals.steps, 1)
  assert.equal(restored.totals.untimedGenerated, 500)
  assert.equal(restored.totals.cost, 0.01)
  assert.equal(sessionSpeed(restored.totals), undefined)
})

test("compaction usage is counted without inflating streaming speed", () => {
  const restored = metricsFromAssistantMessages([
    {
      type: "assistant",
      time: { created: 1_000, firstToken: 1_500, streamed: 3_500, completed: 3_600 },
      tokens,
      cost: 0.01,
    },
    {
      type: "compaction",
      status: "completed",
      time: { created: 4_000 },
      tokens: { input: 500, output: 50, reasoning: 10, cache: { read: 2_000, write: 100 } },
      cost: 0.02,
    },
  ])

  assert.ok(restored)
  assert.equal(restored.totals.steps, 2)
  assert.equal(restored.totals.compactions, 1)
  assert.equal(restored.totals.untimedGenerated, 60)
  assert.equal(restored.totals.cost, 0.03)
  assert.equal(sessionSpeed(restored.totals), 250)
})

test("message history restores cumulative session metrics", () => {
  const restored = metricsFromAssistantMessages([
    {
      type: "assistant",
      time: { created: 1_000, firstToken: 1_500, streamed: 3_500, completed: 3_600 },
      tokens,
    },
    {
      type: "assistant",
      time: { created: 5_000, firstToken: 5_500, streamed: 6_500, completed: 6_600 },
      tokens: { input: 2_000, output: 100, reasoning: 50, cache: { read: 8_000, write: 0 } },
    },
  ])

  assert.ok(restored)
  assert.equal(sessionDuration(restored, 99_000), 4_200)
  assert.equal(restored.totals.steps, 2)
  assert.equal(sessionSpeed(restored.totals), 650 / 3)
  assert.equal(sessionCacheHitRate(restored.totals), 0.85)
})
