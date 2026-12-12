import { createSignal, onCleanup } from "solid-js"
import {
  ComposerPill,
  Plugin,
  Style,
  createKeyed,
  type MountedSession,
  type ServerRef,
} from "@opencode/plugin/gui"
import {
  beginExecution,
  beginStep,
  cacheHitRate,
  completeStep,
  emptyMetrics,
  estimateTokens,
  finishExecution,
  formatDuration,
  formatPercent,
  formatSpeed,
  formatTokens,
  markFirstToken,
  mergeCompleteHistory,
  mergeMetrics,
  metricsFromAssistantMessages,
  sessionCacheHitRate,
  sessionSpeed,
  turnDuration,
  type LiveStep,
  type TokenUsage,
  type TurnMetrics,
} from "./metrics"
import { getMessages } from "./i18n"

const TICK_MS = 200
const MIN_LIVE_ESTIMATE_TOKENS = 200
const MIN_LIVE_ESTIMATE_MS = 500

const pillStyles = `
[data-slot="session-plugin-pill"] {
  animation: agent-metrics-pill-in 180ms ease-out;
  transition: color 150ms ease-out, background-color 150ms ease-out, border-color 150ms ease-out, transform 150ms ease-out;
}
[data-slot="session-plugin-pill"]:hover {
  transform: translateY(-1px);
}
[data-slot="session-plugin-pill"]:active {
  transform: translateY(0) scale(0.98);
}
@keyframes agent-metrics-pill-in {
  from { opacity: 0; transform: translateY(4px) scale(0.98); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
@media (prefers-reduced-motion: reduce) {
  [data-slot="session-plugin-pill"] {
    animation: none;
    transition: none;
  }
  [data-slot="session-plugin-pill"]:hover,
  [data-slot="session-plugin-pill"]:active {
    transform: none;
  }
}
`

type SessionMetricsEntry = { id: string; key: string; metrics: TurnMetrics }
type AggregateMetrics =
  | { historyLoading: true; historyProgress: number; metrics?: undefined }
  | {
      historyLoading: boolean
      historyProgress: number
      metrics: TurnMetrics
      duration: number
      currentDuration: number
      mainAgentDuration: number
      subagentDuration: number
      subagentCount: number
      entries: SessionMetricsEntry[]
    }

function sameServers(previous: ServerRef[] | undefined, next: ServerRef[]): boolean {
  return !!previous && previous.length === next.length && previous.every((server, index) => server === next[index])
}

function contentText(message: { content: readonly unknown[] }): string {
  return message.content
    .map((part) => {
      if (!part || typeof part !== "object") return ""
      const value = part as { type?: string; text?: string }
      return (value.type === "text" || value.type === "reasoning") && typeof value.text === "string"
        ? value.text
        : ""
    })
    .join("")
}

function cacheTone(rate: number | undefined): "success" | "warning" | "danger" | undefined {
  if (rate === undefined) return undefined
  if (rate >= 0.9) return "success"
  if (rate >= 0.5) return "warning"
  return "danger"
}

