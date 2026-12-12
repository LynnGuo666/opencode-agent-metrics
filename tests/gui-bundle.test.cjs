const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const test = require("node:test")
const vm = require("node:vm")

const bundlePath = path.join(__dirname, "..", "gui-experimental.cjs")

function loadPlugin(language = "zh-CN") {
  const cleanups = []
  let tick = () => {}
  const solid = {
    createSignal(initial) {
      let value = initial
      return [
        () => value,
        (next) => {
          value = typeof next === "function" ? next(value) : next
        },
      ]
    },
    onCleanup(callback) {
      cleanups.push(callback)
    },
  }
  const gui = {
    Plugin: { define: (definition) => definition },
    ComposerPill: Symbol("ComposerPill"),
    createKeyed(source, callback) {
      callback(source())
    },
  }
  const module = { exports: {} }
  vm.runInNewContext(fs.readFileSync(bundlePath, "utf8"), {
    module,
    exports: module.exports,
    require(name) {
      if (name === "solid-js") return solid
      if (name === "@opencode/plugin/gui") return gui
      throw new Error(`Unexpected require: ${name}`)
    },
    setInterval(callback) {
      tick = callback
      return 1
    },
    clearInterval: () => {},
    console,
    Date,
    Map,
    Intl,
    Number,
    Math,
    JSON,
  })
  return { definition: module.exports.default, cleanups, tick: () => tick() }
}

function makeServer(messages = []) {
  const handlers = new Map()
  const server = {
    id: "sidecar",
    data: {
      on(type, callback) {
        const list = handlers.get(type) ?? []
        list.push(callback)
        handlers.set(type, list)
        return () => handlers.set(type, (handlers.get(type) ?? []).filter((item) => item !== callback))
      },
      session: {
        family: (sessionID) => [sessionID],
        message: {
          list: () => messages,
          get: (_sessionID, messageID) => messages.find((message) => message.id === messageID),
          more: () => false,
          loadMore: async () => {},
        },
      },
    },
    emit(type, event) {
      for (const callback of handlers.get(type) ?? []) callback(event)
    },
  }
  server.client = {
    experimental: {
      session: {
        export: async ({ sessionID }) => ({
          messages: server.data.session.message.list(sessionID),
        }),
      },
    },
  }
  return server
}

function setup(server, language) {
  const pills = []
  const { definition, cleanups, tick } = loadPlugin(language)
  definition.setup({
    icons: { clock: "clock" },
    locale: { locale: () => language ?? "zh-CN" },
    servers: {
      list: () => ["sidecar"],
      get: () => server,
    },
    add(_registry, contribution) {
      if (typeof contribution === "string") return
      pills.push(contribution)
    },
  })
  const byID = (id) => pills.find((pill) => pill.id === id)
  return {
    pills,
    pill(id) {
      return byID(id)
    },
    show(input) {
      const views = pills.map((pill) => pill.show(input)).filter(Boolean)
      if (!views.length) return undefined
      return {
        label: views.map((view) => view.label).join(" · "),
        rows: views[0].rows,
        views,
      }
    },
    cleanups,
    tick,
  }
}

test("GUI uses desktop language and falls back to English when unsupported", async () => {
  const server = makeServer([assistantMessage("msg_1", Date.now() - 10_000)])
  const input = { session: { key: "sidecar\nses_1", id: "ses_1", server } }
  const german = setup(server, "de-DE")
  const germanView = await readyShow(german, input)
  assert.equal(german.pill("duration").show(input).rows[0].label, "Gesamtdauer")
  assert.match(germanView.label, /Cache$/)
  for (const cleanup of german.cleanups) cleanup()

  const english = setup(server, "fr-FR")
  await readyShow(english, input)
  assert.equal(english.pill("duration").show(input).rows[0].label, "Total duration")
  for (const cleanup of english.cleanups) cleanup()
})

async function settle() {
  await new Promise((resolve) => setImmediate(resolve))
}

async function readyShow(plugin, input) {
  plugin.show(input)
  await settle()
  return plugin.show(input)
}

