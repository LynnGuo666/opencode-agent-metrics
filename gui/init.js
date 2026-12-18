"use strict";

// opencode-agent-metrics GUI part for OpenCode Desktop 2.6.3 (Psychoscript/plugin.toml).
// Port of the original Electron/Solid GUI (src/gui.tsx + src/metrics.ts):
// three composer pills for session duration, generation speed and cache hit rate,
// each opening a detail menu with the original rows, wording and formatting.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const fmt = require("./metrics");

const TICK_MS = 200;
const MIN_LIVE_ESTIMATE_TOKENS = 200;
const MIN_LIVE_ESTIMATE_MS = 500;
const MAX_FAMILY_SESSIONS = 128;

const ICON_CLOCK = "clock";
const ICON_BRAIN = "brain";
const ICON_SERVER = "server";

function contentText(message) {
  const content = message && Array.isArray(message.content) ? message.content : [];
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      return (part.type === "text" || part.type === "reasoning") && typeof part.text === "string"
        ? part.text
        : "";
    })
    .join("");
}

function cacheTone(rate) {
  if (rate === undefined) return undefined;
  if (rate >= 0.9) return "success";
  if (rate >= 0.5) return "warning";
  return "danger";
}

// Detail menu rows mirror the original ComposerPill rows: disabled menu items
// (no action) with a 16pt icon, 13pt label and a trailing detail badge.
const ROW_TEXT = Object.freeze({
  size: 13,
  weight: "medium",
  lineHeight: 18,
  tracking: -0.04,
  color: "text-base",
  noWrap: true,
  truncate: true,
  grow: 1,
  shrink: true,
});
const ROW_DETAIL = Object.freeze({
  size: 11,
  weight: "medium",
  lineHeight: 14,
  tracking: 0.05,
  color: "text-muted",
  noWrap: true,
  tabular: true,
});
const HEADING = Object.freeze({
  size: 11,
  weight: "medium",
  lineHeight: 15,
  tracking: 0.05,
  color: "text-faint",
  wrap: true,
  maxLines: 3,
});

function menuRow(row) {
  const children = [];
  if (row.icon) {
    children.push(
      ui.box({ w: 16, h: 16, shrink: true, center: true }, [
        ui.icon(row.icon, {
          size: 14,
          color: row.tone ? undefined : "icon-weak",
          tone: row.tone,
        }),
      ])
    );
  }
  children.push(ui.text(row.label, ROW_TEXT));
  if (row.detail !== undefined) {
    children.push(
      ui.box(
        {
          h: 16,
          px: 4,
          radius: 2,
          shrink: true,
          center: true,
          fill: "surface-2",
          border: "border-base",
          borderWidth: 0.5,
        },
        [ui.text(row.detail, ROW_DETAIL)]
      )
    );
  }
  return ui.row(
    {
      key: `row-${row.id}`,
      w: "full",
      h: 28,
      pl: 12,
      pr: 6,
      gap: 8,
      align: "center",
      radius: 4,
      opacity: 0.5,
    },
    children
  );
}

function menuNodes(title, rows) {
  return [
    ui.box({ key: "heading", w: "full", px: 12, py: 6 }, [
      ui.text(title, HEADING),
    ]),
    ...rows.map(menuRow),
  ];
}