export default Plugin.define({
  icons: {
    clock: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6"/><path d="M8 4.5V8l2.5 1.5"/></svg>`,
  },
  setup(ctx) {
    ctx.add(Style, pillStyles)
    const metrics = new Map<string, TurnMetrics>()
    const liveSteps = new Map<string, LiveStep>()
    const historyProgress = new Map<string, number>()
    const historyStartedAt = new Map<string, number>()
    const fullHistoryLoaded = new Set<string>()
    const fullHistoryLoading = new Set<string>()
    const [revision, setRevision] = createSignal(0)
    const [now, setNow] = createSignal(Date.now())

    const timer = setInterval(() => setNow(Date.now()), TICK_MS)
    onCleanup(() => clearInterval(timer))

    const changed = () => setRevision((value) => value + 1)
    const update = (key: string, updater: (current: TurnMetrics) => TurnMetrics) => {
      metrics.set(key, updater(metrics.get(key) ?? emptyMetrics()))
      changed()
    }

    const loadFullHistory = (server: ServerRef, sessionID: string) => {
      const sessionKey = `${server.id}\n${sessionID}`
      if (fullHistoryLoaded.has(sessionKey) || fullHistoryLoading.has(sessionKey)) return
      fullHistoryLoading.add(sessionKey)
      historyStartedAt.set(sessionKey, Date.now())
      historyProgress.set(sessionKey, 0)
      changed()
      void (async () => {
        const exported = await server.client.experimental.session.export(
          { sessionID, sanitize: false },
          {
            onActivity: () => {
              const current = historyProgress.get(sessionKey) ?? 0
              const next = Math.min(95, current + 5)
              if (next !== current) {
                historyProgress.set(sessionKey, next)
                changed()
              }
            },
          },
        )
        const messages = exported.messages
        const current = metrics.get(sessionKey)
        const historicalMessages = current?.running && current.startedAt !== undefined
          ? messages.filter((message) =>
              !("completed" in message.time)
              || message.time.completed === undefined
              || message.time.completed < current.startedAt!,
            )
          : messages
        const restored = metricsFromAssistantMessages(historicalMessages)
        const merged = mergeCompleteHistory(current, restored)
        if (merged) metrics.set(sessionKey, merged)
        historyProgress.set(sessionKey, 100)
        fullHistoryLoaded.add(sessionKey)
        changed()
      })()
        .catch((error) => console.error("[agent-metrics] failed to load session history", sessionID, error))
        .finally(() => {
          fullHistoryLoading.delete(sessionKey)
          changed()
        })
    }

    createKeyed(
      () => ctx.servers.list().map((id) => ctx.servers.get(id)).filter((server): server is ServerRef => !!server),
      (servers) => {
        for (const server of servers) {
          const data = server.data
          const key = (sessionID: string) => `${server.id}\n${sessionID}`
          const ensureHistory = (sessionID: string, before: number): TurnMetrics => {
            const sessionKey = key(sessionID)
            const current = metrics.get(sessionKey)
            if (current?.running) return current
            const cutoff = current?.endedAt ?? current?.lastStep?.endedAt ?? Number.NEGATIVE_INFINITY
            const restored = metricsFromAssistantMessages(
              data.session.message.list(sessionID).filter((message) =>
                message.type === "assistant"
                && message.time.completed !== undefined
                && message.time.completed > cutoff
                && message.time.completed < before,
              ),
            )
            const merged = mergeMetrics(current, restored)
            if (merged) metrics.set(sessionKey, merged)
            return merged ?? emptyMetrics()
          }


          onCleanup(data.on("session.execution.started", (event) => {
            const sessionKey = key(event.data.sessionID)
            liveSteps.delete(sessionKey)
            metrics.set(sessionKey, beginExecution(ensureHistory(event.data.sessionID, event.created), event.created))
            changed()
          }))

          onCleanup(data.on("session.step.started", (event) => {
            const sessionKey = key(event.data.sessionID)
            ensureHistory(event.data.sessionID, event.data.started)
            liveSteps.set(sessionKey, {
              assistantMessageID: event.data.assistantMessageID,
              startedAt: event.data.started,
            })
            update(sessionKey, (current) => beginStep(current, event.data.started))
          }))

          onCleanup(data.on("session.step.first-token", (event) => {
            const sessionKey = key(event.data.sessionID)
            const message = data.session.message.get(event.data.sessionID, event.data.assistantMessageID)
            const current = ensureHistory(
              event.data.sessionID,
              message?.type === "assistant" ? message.time.created : event.created,
            )
            if ((!current.running || current.stepStartedAt === undefined) && message?.type === "assistant") {
              liveSteps.set(sessionKey, {
                assistantMessageID: event.data.assistantMessageID,
                startedAt: message.time.created,
              })
              update(sessionKey, (value) => beginStep(value, message.time.created))
            }
            const live = liveSteps.get(sessionKey)
            if (live) live.firstTokenAt = event.created
            update(sessionKey, (value) => markFirstToken(value, event.created))
          }))

          onCleanup(data.on("session.step.ended", (event) => {
            const sessionKey = key(event.data.sessionID)
            const message = data.session.message.get(event.data.sessionID, event.data.assistantMessageID)
            const current = ensureHistory(
              event.data.sessionID,
              message?.type === "assistant" ? message.time.created : event.created,
            )
            if (current.stepStartedAt === undefined && message?.type === "assistant") {
              liveSteps.set(sessionKey, {
                assistantMessageID: event.data.assistantMessageID,
                startedAt: message.time.created,
                firstTokenAt: message.time.firstToken,
              })
              update(sessionKey, (value) => beginStep(value, message.time.created))
            }
            const live = liveSteps.get(sessionKey)
            update(sessionKey, (value) => completeStep(
              value,
              event.created,
              event.data.tokens as TokenUsage,
              live?.firstTokenAt ?? (message?.type === "assistant" ? message.time.firstToken : undefined),
              event.data.cost,
            ))
            liveSteps.delete(sessionKey)
          }))

          onCleanup(data.on("session.step.failed", (event) => {
            const sessionKey = key(event.data.sessionID)
            liveSteps.delete(sessionKey)
            update(sessionKey, (current) => ({
              ...current,
              stepStartedAt: undefined,
              firstTokenAt: undefined,
            }))
          }))

          const finish = (event: { created: number; data: { sessionID: string } }, outcome: "succeeded" | "failed" | "interrupted") => {
            const sessionKey = key(event.data.sessionID)
            liveSteps.delete(sessionKey)
            update(sessionKey, (current) => finishExecution(current, event.created, outcome))
          }

          onCleanup(data.on("session.execution.succeeded", (event) => finish(event, "succeeded")))
          onCleanup(data.on("session.execution.failed", (event) => finish(event, "failed")))
          onCleanup(data.on("session.execution.interrupted", (event) => finish(event, "interrupted")))
          onCleanup(data.on("session.idle", (event) => {
            const sessionKey = key(event.data.sessionID)
            const current = metrics.get(sessionKey)
            if (current?.running) finish(event, "succeeded")
          }))
          onCleanup(data.on("session.compaction.ended", (event) => {
            fullHistoryLoaded.delete(key(event.data.sessionID))
            changed()
          }))
          onCleanup(data.on("session.compaction.failed", (event) => {
            fullHistoryLoaded.delete(key(event.data.sessionID))
            changed()
          }))
        }
      },
      { equals: sameServers },
    )

    const aggregateMetrics = (session: MountedSession): AggregateMetrics | undefined => {
      const data = session.server.data
      const store = data.session.message
      const family = data.session.family(session.id)
      const sessionIDs = family.length > 0 ? family : [session.id]

      let combined: TurnMetrics | undefined
      let mainAgentDuration = 0
      let subagentDuration = 0
      const entries: { id: string; key: string; metrics: TurnMetrics }[] = []

      for (const id of sessionIDs) {
        loadFullHistory(session.server, id)
        const sessionKey = `${session.server.id}\n${id}`
        const current = metrics.get(sessionKey)
        let perSession = current
        if (!current?.running) {
          const cutoff = current?.endedAt ?? current?.lastStep?.endedAt ?? Number.NEGATIVE_INFINITY
          const restored = metricsFromAssistantMessages(
            store.list(id).filter((message) =>
              message.type === "assistant"
              && message.time.completed !== undefined
              && message.time.completed > cutoff,
            ),
          )
          perSession = mergeMetrics(current, restored)
          if (perSession) metrics.set(sessionKey, perSession)
        }
        if (!perSession) continue

        entries.push({ id, key: sessionKey, metrics: perSession })
        combined = mergeMetrics(combined, perSession)
        if (id === session.id) mainAgentDuration += perSession.totalMs
        else subagentDuration += perSession.totalMs
      }

      const currentDuration = combined?.running ? turnDuration(combined, now()) ?? 0 : 0
      const duration = mainAgentDuration + subagentDuration + currentDuration
      const subagentCount = entries.filter((entry) => entry.id !== session.id).length
      const loadingKeys = sessionIDs
        .map((id) => `${session.server.id}\n${id}`)
        .filter((sessionKey) => fullHistoryLoading.has(sessionKey))
      const historyLoading = loadingKeys.length > 0
      const currentNow = now()
      const progress = historyLoading
        ? Math.min(...loadingKeys.map((sessionKey) => {
            const startedAt = historyStartedAt.get(sessionKey)
            const timed = startedAt === undefined
              ? 0
              : Math.round(95 * (1 - Math.exp(-(currentNow - startedAt) / 600)))
            return Math.max(timed, historyProgress.get(sessionKey) ?? 0)
          }))
        : 100
      if (!combined) return historyLoading ? { historyLoading: true as const, historyProgress: progress, metrics: undefined } : undefined
      return { metrics: combined, duration, currentDuration, mainAgentDuration, subagentDuration, subagentCount, historyLoading, historyProgress: progress, entries }
    }

    const speedFor = (
      session: MountedSession,
      aggregate: Extract<AggregateMetrics, { metrics: TurnMetrics }>,
      currentNow: number,
    ) => {
      const completedGenerated = Math.max(
        0,
        aggregate.metrics.totals.output
          + aggregate.metrics.totals.reasoning
          - aggregate.metrics.totals.untimedGenerated,
      )
      const completedStreamMs = aggregate.metrics.totals.streamMs
      const turnCompletedGenerated = Math.max(
        0,
        aggregate.metrics.turnTotals.output
          + aggregate.metrics.turnTotals.reasoning
          - aggregate.metrics.turnTotals.untimedGenerated,
      )
      const turnCompletedStreamMs = aggregate.metrics.turnTotals.streamMs
      let liveGenerated = 0
      let liveStreamMs = 0
      let hasLiveEstimate = false
      const store = session.server.data.session.message

      for (const entry of aggregate.entries) {
        if (!entry.metrics.running || entry.metrics.stepStartedAt === undefined) continue
        const live = liveSteps.get(entry.key)
        if (!live) continue
        const message = store.get(entry.id, live.assistantMessageID)
        if (!message || message.type !== "assistant") continue
        const firstTokenAt = live.firstTokenAt ?? message.time.firstToken ?? entry.metrics.firstTokenAt
        if (firstTokenAt === undefined || currentNow <= firstTokenAt) continue
        const estimatedTokens = estimateTokens(contentText(message))
        const estimatedStreamMs = currentNow - firstTokenAt
        if (estimatedTokens < MIN_LIVE_ESTIMATE_TOKENS || estimatedStreamMs < MIN_LIVE_ESTIMATE_MS) continue
        liveGenerated += estimatedTokens
        liveStreamMs += estimatedStreamMs
        hasLiveEstimate = true
      }

      const measure = (baseGenerated: number, baseStreamMs: number) => {
        const generated = baseGenerated + liveGenerated
        const streamMs = baseStreamMs + liveStreamMs
        return {
          value: streamMs > 0 ? generated / (streamMs / 1000) : undefined,
          estimated: hasLiveEstimate,
          streamMs,
          generated,
        }
      }
      return {
        session: measure(completedGenerated, completedStreamMs),
        turn: measure(turnCompletedGenerated, turnCompletedStreamMs),
      }
    }

    const metricsView = (session: MountedSession) => {
      revision()
      const t = getMessages(ctx.locale.locale())
      const aggregate = aggregateMetrics(session)
      if (!aggregate) return undefined
      const current = aggregate.metrics
      if (!current || !("entries" in aggregate) || aggregate.historyLoading) {
        return { loading: true as const, progress: aggregate.historyProgress }
      }

      const duration = aggregate.duration
      const currentDuration = aggregate.currentDuration
      const speed = speedFor(session, aggregate, now())
      const cacheRate = sessionCacheHitRate(current.totals)
      const totalInput = current.totals.input + current.totals.cacheRead + current.totals.cacheWrite

      const generatedTotal = current.totals.output + current.totals.reasoning
      const totalTokens = totalInput + generatedTotal
      const averageInput = current.totals.steps > 0 ? totalInput / current.totals.steps : undefined
      const cacheMissRate = cacheRate === undefined ? undefined : 1 - cacheRate
      const cacheReadWriteRate = current.totals.cacheRead + current.totals.cacheWrite > 0
        ? current.totals.cacheRead / (current.totals.cacheRead + current.totals.cacheWrite)
        : undefined

      const timeRows = [
        {
          id: "duration",
          label: t.duration,
          icon: ctx.icons.clock,
          detail: formatDuration(duration),
        },
        {
          id: "current-turn",
          label: t.currentTurn,
          icon: ctx.icons.clock,
          detail: formatDuration(currentDuration),
        },
        {
          id: "main-agent-time",
          label: t.mainAgentTime,
          icon: "brain" as const,
          detail: formatDuration(aggregate.mainAgentDuration),
        },
        {
          id: "subagent-time",
          label: t.subagentTime,
          icon: "brain" as const,
          detail: formatDuration(aggregate.subagentDuration),
        },
        {
          id: "subagent-count",
          label: t.subagentCount,
          icon: "brain" as const,
          detail: t.subagentCountValue(aggregate.subagentCount),
        },
        {
          id: "compactions",
          label: t.compactions,
          icon: "server" as const,
          detail: t.count(current.totals.compactions),
        },
      ]

      const speedRows = [
        {
          id: "speed",
          label: t.speed,
          icon: "brain" as const,
          detail: speed.session.value === undefined ? "—" : `${formatSpeed(speed.session.value)} tok/s`,
        },
        {
          id: "turn-speed",
          label: t.turnSpeed,
          icon: "brain" as const,
          detail: speed.turn.value === undefined ? "—" : `${formatSpeed(speed.turn.value)} tok/s`,
        },
        {
          id: "generated-tokens",
          label: t.generatedTokens,
          icon: "brain" as const,
          detail: formatTokens(generatedTotal),
        },
        {
          id: "total-tokens",
          label: t.totalTokens,
          detail: formatTokens(totalTokens),
        },
        {
          id: "output-tokens",
          label: t.outputTokens,
          detail: formatTokens(current.totals.output),
        },
        {
          id: "reasoning-tokens",
          label: t.reasoningTokens,
          detail: formatTokens(current.totals.reasoning),
        },
        {
          id: "speed-calls",
          label: t.modelCalls,
          detail: t.count(current.totals.steps),
        },
      ]

      const cacheRows = [
        {
          id: "cache",
          label: t.cacheHitRate,
          icon: "server" as const,
          tone: cacheTone(cacheRate),
          detail: totalInput > 0
            ? `${formatTokens(current.totals.cacheRead)} / ${formatTokens(totalInput)}`
            : "—",
        },
        {
          id: "cache-read",
          label: t.cacheRead,
          icon: "server" as const,
          detail: formatTokens(current.totals.cacheRead),
        },
        {
          id: "cache-write",
          label: t.cacheWrite,
          icon: "server" as const,
          detail: formatTokens(current.totals.cacheWrite),
        },
        {
          id: "fresh-input",
          label: t.freshInput,
          detail: formatTokens(current.totals.input),
        },
        {
          id: "total-input",
          label: t.totalInput,
          detail: formatTokens(totalInput),
        },
        {
          id: "cache-miss",
          label: t.cacheMissRate,
          detail: formatPercent(cacheMissRate, 1),
        },
        {
          id: "cache-read-write",
          label: t.cacheReadShare,
          detail: formatPercent(cacheReadWriteRate, 1),
        },
        {
          id: "average-input",
          label: t.averageInput,
          detail: averageInput === undefined ? "—" : formatTokens(averageInput),
        },
        {
          id: "cache-calls",
          label: t.modelCalls,
          detail: t.count(current.totals.steps),
        },
      ]

      const sessionSpeedLabel = `${speed.session.estimated ? "~" : ""}${formatSpeed(speed.session.value)} tok/s`
      const turnSpeedLabel = `${speed.turn.estimated ? "~" : ""}${formatSpeed(speed.turn.value)} tok/s`
      return {
        duration: current.running
          ? `${formatDuration(currentDuration)} (${formatDuration(duration)})`
          : formatDuration(duration),
        speed: current.running ? `${turnSpeedLabel} (${sessionSpeedLabel})` : sessionSpeedLabel,
        cache: `${formatPercent(cacheRate, 1)} ${t.cache}`,
        cacheTone: cacheTone(cacheRate),
        running: current.running,
        loading: false as const,
        timeTitle: current.running ? `${t.current} ${formatDuration(currentDuration)} · ${t.cumulative} ${formatDuration(duration)}` : t.duration,
        speedTitle: current.running ? `${t.current} ${turnSpeedLabel} · ${t.cumulative} ${sessionSpeedLabel}` : t.speed,
        cacheTitle: t.cacheRate,
        timeRows,
        speedRows,
        cacheRows,
      }
    }

    ctx.add(ComposerPill, {
      id: "duration",
      order: 20,
      show(input) {
        const view = metricsView(input.session)
        if (!view) return undefined
        if (view.loading) {
          const t = getMessages(ctx.locale.locale())
          return { label: `${t.loading} ${view.progress}%`, icon: ctx.icons.clock, tone: "warning" as const, title: t.loadingTitle }
        }
        return { label: view.duration, icon: ctx.icons.clock, tone: view.running ? "warning" : undefined, title: view.timeTitle, rows: view.timeRows }
      },
    })

    ctx.add(ComposerPill, {
      id: "speed",
      order: 21,
      show(input) {
        const view = metricsView(input.session)
        if (!view || view.loading) return undefined
        return { label: view.speed, icon: "brain", tone: view.running ? "warning" : undefined, title: view.speedTitle, rows: view.speedRows }
      },
    })

    ctx.add(ComposerPill, {
      id: "cache",
      order: 22,
      show(input) {
        const view = metricsView(input.session)
        if (!view || view.loading) return undefined
        return { label: view.cache, icon: "server", tone: view.cacheTone, title: view.cacheTitle, rows: view.cacheRows }
      },
    })
  },
})