const tokens = { input: 1_000, output: 400, reasoning: 100, cache: { read: 9_000, write: 0 } }

function assistantMessage(id, created) {
  return {
    id,
    type: "assistant",
    time: { created, firstToken: created + 500, streamed: created + 2_500, completed: created + 2_600 },
    tokens,
    content: [{ type: "text", text: "hello world" }],
  }
}

test("GUI bundle registers native icon pills and restores completed metrics", async () => {
  const created = Date.now() - 10_000
  const server = makeServer([
    assistantMessage("msg_1", created),
    assistantMessage("msg_2", created + 4_000),
  ])
  const plugin = setup(server)
  const input = { session: { key: "sidecar\nses_1", id: "ses_1", server } }
  const view = await readyShow(plugin, input)

  assert.equal(view.label, "5.2s · 250 tok/s · 90.0% 缓存")
  assert.equal(plugin.pill("duration").show(input).icon, "clock")
  assert.equal(plugin.pill("speed").show(input).icon, "brain")
  assert.equal(plugin.pill("cache").show(input).icon, "server")
  assert.equal(plugin.pill("cache").show(input).tone, "success")
  const timeView = plugin.pill("duration").show(input)
  const speedView = plugin.pill("speed").show(input)
  const cacheView = plugin.pill("cache").show(input)
  assert.deepEqual(Array.from(timeView.rows, (row) => row.id), ["duration", "current-turn", "main-agent-time", "subagent-time", "subagent-count", "compactions"])
  assert.deepEqual(Array.from(speedView.rows, (row) => row.id), ["speed", "turn-speed", "generated-tokens", "total-tokens", "output-tokens", "reasoning-tokens", "speed-calls"])
  assert.deepEqual(Array.from(cacheView.rows, (row) => row.id), ["cache", "cache-read", "cache-write", "fresh-input", "total-input", "cache-miss", "cache-read-write", "average-input", "cache-calls"])
  assert.equal(cacheView.rows.find((row) => row.id === "cache").detail, "18K / 20K")
  assert.equal(timeView.rows.find((row) => row.id === "duration").detail, "5.2s")
  assert.equal(timeView.rows.find((row) => row.id === "subagent-count").detail, "0 个")
  assert.equal(timeView.rows.find((row) => row.id === "compactions").detail, "0 次")
  assert.equal(speedView.rows.find((row) => row.id === "total-tokens").detail, "21K")
  assert.equal(speedView.rows.find((row) => row.id === "turn-speed").detail, "—")
  for (const cleanup of plugin.cleanups) cleanup()
})

test("GUI bundle tracks a live execution and replaces the estimate with exact usage", async () => {
  const messages = []
  const server = makeServer(messages)
  const plugin = setup(server)
  const session = { key: "sidecar\nses_1", id: "ses_1", server }
  const input = { session }
  const base = Date.now() - 1_000
  const event = (type, offset, data) => server.emit(type, { type, created: base + offset, data })

  event("session.execution.started", 0, { sessionID: "ses_1" })
  event("session.step.started", 100, { sessionID: "ses_1", assistantMessageID: "msg_live", started: base + 100 })
  event("session.step.first-token", 500, { sessionID: "ses_1", assistantMessageID: "msg_live" })
  messages.push(assistantMessage("msg_live", base + 100))
  plugin.tick()
  const live = await readyShow(plugin, input)
  assert.match(live.label, /^1\.\d+s \(1\.\d+s\) · — tok\/s \(— tok\/s\)/)
  assert.equal(plugin.pill("speed").show(input).rows.find((row) => row.id === "speed").detail, "—")
  assert.equal(plugin.pill("duration").show(input).tone, "warning")
  assert.equal(plugin.pill("speed").show(input).tone, "warning")

  event("session.step.ended", 2_600, { sessionID: "ses_1", assistantMessageID: "msg_live", tokens })
  event("session.execution.succeeded", 2_700, { sessionID: "ses_1" })
  const done = await readyShow(plugin, input)
  assert.equal(done.label, "2.7s · 238 tok/s · 90.0% 缓存")
  assert.doesNotMatch(plugin.pill("speed").show(input).rows.find((row) => row.id === "speed").detail, /估算/)
  assert.equal(plugin.pill("duration").show(input).tone, undefined)
  assert.equal(plugin.pill("speed").show(input).tone, undefined)
  assert.equal(plugin.pill("speed").show(input).rows.find((row) => row.id === "turn-speed").detail, "238 tok/s")
  for (const cleanup of plugin.cleanups) cleanup()
})

