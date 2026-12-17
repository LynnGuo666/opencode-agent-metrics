"use strict"
// Agent Metrics (rebuilt for the Psychoscript GUI API) — port of
// opencode-agent-metrics 1.0.1. Three composer pills: duration, speed,
// cache hit rate. Metrics are computed from the routed session's messages
// on the server (GET /api/session/{id}/message), mirroring the original
// plugin's definitions: duration is summed step time, speed is
// (output + reasoning) / streamed time, cache hit is
// cache.read / (input + cache.read + cache.write).
// Simplified vs the original: subagent sessions are not folded in (the
// routed session's own messages only), history is the newest 200 messages.
const plugin = require("@opencode/plugin")

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0)

function fmtDur(ms) {
  const total = Math.max(0, ms) / 1000
  if (total < 10) return `${total.toFixed(1)}s`
  if (total < 60) return `${Math.round(total)}s`
  const m = Math.floor(total / 60)
  const s = Math.round(total % 60)
  if (m < 60) return `${m}m ${String(s).padStart(2, "0")}s`
  const h = Math.floor(m / 60)
  return `${h}h ${String(m % 60).padStart(2, "0")}m`
}

function fmtNum(n) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`
  return String(Math.round(n))
}

function stepOf(message) {
  const time = message.time || {}
  const created = num(time.created)
  const streamed = typeof time.streamed === "number" ? time.streamed : undefined
  const end = streamed ?? num(time.completed) ?? created
  const tokens = message.tokens || {}
  const cache = tokens.cache || {}
  return {
    created,
    duration: Math.max(0, end - created),
    streamed: streamed !== undefined ? Math.max(0, streamed - created) : undefined,
    output: num(tokens.output) + num(tokens.reasoning),
    input: num(tokens.input),
    cacheRead: num(cache.read),
    cacheWrite: num(cache.write),
    parentID: message.parentID,
    agent: message.agent,
  }
}

function summarize(messages, now, busy) {
  const steps = messages.filter((m) => m.type === "assistant").map(stepOf)
  let lastUser = -1
  messages.forEach((m, i) => {
    if (m.type === "user") lastUser = i
  })
  const turnSteps = steps.filter((s) => {
    const idx = messages.findIndex((m) => m.type === "assistant" && num(m.time?.created) === s.created)
    return idx > lastUser
  })

  const agg = (list) => {
    let duration = 0
    let streamedMs = 0
    let output = 0
    let input = 0
    let cacheRead = 0
    let cacheWrite = 0
    for (const s of list) {
      duration += s.duration
      streamedMs += s.streamed ?? s.duration
      output += s.output
      input += s.input
      cacheRead += s.cacheRead
      cacheWrite += s.cacheWrite
    }
    return { duration, streamedMs, output, input, cacheRead, cacheWrite }
  }

  const all = agg(steps)
  const turn = agg(turnSteps)

  let subagentMs = 0
  for (const s of steps) if (s.parentID) subagentMs += s.duration

  let currentDuration = turn.duration
  if (busy && turnSteps.length === 0 && lastUser >= 0) {
    currentDuration = Math.max(0, now - num(messages[lastUser].time?.created))
  } else if (busy && turnSteps.length > 0) {
    currentDuration = Math.max(0, now - turnSteps[0].created)
  }

  const speed = (a) => (a.streamedMs > 0 ? a.output / (a.streamedMs / 1000) : undefined)
  const denom = all.input + all.cacheRead + all.cacheWrite

  return {
    busy,
    cumulativeDuration: all.duration,
    currentDuration,
    currentTokens: turn.output,
    currentStreamedMs: turn.streamedMs,
    speedCumulative: speed(all),
    speedCurrent: speed(turn),
    cacheHit: denom > 0 ? (all.cacheRead / denom) * 100 : undefined,
    totalTokens: all.input + all.output + all.cacheRead + all.cacheWrite,
    input: all.input,
    outputTokens: all.output,
    cacheRead: all.cacheRead,
    cacheWrite: all.cacheWrite,
    subagents: steps.filter((s) => s.parentID).length,
    subagentMs,
  }
}

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const changed = ctx.CreateSignal()
  const cache = new Map()
  const inflight = new Set()

  async function fetchStats(sessionId) {
    if (!sessionId || inflight.has(sessionId)) return
    inflight.add(sessionId)
    try {
      const res = await Server.RequestAsync(
        "GET",
        `/api/session/${encodeURIComponent(sessionId)}/message?limit=200`,
      )
      const json = res?.json
      const data = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : []
      const sorted = [...data].sort((a, b) => num(a.time?.created) - num(b.time?.created))
      const session = Sessions.Get(sessionId)
      cache.set(sessionId, summarize(sorted, Date.now(), !!session?.busy))
    } catch {
      // Server unreachable or session gone: keep the last known values.
    } finally {
      inflight.delete(sessionId)
      changed.Fire()
    }
  }

  const reroute = () => {
    const routed = Sessions.Routed()
    if (routed) void fetchStats(routed.id)
  }

  Sessions.RoutedChanged.Connect(reroute)
  Server.OnEvent("session.").Connect(() => reroute())
  reroute()

  const durationPill = (s) =>
    s.busy
      ? `${fmtDur(s.currentDuration)} (${fmtDur(s.cumulativeDuration)})`
      : fmtDur(s.cumulativeDuration)

  const speedPill = (s) => {
    const cum = s.speedCumulative === undefined ? undefined : `${Math.round(s.speedCumulative)} tok/s`
    if (!s.busy) return cum
    const liveOk = s.currentTokens >= 200 && s.currentStreamedMs >= 500 && s.speedCurrent !== undefined
    if (!liveOk) return cum
    const cur = `~${Math.round(s.speedCurrent)} tok/s`
    return cum ? `${cur} (${cum})` : cur
  }

  ctx.AddComposerPill({
    id: "duration",
    order: 10,
    show: (props) => {
      const s = cache.get(props.sessionId)
      if (!s) return undefined
      void changed.Version()
      return {
        label: durationPill(s),
        icon: "status",
        tone: s.busy ? undefined : "success",
        title: "Session duration",
        rows: [
          { id: "cur", label: "Current turn", detail: fmtDur(s.currentDuration) },
          { id: "cum", label: "Total", detail: fmtDur(s.cumulativeDuration) },
          ...(s.subagents > 0
            ? [{ id: "sub", label: `Subagents (${s.subagents})`, detail: fmtDur(s.subagentMs) }]
            : []),
          { id: "tok", label: "Tokens (total)", detail: fmtNum(s.totalTokens) },
        ],
      }
    },
  })

  ctx.AddComposerPill({
    id: "speed",
    order: 11,
    show: (props) => {
      const s = cache.get(props.sessionId)
      if (!s) return undefined
      void changed.Version()
      const label = speedPill(s)
      if (!label) return undefined
      return {
        label,
        icon: "waveform",
        tone: s.busy ? undefined : "success",
        title: "Generation speed",
        rows: [
          {
            id: "cur",
            label: "Current turn",
            detail: s.speedCurrent === undefined ? "—" : `${Math.round(s.speedCurrent)} tok/s`,
          },
          {
            id: "cum",
            label: "Cumulative",
            detail: s.speedCumulative === undefined ? "—" : `${Math.round(s.speedCumulative)} tok/s`,
          },
          { id: "out", label: "Output + reasoning", detail: fmtNum(s.outputTokens) },
        ],
      }
    },
  })

  ctx.AddComposerPill({
    id: "cache",
    order: 12,
    show: (props) => {
      const s = cache.get(props.sessionId)
      if (!s || s.cacheHit === undefined) return undefined
      void changed.Version()
      return {
        label: `${s.cacheHit.toFixed(1)}%`,
        icon: "server",
        title: "Cache hit rate",
        rows: [
          { id: "r", label: "Cache read", detail: fmtNum(s.cacheRead) },
          { id: "w", label: "Cache write", detail: fmtNum(s.cacheWrite) },
          { id: "i", label: "Input (uncached)", detail: fmtNum(s.input) },
        ],
      }
    },
  })
})