module.exports = plugin.defineWindow((ctx) => {
  const Sessions = ctx.GetService("Sessions");
  const Server = ctx.GetService("Server");
  const System = ctx.GetService("System");

  const metrics = new Map();
  const liveSteps = new Map();
  const historyProgress = new Map();
  const historyStartedAt = new Map();
  const historyRetryAt = new Map();
  const fullHistoryLoaded = new Set();
  const fullHistoryLoading = new Set();
  const messages = new Map();
  const silentRefresh = new Map();
  const families = new Map();
  const changed = ctx.CreateSignal();

  let timer = null;
  let disposed = false;

  const nowMs = () => System.Now();
  const keyOf = (serverKey, sessionId) => `${serverKey ?? ""}\n${sessionId}`;

  function hasRunningMetric() {
    for (const value of metrics.values()) {
      if (value && value.running) return true;
    }
    return false;
  }

  function needsTicking() {
    return fullHistoryLoading.size > 0 || hasRunningMetric();
  }

  function ensureTimer() {
    if (disposed || timer !== null || !needsTicking()) return;
    timer = task.delay(TICK_MS / 1000, () => {
      timer = null;
      if (disposed) return;
      changed.Fire();
      if (needsTicking()) ensureTimer();
    });
  }

  ctx.Disposing.Connect(() => {
    disposed = true;
    if (timer !== null) {
      task.cancel(timer);
      timer = null;
    }
  });

  // ---------------------------------------------------------------------------
  // Message cache (assistant/compaction messages with tokens and timestamps)
  // ---------------------------------------------------------------------------

  function messagesFor(key) {
    let entry = messages.get(key);
    if (!entry) {
      entry = { list: new Map(), loaded: false, version: undefined };
      messages.set(key, entry);
    }
    return entry;
  }

  function sanitizeMessage(message) {
    if (!message || typeof message !== "object" || typeof message.id !== "string") return undefined;
    const out = { id: message.id, type: message.type };
    if (typeof message.status === "string") out.status = message.status;
    if (message.time && typeof message.time === "object") {
      const time = {};
      if (typeof message.time.created === "number") time.created = message.time.created;
      if (typeof message.time.firstToken === "number") time.firstToken = message.time.firstToken;
      if (typeof message.time.streamed === "number") time.streamed = message.time.streamed;
      if (typeof message.time.completed === "number") time.completed = message.time.completed;
      out.time = time;
    }
    if (message.tokens && typeof message.tokens === "object") {
      const tokens = message.tokens;
      const cache = tokens.cache && typeof tokens.cache === "object" ? tokens.cache : {};
      out.tokens = {
        input: typeof tokens.input === "number" ? tokens.input : 0,
        output: typeof tokens.output === "number" ? tokens.output : 0,
        reasoning: typeof tokens.reasoning === "number" ? tokens.reasoning : 0,
        cache: {
          read: typeof cache.read === "number" ? cache.read : 0,
          write: typeof cache.write === "number" ? cache.write : 0,
        },
      };
    }
    if (typeof message.cost === "number") out.cost = message.cost;
    if (message.type === "assistant" && Array.isArray(message.content)) {
      let chars = 0;
      let known = true;
      for (const part of message.content) {
        if (part && part.type === "reasoning" && typeof part.text === "string") {
          if (part.text.includes("[redacted:reasoning:")) {
            known = false;
            break;
          }
          chars += part.text.length;
        }
      }
      if (known) out.visibleReasoningChars = chars;
    }
    // Live text estimate only needs an unfinished assistant message's text/reasoning parts.
    if (message.type === "assistant" && out.time && out.time.completed === undefined && Array.isArray(message.content)) {
      const parts = [];
      for (const part of message.content) {
        if (part && (part.type === "text" || part.type === "reasoning") && typeof part.text === "string") {
          parts.push({ type: part.type, text: part.text });
        }
      }
      if (parts.length > 0) out.content = parts;
    }
    return out;
  }

  function sanitizeMessages(list) {
    const out = [];
    if (!Array.isArray(list)) return out;
    for (const message of list) {
      const clean = sanitizeMessage(message);
      if (clean) out.push(clean);
    }
    return out;
  }

  function cacheMessages(key, list) {
    if (!Array.isArray(list) || list.length === 0) {
      messagesFor(key).loaded = true;
      return;
    }
    const entry = messagesFor(key);
    for (const message of list) {
      if (message && typeof message.id === "string") entry.list.set(message.id, message);
    }
    entry.loaded = true;
  }

  function messageFor(key, messageId) {
    const entry = messages.get(key);
    return entry && messageId ? entry.list.get(messageId) : undefined;
  }

  function reloadHistorySilent(serverKey, sessionId) {
    const key = keyOf(serverKey, sessionId);
    if (!fullHistoryLoaded.has(key) || fullHistoryLoading.has(key)) return;
    let state = silentRefresh.get(key);
    if (!state) {
      state = { inflight: false, again: false };
      silentRefresh.set(key, state);
    }
    if (state.inflight) {
      state.again = true;
      return;
    }
    state.inflight = true;
    task.spawn(async () => {
      try {
        const path = `/api/experimental/session/${Server.EncodeUri(sessionId)}/export?sanitize=true`;
        const res = await Server.RequestAsync(
          "GET",
          path,
          undefined,
          serverKey ? { server: serverKey } : undefined
        );
        if (res && res.ok) {
          const json = res.json;
          const data = json && json.data ? json.data : json;
          const raw = data && Array.isArray(data.messages) ? data.messages : [];
          const list = sanitizeMessages(raw);
          cacheMessages(key, list);
          const current = metrics.get(key);
          if (!current || !current.running) {
            const restored = fmt.metricsFromAssistantMessages(list);
            const merged = fmt.mergeCompleteHistory(current, restored);
            if (merged) metrics.set(key, merged);
          }
        }
      } catch (error) {
        console.error("[agent-metrics] failed to refresh session history", sessionId, error);
      } finally {
        state.inflight = false;
        changed.Fire();
        if (state.again && !disposed) {
          state.again = false;
          reloadHistorySilent(serverKey, sessionId);
        }
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Full server-side history (including messages removed by compaction)
  // ---------------------------------------------------------------------------

  function loadFullHistory(serverKey, sessionId) {
    const key = keyOf(serverKey, sessionId);
    if (fullHistoryLoaded.has(key) || fullHistoryLoading.has(key)) return;
    const retryAt = historyRetryAt.get(key);
    if (retryAt !== undefined && nowMs() < retryAt) return;
    fullHistoryLoading.add(key);
    historyStartedAt.set(key, nowMs());
    historyProgress.set(key, 0);
    ensureTimer();
    task.spawn(async () => {
      try {
        const path = `/api/experimental/session/${Server.EncodeUri(sessionId)}/export?sanitize=true`;
        const res = await Server.RequestAsync(
          "GET",
          path,
          undefined,
          serverKey ? { server: serverKey } : undefined
        );
        if (!res || !res.ok) {
          throw new Error(res && res.error ? res.error : `HTTP ${res ? res.status : 0}`);
        }
        const json = res.json;
        const data = json && json.data ? json.data : json;
        const raw = data && Array.isArray(data.messages) ? data.messages : [];
        const list = sanitizeMessages(raw);
        cacheMessages(key, list);
        const current = metrics.get(key);
        const historicalMessages =
          current && current.running && current.startedAt !== undefined
            ? list.filter((message) => {
                const time = message && message.time;
                if (!time || !("completed" in time) || time.completed === undefined) return true;
                return time.completed < current.startedAt;
              })
            : list;
        const restored = fmt.metricsFromAssistantMessages(historicalMessages);
        const merged = fmt.mergeCompleteHistory(current, restored);
        if (merged) metrics.set(key, merged);
        historyProgress.set(key, 100);
        fullHistoryLoaded.add(key);
        historyRetryAt.delete(key);
      } catch (error) {
        console.error("[agent-metrics] failed to load session history", sessionId, error);
        historyRetryAt.set(key, nowMs() + 3000);
      } finally {
        fullHistoryLoading.delete(key);
        changed.Fire();
        ensureTimer();
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Session family (main session + subagent sessions)
  // ---------------------------------------------------------------------------

  function cachedFamilyIds(session) {
    const key = keyOf(session.serverId, session.id);
    const cached = families.get(key);
    return cached ? cached.ids : [session.id];
  }

  function loadFamily(session) {
    const rootKey = keyOf(session.serverId, session.id);
    const cached = families.get(rootKey);
    if (cached && (cached.loading || nowMs() - cached.at < 15000)) return;
    const entry = cached || { ids: [session.id], loading: false, at: 0 };
    entry.loading = true;
    families.set(rootKey, entry);
    task.spawn(async () => {
      try {
        const ids = [session.id];
        const seen = new Set(ids);
        let frontier = [session.id];
        while (frontier.length > 0 && ids.length < MAX_FAMILY_SESSIONS) {
          const next = [];
          for (const parentId of frontier) {
            if (ids.length >= MAX_FAMILY_SESSIONS) break;
            const path = `/api/session?parentID=${Server.EncodeUri(parentId)}&limit=200`;
            const res = await Server.RequestAsync(
              "GET",
              path,
              undefined,
              session.serverId ? { server: session.serverId } : undefined
            );
            if (!res || !res.ok) continue;
            const json = res.json;
            const list = json && Array.isArray(json.data) ? json.data : Array.isArray(json) ? json : [];
            for (const item of list) {
              const id = item && typeof item.id === "string" ? item.id : undefined;
              if (!id || seen.has(id)) continue;
              seen.add(id);
              ids.push(id);
              next.push(id);
              if (ids.length >= MAX_FAMILY_SESSIONS) break;
            }
          }
          frontier = next;
        }
        const previous = entry.ids;
        const changedIds =
          previous.length !== ids.length || previous.some((id, index) => id !== ids[index]);
        entry.ids = ids;
        entry.at = nowMs();
        entry.loading = false;
        if (changedIds) changed.Fire();
      } catch (error) {
        entry.loading = false;
        entry.at = nowMs();
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Event-driven exact metrics (mirrors src/gui.tsx)
  // ---------------------------------------------------------------------------

  function ensureHistory(serverKey, sessionId, before) {
    const key = keyOf(serverKey, sessionId);
    const current = metrics.get(key);
    if (current && current.running) return current;
    const entry = messages.get(key);
    let restored;
    if (entry && entry.loaded) {
      const cutoff = current
        ? current.endedAt ?? current.lastStep?.endedAt ?? Number.NEGATIVE_INFINITY
        : Number.NEGATIVE_INFINITY;
      const list = [];
      for (const message of entry.list.values()) {
        if (
          message &&
          message.type === "assistant" &&
          message.time &&
          message.time.completed !== undefined &&
          message.time.completed > cutoff &&
          message.time.completed < before
        ) {
          list.push(message);
        }
      }
      list.sort((a, b) => a.time.completed - b.time.completed);
      restored = fmt.metricsFromAssistantMessages(list);
    }
    const merged = fmt.mergeMetrics(current, restored);
    if (merged) metrics.set(key, merged);
    return merged || fmt.emptyMetrics();
  }

  function updateMetric(key, updater) {
    metrics.set(key, updater(metrics.get(key) || fmt.emptyMetrics()));
    changed.Fire();
    ensureTimer();
  }

  function eventTarget(event) {
    if (!event || !event.data || typeof event.data !== "object") return undefined;
    const sessionId = typeof event.data.sessionID === "string" ? event.data.sessionID : "";
    if (!sessionId) return undefined;
    const serverKey = typeof event.serverId === "string" ? event.serverId : "";
    return { serverKey, sessionId, key: keyOf(serverKey, sessionId), data: event.data };
  }

  function eventTime(target, fallback) {
    const created = target && target.data ? target.data.eventCreated : undefined;
    return typeof created === "number" && Number.isFinite(created) ? created : fallback;
  }

  function subscribe(type, handler) {
    Server.OnEvent(type, { server: "*" }).Connect(handler);
  }

  subscribe("session.execution.started", (event) => {
    const target = eventTarget(event);
    if (!target) return;
    const time = eventTime(target, nowMs());
    liveSteps.delete(target.key);
    metrics.set(target.key, fmt.beginExecution(ensureHistory(target.serverKey, target.sessionId, time), time));
    changed.Fire();
    ensureTimer();
    reloadHistorySilent(target.serverKey, target.sessionId);
  });

  subscribe("session.step.started", (event) => {
    const target = eventTarget(event);
    if (!target) return;
    const started = typeof target.data.started === "number"
      ? target.data.started
      : eventTime(target, nowMs());
    ensureHistory(target.serverKey, target.sessionId, started);
    liveSteps.set(target.key, {
      assistantMessageID: target.data.assistantMessageID,
      startedAt: started,
      firstTokenAt: undefined,
      streamedAt: undefined,
      text: "",
      reasoningChars: 0,
    });
    updateMetric(target.key, (current) => fmt.beginStep(current, started));
  });

  subscribe("session.step.first-token", (event) => {
    const target = eventTarget(event);
    if (!target) return;
    const time = eventTime(target, nowMs());
    const message = messageFor(target.key, target.data.assistantMessageID);
    const before = message && message.type === "assistant" ? message.time.created : time;
    const current = ensureHistory(target.serverKey, target.sessionId, before);
    if ((!current.running || current.stepStartedAt === undefined) && message && message.type === "assistant") {
      liveSteps.set(target.key, {
        assistantMessageID: target.data.assistantMessageID,
        startedAt: message.time.created,
        firstTokenAt: undefined,
        streamedAt: message.time.streamed,
        text: "",
        reasoningChars: undefined,
      });
      updateMetric(target.key, (value) => fmt.beginStep(value, message.time.created));
    }
    const live = liveSteps.get(target.key);
    if (live) live.firstTokenAt = time;
    const createdForTtft = live && typeof live.startedAt === "number"
      ? live.startedAt
      : message && message.type === "assistant" && typeof message.time.created === "number"
        ? message.time.created
        : undefined;
    updateMetric(target.key, (value) => {
      let next = fmt.markFirstToken(value, time);
      if (value.turnTotals.steps === 0 && next.ttftMs === undefined && typeof createdForTtft === "number") {
        next = { ...next, ttftMs: Math.max(0, time - createdForTtft) };
      }
      return next;
    });
  });

  subscribe("session.step.streamed", (event) => {
    const target = eventTarget(event);
    if (!target) return;
    const live = liveSteps.get(target.key);
    if (live && live.assistantMessageID === target.data.assistantMessageID) {
      live.streamedAt = eventTime(target, nowMs());
    }
  });

  subscribe("session.step.ended", (event) => {
    const target = eventTarget(event);
    if (!target) return;
    const time = eventTime(target, nowMs());
    const message = messageFor(target.key, target.data.assistantMessageID);
    const before = message && message.type === "assistant" ? message.time.created : time;
    const current = ensureHistory(target.serverKey, target.sessionId, before);
    if (current.stepStartedAt === undefined && message && message.type === "assistant") {
      liveSteps.set(target.key, {
        assistantMessageID: target.data.assistantMessageID,
        startedAt: message.time.created,
        firstTokenAt: message.time.firstToken,
        streamedAt: message.time.streamed,
        text: "",
        reasoningChars: undefined,
      });
      updateMetric(target.key, (value) => fmt.beginStep(value, message.time.created));
    }
    const live = liveSteps.get(target.key);
    const created = live && typeof live.startedAt === "number"
      ? live.startedAt
      : message && message.type === "assistant" && typeof message.time.created === "number"
        ? message.time.created
        : time;
    const firstToken =
      live && typeof live.firstTokenAt === "number"
        ? live.firstTokenAt
        : message && message.type === "assistant" ? message.time.firstToken : undefined;
    const streamed =
      live && typeof live.streamedAt === "number"
        ? live.streamedAt
        : message && message.type === "assistant" && typeof message.time.streamed === "number"
          ? message.time.streamed
          : time;
    const visibleReasoning =
      live && typeof live.reasoningChars === "number"
        ? live.reasoningChars
        : message ? message.visibleReasoningChars : undefined;
    const streamMs = fmt.streamDurationMs(created, firstToken, streamed, target.data.tokens, visibleReasoning);
    updateMetric(target.key, (value) => {
      let next = fmt.completeStep(value, time, target.data.tokens, firstToken, target.data.cost, streamMs);
      if (value.turnTotals.steps === 0 && next.ttftMs === undefined && typeof firstToken === "number") {
        next = { ...next, ttftMs: Math.max(0, firstToken - created) };
      }
      return next;
    });
    liveSteps.delete(target.key);
  });

  subscribe("session.step.failed", (event) => {
    const target = eventTarget(event);
    if (!target) return;
    liveSteps.delete(target.key);
    updateMetric(target.key, (current) => ({
      ...current,
      stepStartedAt: undefined,
      firstTokenAt: undefined,
    }));
  });

  function finishExecution(event, outcome) {
    const target = eventTarget(event);
    if (!target) return;
    const time = eventTime(target, nowMs());
    liveSteps.delete(target.key);
    updateMetric(target.key, (current) => fmt.finishExecution(current, time, outcome));
    reloadHistorySilent(target.serverKey, target.sessionId);
  }

  subscribe("session.execution.succeeded", (event) => finishExecution(event, "succeeded"));
  subscribe("session.execution.failed", (event) => finishExecution(event, "failed"));
  subscribe("session.execution.interrupted", (event) => finishExecution(event, "interrupted"));
  subscribe("session.idle", (event) => {
    const target = eventTarget(event);
    if (!target) return;
    const current = metrics.get(target.key);
    if (current && current.running) finishExecution(event, "succeeded");
  });

  subscribe("session.compaction.ended", (event) => {
    const target = eventTarget(event);
    if (!target) return;
    fullHistoryLoaded.delete(target.key);
    changed.Fire();
  });

  subscribe("session.compaction.failed", (event) => {
    const target = eventTarget(event);
    if (!target) return;
    fullHistoryLoaded.delete(target.key);
    changed.Fire();
  });

  function onDelta(event, reasoning) {
    const target = eventTarget(event);
    if (!target) return;
    const live = liveSteps.get(target.key);
    if (!live || live.assistantMessageID !== target.data.assistantMessageID) return;
    if (typeof target.data.delta !== "string") return;
    live.text = (live.text || "") + target.data.delta;
    if (reasoning) live.reasoningChars = (live.reasoningChars || 0) + target.data.delta.length;
  }
  subscribe("session.text.delta", (event) => onDelta(event, false));
  subscribe("session.reasoning.delta", (event) => onDelta(event, true));

  subscribe("session.created", () => {
    families.clear();
    changed.Fire();
  });
  subscribe("session.deleted", () => {
    families.clear();
    changed.Fire();
  });

  // ---------------------------------------------------------------------------
  // Aggregation (mirrors aggregateMetrics / speedFor / metricsView)
  // ---------------------------------------------------------------------------

  function aggregateMetrics(session, currentNow) {
    const serverKey = session.serverId;
    loadFamily(session);
    const sessionIDs = cachedFamilyIds(session);
    let combined;
    let mainAgentDuration = 0;
    let subagentDuration = 0;
    const entries = [];

    for (const id of sessionIDs) {
      loadFullHistory(serverKey, id);
      const key = keyOf(serverKey, id);
      const current = metrics.get(key);
      let perSession = current;
      if (!current) {
        const entry = messages.get(key);
        if (entry && entry.loaded) {
          const all = Array.from(entry.list.values());
          perSession = fmt.metricsFromAssistantMessages(all);
          if (perSession) metrics.set(key, perSession);
        }
      } else if (!current.running) {
        const cutoff = current.endedAt ?? current.lastStep?.endedAt ?? Number.NEGATIVE_INFINITY;
        const entry = messages.get(key);
        let restored;
        if (entry && entry.loaded) {
          const list = [];
          for (const message of entry.list.values()) {
            if (
              message &&
              message.type === "assistant" &&
              message.time &&
              message.time.completed !== undefined &&
              message.time.completed > cutoff
            ) {
              list.push(message);
            }
          }
          list.sort((a, b) => a.time.completed - b.time.completed);
          if (list.length > 0) restored = fmt.metricsFromAssistantMessages(list);
        }
        perSession = fmt.mergeMetrics(current, restored);
        if (perSession) metrics.set(key, perSession);
      }
      if (!perSession) continue;

      entries.push({ id, key, metrics: perSession });
      combined = fmt.mergeMetrics(combined, perSession);
      if (id === session.id) mainAgentDuration += perSession.totalMs;
      else subagentDuration += perSession.totalMs;
    }

    const currentDuration = combined && combined.running ? fmt.turnDuration(combined, currentNow) ?? 0 : 0;
    const duration = mainAgentDuration + subagentDuration + currentDuration;
    const subagentCount = entries.filter((entry) => entry.id !== session.id).length;
    const loadingKeys = sessionIDs.map((id) => keyOf(serverKey, id)).filter((key) => fullHistoryLoading.has(key));
    const historyLoading = loadingKeys.length > 0;
    let progress = 100;
    if (historyLoading) {
      let min = 100;
      for (const key of loadingKeys) {
        const startedAt = historyStartedAt.get(key);
        const timed = startedAt === undefined
          ? 0
          : Math.round(95 * (1 - Math.exp(-(currentNow - startedAt) / 600)));
        const value = Math.max(timed, historyProgress.get(key) ?? 0);
        if (value < min) min = value;
      }
      progress = min;
    }
    if (!combined) {
      return historyLoading ? { historyLoading: true, historyProgress: progress, metrics: undefined } : undefined;
    }
    return {
      metrics: combined,
      duration,
      currentDuration,
      mainAgentDuration,
      subagentDuration,
      subagentCount,
      historyLoading,
      historyProgress: progress,
      entries,
    };
  }

  function speedFor(aggregate, currentNow) {
    const completedGenerated = Math.max(
      0,
      aggregate.metrics.totals.output +
        aggregate.metrics.totals.reasoning -
        aggregate.metrics.totals.untimedGenerated
    );
    const completedStreamMs = aggregate.metrics.totals.streamMs;
    const turnCompletedGenerated = Math.max(
      0,
      aggregate.metrics.turnTotals.output +
        aggregate.metrics.turnTotals.reasoning -
        aggregate.metrics.turnTotals.untimedGenerated
    );
    const turnCompletedStreamMs = aggregate.metrics.turnTotals.streamMs;
    let liveGenerated = 0;
    let liveStreamMs = 0;
    let hasLiveEstimate = false;

    for (const entry of aggregate.entries) {
      if (!entry.metrics.running || entry.metrics.stepStartedAt === undefined) continue;
      const live = liveSteps.get(entry.key);
      if (!live) continue;
      const message = messageFor(entry.key, live.assistantMessageID);
      const liveText = live.text && live.text.length > 0 ? live.text : message ? contentText(message) : undefined;
      if (liveText === undefined) continue;
      const firstTokenAt =
        live.firstTokenAt ??
        (message ? message.time?.firstToken : undefined) ??
        entry.metrics.firstTokenAt;
      if (firstTokenAt === undefined || currentNow <= firstTokenAt) continue;
      const estimatedTokens = fmt.estimateTokens(liveText);
      const estimatedStreamMs = typeof live.streamedAt === "number" && live.streamedAt > firstTokenAt
        ? live.streamedAt - firstTokenAt
        : currentNow - firstTokenAt;
      if (estimatedTokens < MIN_LIVE_ESTIMATE_TOKENS || estimatedStreamMs < MIN_LIVE_ESTIMATE_MS) continue;
      liveGenerated += estimatedTokens;
      liveStreamMs += estimatedStreamMs;
      hasLiveEstimate = true;
    }

    const measure = (baseGenerated, baseStreamMs) => {
      const generated = baseGenerated + liveGenerated;
      const streamMs = baseStreamMs + liveStreamMs;
      return {
        value: streamMs > 0 ? generated / (streamMs / 1000) : undefined,
        estimated: hasLiveEstimate,
        streamMs,
        generated,
      };
    };
    return {
      session: measure(completedGenerated, completedStreamMs),
      turn: measure(turnCompletedGenerated, turnCompletedStreamMs),
    };
  }

  function metricsView(sessionId) {
    const session = Sessions.Get(sessionId);
    if (!session) return undefined;
    const currentNow = nowMs();
    const aggregate = aggregateMetrics(session, currentNow);
    if (!aggregate) return undefined;
    const current = aggregate.metrics;
    if (!current || !("entries" in aggregate) || aggregate.historyLoading) {
      return { loading: true, progress: aggregate.historyProgress };
    }

    const duration = aggregate.duration;
    const currentDuration = aggregate.currentDuration;
    const speed = speedFor(aggregate, currentNow);
    const cacheRate = fmt.sessionCacheHitRate(current.totals);
    const totalInput = current.totals.input + current.totals.cacheRead + current.totals.cacheWrite;
    const generatedTotal = current.totals.output + current.totals.reasoning;
    const totalTokens = totalInput + generatedTotal;
    const missTokens = current.totals.input + current.totals.cacheWrite;
    const mainEntry = aggregate.entries.find((entry) => entry.id === sessionId);
    const ttftMs = mainEntry && mainEntry.metrics && mainEntry.metrics.ttftMs !== undefined
      ? mainEntry.metrics.ttftMs
      : current.ttftMs;

    const timeRows = [
      {
        id: "current-turn",
        label: "本轮耗时",
        icon: ICON_CLOCK,
        detail: current.running ? fmt.formatDuration(currentDuration) : "—",
      },
      { id: "duration", label: "累计耗时", icon: ICON_CLOCK, detail: fmt.formatDuration(duration) },
      { id: "main-agent-time", label: "主 Agent 耗时", icon: ICON_BRAIN, detail: fmt.formatDuration(aggregate.mainAgentDuration) },
    ];
    if (aggregate.subagentCount > 0) {
      timeRows.push({
        id: "subagent-time",
        label: "SubAgent 耗时/数量",
        icon: ICON_BRAIN,
        detail: `${fmt.formatDuration(aggregate.subagentDuration)}/${aggregate.subagentCount} 个`,
      });
    }
    if (current.totals.compactions > 0) {
      timeRows.push({
        id: "compactions",
        label: "压缩次数",
        icon: ICON_SERVER,
        detail: `${current.totals.compactions} 次`,
      });
    }

    const speedRows = [
      {
        id: "turn-speed",
        label: "本轮生成速度",
        icon: ICON_BRAIN,
        detail: speed.turn.value === undefined
          ? "—"
          : `${speed.turn.estimated ? "~" : ""}${fmt.formatSpeed(speed.turn.value)} tok/s`,
      },
      {
        id: "speed",
        label: "累计生成速度",
        icon: ICON_BRAIN,
        detail: speed.session.value === undefined
          ? "—"
          : `${speed.session.estimated ? "~" : ""}${fmt.formatSpeed(speed.session.value)} tok/s`,
      },
      { id: "ttft", label: "首次响应（TTFT）", icon: ICON_CLOCK, detail: fmt.formatTtft(ttftMs) },
    ];

    const cacheRows = [
      {
        id: "cache",
        label: "缓存命中率",
        icon: ICON_SERVER,
        tone: cacheTone(cacheRate),
        detail: fmt.formatPercent(cacheRate, 1),
      },
      { id: "total-tokens", label: "累计 Token 数", detail: fmt.formatTokens(totalTokens) },
      {
        id: "token-split",
        label: "命中缓存/未命中缓存/输出",
        detail: `${fmt.formatTokens(current.totals.cacheRead)}/${fmt.formatTokens(missTokens)}/${fmt.formatTokens(generatedTotal)}`,
      },
    ];

    const sessionSpeedLabel = `${speed.session.estimated ? "~" : ""}${fmt.formatSpeed(speed.session.value)} tok/s`;
    const turnSpeedLabel = `${speed.turn.estimated ? "~" : ""}${fmt.formatSpeed(speed.turn.value)} tok/s`;
    return {
      duration: current.running
        ? `${fmt.formatDuration(currentDuration)} (${fmt.formatDuration(duration)})`
        : fmt.formatDuration(duration),
      speed: current.running ? `${turnSpeedLabel} (${sessionSpeedLabel})` : sessionSpeedLabel,
      cache: `${fmt.formatPercent(cacheRate, 1)} 缓存`,
      cacheTone: cacheTone(cacheRate),
      running: current.running,
      loading: false,
      timeTitle: current.running
        ? `本轮 ${fmt.formatDuration(currentDuration)} · 累计 ${fmt.formatDuration(duration)}`
        : "累计耗时",
      speedTitle: current.running
        ? `本轮 ${turnSpeedLabel} · 累计 ${sessionSpeedLabel}`
        : "累计速度",
      cacheTitle: "缓存率",
      timeMenuTitle: "耗时",
      speedMenuTitle: "速度",
      timeRows,
      speedRows,
      cacheRows,
    };
  }

  function trackSession(props) {
    if (!props || !props.sessionId) return;
    const session = Sessions.Get(props.sessionId);
    if (!session) return;
    const key = keyOf(session.serverId, session.id);
    const entry = messagesFor(key);
    if (entry.version !== session.messagesVersion) {
      entry.version = session.messagesVersion;
      const current = metrics.get(key);
      if (!session.busy && !(current && current.running)) {
        reloadHistorySilent(session.serverId, session.id);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Contributions
  // ---------------------------------------------------------------------------

  ctx.AddComposerPill({
    id: "duration",
    order: 20,
    show(props) {
      void changed.Version();
      trackSession(props);
      const view = metricsView(props.sessionId);
      if (!view) return undefined;
      if (view.loading) {
        return {
          label: `读取历史中… ${view.progress}%`,
          icon: ICON_CLOCK,
          tone: "warning",
          title: "正在读取完整会话历史",
        };
      }
      return {
        label: view.duration,
        icon: ICON_CLOCK,
        tone: view.running ? "warning" : undefined,
        title: view.timeTitle,
      };
    },
    renderMenu(view, props) {
      return view.Memo(`metrics-duration-menu-${props.sessionId}`, `${props.sessionId}:${changed.Version()}`, () => {
        const current = metricsView(props.sessionId);
        if (!current || current.loading) return null;
        return ui.col({ key: "metrics-menu", w: "full" }, menuNodes(current.timeMenuTitle, current.timeRows));
      });
    },
  });

  ctx.AddComposerPill({
    id: "speed",
    order: 21,
    show(props) {
      void changed.Version();
      trackSession(props);
      const view = metricsView(props.sessionId);
      if (!view || view.loading) return undefined;
      return {
        label: view.speed,
        icon: ICON_BRAIN,
        tone: view.running ? "warning" : undefined,
        title: view.speedTitle,
      };
    },
    renderMenu(view, props) {
      return view.Memo(`metrics-speed-menu-${props.sessionId}`, `${props.sessionId}:${changed.Version()}`, () => {
        const current = metricsView(props.sessionId);
        if (!current || current.loading) return null;
        return ui.col({ key: "metrics-menu", w: "full" }, menuNodes(current.speedMenuTitle, current.speedRows));
      });
    },
  });

  ctx.AddComposerPill({
    id: "cache",
    order: 22,
    show(props) {
      void changed.Version();
      trackSession(props);
      const view = metricsView(props.sessionId);
      if (!view || view.loading) return undefined;
      return {
        label: view.cache,
        icon: ICON_SERVER,
        tone: view.cacheTone,
        title: view.cacheTitle,
      };
    },
    renderMenu(view, props) {
      return view.Memo(`metrics-cache-menu-${props.sessionId}`, `${props.sessionId}:${changed.Version()}`, () => {
        const current = metricsView(props.sessionId);
        if (!current || current.loading) return null;
        return ui.col({ key: "metrics-menu", w: "full" }, menuNodes(current.cacheTitle, current.cacheRows));
      });
    },
  });
});