test("long live requests show an estimated speed after the safety threshold", async () => {
  const messages = []
  const server = makeServer(messages)
  const plugin = setup(server)
  const input = { session: { key: "sidecar\nses_1", id: "ses_1", server } }
  const base = Date.now() - 1_000
  const event = (type, offset, data) => server.emit(type, { type, created: base + offset, data })

  event("session.execution.started", 0, { sessionID: "ses_1" })
  event("session.step.started", 100, { sessionID: "ses_1", assistantMessageID: "msg_long", started: base + 100 })
  event("session.step.first-token", 500, { sessionID: "ses_1", assistantMessageID: "msg_long" })
  const message = assistantMessage("msg_long", base + 100)
  message.content = [{ type: "text", text: "token ".repeat(200) }]
  messages.push(message)
  plugin.tick()

  const live = await readyShow(plugin, input)
  assert.match(live.label, /~/)
  assert.notEqual(plugin.pill("speed").show(input).rows.find((row) => row.id === "speed").detail, "—")
  for (const cleanup of plugin.cleanups) cleanup()
})

test("GUI bundle keeps all three metrics cumulative across multiple turns", async () => {
  const server = makeServer()
  const plugin = setup(server)
  const input = { session: { key: "sidecar\nses_1", id: "ses_1", server } }
  const base = Date.now() - 20_000
  const event = (type, offset, data) => server.emit(type, { type, created: base + offset, data })

  for (const offset of [0, 4_000]) {
    event("session.execution.started", offset, { sessionID: "ses_1" })
    event("session.step.started", offset + 100, { sessionID: "ses_1", assistantMessageID: `msg_${offset}`, started: base + offset + 100 })
    event("session.step.first-token", offset + 500, { sessionID: "ses_1", assistantMessageID: `msg_${offset}` })
    event("session.step.ended", offset + 2_500, { sessionID: "ses_1", assistantMessageID: `msg_${offset}`, tokens })
    event("session.execution.succeeded", offset + 2_600, { sessionID: "ses_1" })
  }

  const view = await readyShow(plugin, input)
  assert.equal(view.label, "5.2s · 250 tok/s · 90.0% 缓存")
  assert.equal(plugin.pill("speed").show(input).rows.find((row) => row.id === "speed-calls").detail, "2 次")
  assert.equal(plugin.pill("speed").show(input).rows.find((row) => row.id === "generated-tokens").detail, "1K")
  assert.equal(plugin.pill("speed").show(input).rows.find((row) => row.id === "output-tokens").detail, "800")
  for (const cleanup of plugin.cleanups) cleanup()
})

test("history is isolated per session and older pages are loaded once", async () => {
  const server = makeServer()
  const created = Date.now() - 20_000
  const first = [assistantMessage("msg_a", created)]
  const second = [
    assistantMessage("msg_b1", created),
    assistantMessage("msg_b2", created + 4_000),
  ]
  server.data.session.message.list = (sessionID) => sessionID === "ses_a" ? first : second
  let exportCalls = 0
  let loadMoreCalls = 0
  const exportSession = server.client.experimental.session.export
  server.client.experimental.session.export = async (input) => {
    exportCalls += 1
    return exportSession(input)
  }
  server.data.session.message.loadMore = async () => {
    loadMoreCalls += 1
  }

  const plugin = setup(server)
  const sessionA = { key: "sidecar\nses_a", id: "ses_a", server }
  const sessionB = { key: "sidecar\nses_b", id: "ses_b", server }

  assert.equal((await readyShow(plugin, { session: sessionA })).label, "2.6s · 250 tok/s · 90.0% 缓存")
  assert.equal((await readyShow(plugin, { session: sessionB })).label, "5.2s · 250 tok/s · 90.0% 缓存")
  assert.equal((await readyShow(plugin, { session: sessionB })).label, "5.2s · 250 tok/s · 90.0% 缓存")
  assert.equal((await readyShow(plugin, { session: sessionA })).label, "2.6s · 250 tok/s · 90.0% 缓存")
  assert.equal(exportCalls, 2)
  assert.equal(loadMoreCalls, 0)
  for (const cleanup of plugin.cleanups) cleanup()
})

