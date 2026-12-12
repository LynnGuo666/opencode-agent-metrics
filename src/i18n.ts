export type Locale = "en" | "de" | "zh"

const messages = {
  en: {
    duration: "Total duration", currentTurn: "Current turn duration", mainAgentTime: "Main agent duration",
    subagentTime: "Subagent duration", subagentCount: "Subagents", compactions: "Compactions",
    speed: "Cumulative generation speed", turnSpeed: "Current turn generation speed",
    generatedTokens: "Generated tokens", totalTokens: "Total tokens", outputTokens: "Output tokens",
    reasoningTokens: "Reasoning tokens", modelCalls: "Model calls", cacheHitRate: "Cache hit rate",
    cacheRead: "Cache read", cacheWrite: "Cache write", freshInput: "New input", totalInput: "Total input",
    cacheMissRate: "Cache miss rate", cacheReadShare: "Cache read share", averageInput: "Average input/call",
    cache: "cached", current: "Current", cumulative: "Cumulative", cacheRate: "Cache rate",
    loading: "Loading history…", loadingTitle: "Loading complete session history",
    subagentCountValue: (n: number) => `${n} ${n === 1 ? "agent" : "agents"}`,
    count: (n: number) => `${n} ${n === 1 ? "time" : "times"}`,
  },
  de: {
    duration: "Gesamtdauer", currentTurn: "Dauer dieser Runde", mainAgentTime: "Dauer des Haupt-Agenten",
    subagentTime: "Dauer der Subagenten", subagentCount: "Subagenten", compactions: "Komprimierungen",
    speed: "Kumulative Generierungsgeschwindigkeit", turnSpeed: "Generierungsgeschwindigkeit dieser Runde",
    generatedTokens: "Generierte Token", totalTokens: "Token gesamt", outputTokens: "Ausgabe-Token",
    reasoningTokens: "Reasoning-Token", modelCalls: "Modellaufrufe", cacheHitRate: "Cache-Trefferrate",
    cacheRead: "Cache-Lesezugriffe", cacheWrite: "Cache-Schreibzugriffe", freshInput: "Neue Eingabe",
    totalInput: "Eingabe gesamt", cacheMissRate: "Cache-Fehlerrate", cacheReadShare: "Anteil Cache-Lesezugriffe",
    averageInput: "Durchschnittliche Eingabe/Aufruf", cache: "Cache", current: "Aktuell",
    cumulative: "Kumulativ", cacheRate: "Cache-Rate", loading: "Verlauf wird geladen…",
    loadingTitle: "Vollständiger Sitzungsverlauf wird geladen",
    subagentCountValue: (n: number) => `${n} ${n === 1 ? "Agent" : "Agenten"}`,
    count: (n: number) => `${n} ${n === 1 ? "Mal" : "Mal"}`,
  },
  zh: {
    duration: "累计耗时", currentTurn: "本轮耗时", mainAgentTime: "主 Agent 耗时",
    subagentTime: "SubAgent 耗时", subagentCount: "SubAgent 数量", compactions: "压缩次数",
    speed: "累计生成速度", turnSpeed: "本轮生成速度", generatedTokens: "累计生成 Token",
    totalTokens: "总 Token 数", outputTokens: "累计输出 Token", reasoningTokens: "累计推理 Token",
    modelCalls: "模型调用", cacheHitRate: "缓存命中率", cacheRead: "缓存读取", cacheWrite: "缓存写入",
    freshInput: "新增输入", totalInput: "总输入", cacheMissRate: "缓存未命中率",
    cacheReadShare: "缓存读取占比", averageInput: "平均输入/次", cache: "缓存",
    current: "本轮", cumulative: "累计", cacheRate: "缓存率", loading: "读取历史中…",
    loadingTitle: "正在读取完整会话历史",
    subagentCountValue: (n: number) => `${n} 个`, count: (n: number) => `${n} 次`,
  },
} as const

export function resolveLocale(language?: string): Locale {
  const primary = language?.toLowerCase().split(/[-_]/)[0]
  return primary === "de" ? "de" : primary === "zh" ? "zh" : "en"
}

export function getMessages(language?: string) {
  return messages[resolveLocale(language)]
}