test("history is merged when the plugin misses the execution start event", async () => {
  const base = Date.now() - 20_000
  const messages = [assistantMessage("msg_history", base - 10_000)]
  const server = makeServer(messages)
  const plugin = setup(server)
  const input = { session: { key: "sidecar\nses_1", id: "ses_1", server } }
  const event = (type, offset, data) => server.emit(type, { type, created: base + offset, data })

  messages.push(assistantMessage("msg_current", base + 100))
  event("session.step.started", 100, { sessionID: "ses_1", assistantMessageID: "msg_current", started: base + 100 })
  event("session.step.first-token", 500, { sessionID: "ses_1", assistantMessageID: "msg_current" })
  event("session.step.ended", 2_600, { sessionID: "ses_1", assistantMessageID: "msg_current", tokens })
  event("session.execution.succeeded", 2_700, { sessionID: "ses_1" })

  const view = await readyShow(plugin, input)
  assert.equal(view.label, "5.2s · 244 tok/s · 90.0% 缓存")
  assert.equal(plugin.pill("speed").show(input).rows.find((row) => row.id === "speed-calls").detail, "2 次")
  for (const cleanup of plugin.cleanups) cleanup()
})

test("subagent history is included in the root session totals and detail", async () => {
  const server = makeServer()
  const created = Date.now() - 20_000
  const rootMessages = [assistantMessage("msg_root", created)]
  const subMessages = [assistantMessage("msg_sub", created + 4_000)]
  server.data.session.family = (sessionID) => sessionID === "ses_root" ? ["ses_root", "ses_sub"] : [sessionID]
  server.data.session.message.list = (sessionID) => sessionID === "ses_root" ? rootMessages : subMessages

  const plugin = setup(server)
  const input = { session: { key: "sidecar\nses_root", id: "ses_root", server } }
  const view = await readyShow(plugin, input)

  assert.equal(view.label, "5.2s · 250 tok/s · 90.0% 缓存")
  assert.equal(plugin.pill("speed").show(input).rows.find((row) => row.id === "speed-calls").detail, "2 次")
  assert.equal(view.rows.find((row) => row.id === "duration").detail, "5.2s")
  assert.equal(view.rows.find((row) => row.id === "main-agent-time").detail, "2.6s")
  assert.equal(view.rows.find((row) => row.id === "subagent-time").detail, "2.6s")
  assert.equal(view.rows.find((row) => row.id === "subagent-count").detail, "1 个")
  for (const cleanup of plugin.cleanups) cleanup()
})

test("live subagent execution turns the root pills orange and accumulates after completion", async () => {
  const base = Date.now() - 1_000
  const rootMessage = assistantMessage("msg_root", base - 10_000)
  const subMessage = assistantMessage("msg_sub", base + 100)
  const server = makeServer([rootMessage, subMessage])
  server.data.session.family = (sessionID) => sessionID === "ses_root" ? ["ses_root", "ses_sub"] : [sessionID]
  server.data.session.message.list = (sessionID) => sessionID === "ses_root" ? [rootMessage] : [subMessage]

  const plugin = setup(server)
  const input = { session: { key: "sidecar\nses_root", id: "ses_root", server } }
  const event = (type, offset, data) => server.emit(type, { type, created: base + offset, data })

  event("session.execution.started", 0, { sessionID: "ses_sub" })
  event("session.step.started", 100, { sessionID: "ses_sub", assistantMessageID: "msg_sub", started: base + 100 })
  event("session.step.first-token", 500, { sessionID: "ses_sub", assistantMessageID: "msg_sub" })
  plugin.tick()

  const live = await readyShow(plugin, input)
  assert.match(live.label, /^1\.\d+s \(3\.\d+s\) · /)
  assert.equal(plugin.pill("duration").show(input).tone, "warning")
  assert.equal(plugin.pill("speed").show(input).tone, "warning")
  assert.equal(live.rows.find((row) => row.id === "subagent-time").detail, "0.0s")

  event("session.step.ended", 2_600, { sessionID: "ses_sub", assistantMessageID: "msg_sub", tokens })
  event("session.execution.succeeded", 2_700, { sessionID: "ses_sub" })
  const done = await readyShow(plugin, input)
  assert.equal(done.label, "5.3s · 244 tok/s · 90.0% 缓存")
  assert.equal(plugin.pill("duration").show(input).tone, undefined)
  for (const cleanup of plugin.cleanups) cleanup()
})

test("full history uses one export request and reports progress", async () => {
  const created = Date.now() - 20_000
  const oldMessage = assistantMessage("msg_old", created)
  const recentMessage = assistantMessage("msg_recent", created + 4_000)
  const server = makeServer([recentMessage])
  const calls = []
  server.client.experimental.session.export = async (input, options) => {
    calls.push(input)
    options.onActivity()
    return { messages: [oldMessage, recentMessage] }
  }

  const plugin = setup(server)
  const input = { session: { key: "sidecar\nses_1", id: "ses_1", server } }
  const loading = plugin.show(input)
  assert.match(loading.label, /^读取历史中… \d+%$/)
  assert.equal(plugin.pill("speed").show(input), undefined)
  assert.equal(plugin.pill("cache").show(input), undefined)

  await settle()
  assert.equal(plugin.show(input).label, "5.2s · 250 tok/s · 90.0% 缓存")
  assert.equal(calls.length, 1)
  for (const cleanup of plugin.cleanups) cleanup()
})

test("full server history restores messages removed from the active context by compaction", async () => {
  const created = Date.now() - 20_000
  const oldMessage = assistantMessage("msg_old", created)
  const recentMessage = assistantMessage("msg_recent", created + 4_000)
  const server = makeServer([recentMessage])
  let historyReads = 0
  server.client.experimental.session.export = async () => {
    historyReads += 1
    return { messages: [oldMessage, recentMessage] }
  }

  const plugin = setup(server)
  const input = { session: { key: "sidecar\nses_1", id: "ses_1", server } }
  assert.match(plugin.show(input).label, /^读取历史中… \d+%$/)
  assert.equal(plugin.pill("speed").show(input), undefined)
  assert.equal(plugin.pill("cache").show(input), undefined)

  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(plugin.show(input).label, "5.2s · 250 tok/s · 90.0% 缓存")
  assert.equal(historyReads, 1)
  for (const cleanup of plugin.cleanups) cleanup()
})

test("history progress advances during loading and refreshes immediately at 100 percent", async () => {
  const created = Date.now() - 20_000
  const oldMessage = assistantMessage("msg_old", created)
  const recentMessage = assistantMessage("msg_recent", created + 4_000)
  const server = makeServer([recentMessage])
  let finishExport
  server.client.experimental.session.export = () => new Promise((resolve) => {
    finishExport = resolve
  })

  const plugin = setup(server)
  const input = { session: { key: "sidecar\nses_1", id: "ses_1", server } }
  assert.equal(plugin.show(input).label, "读取历史中… 0%")

  await new Promise((resolve) => setTimeout(resolve, 80))
  plugin.tick()
  const middle = plugin.show(input).label
  const percent = Number(middle.match(/(\d+)%/)?.[1])
  assert.ok(percent > 0 && percent < 100, middle)

  finishExport({ messages: [oldMessage, recentMessage] })
  await settle()
  assert.equal(plugin.show(input).label, "5.2s · 250 tok/s · 90.0% 缓存")
  for (const cleanup of plugin.cleanups) cleanup()
})
