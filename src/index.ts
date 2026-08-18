/**
 * @dsh-external/dsh-self-analyze — 会话自我分析插件（命令触发 + 模型自助工具）。
 *
 * 设计分两层：
 *  1. 命令 /analyze —— 你手动触发的"入口"：只把整段会话总览 + 复盘指令喂给模型，
 *     唤醒一轮模型自我分析回合，复盘正文由模型生成并展示为下一条 assistant 消息。
 *  2. 工具 self_analyze —— 模型在复盘过程中自助查证的手段，不必你再敲命令：
 *       scope=overview  → 各轮 token 消耗 + 费用总览
 *       scope=turn      → 某一轮的完整过程（模型说了什么、做了什么工具）+ 该轮 token/费用
 *
 * 费用口径：内置与 dsh-billing 一致的官方 DeepSeek 价格表与 rateAt 逻辑
 * （含 2026-08-17 起峰谷价），不 import、不依赖 dsh-billing 是否安装，可直接发布。
 * token 口径：assistant/chunk usage 分片为主，assistant/message.usage 兜底（与 session-stats 一致）。
 * 只读 agent.session 日志，无任何写路径。
 */
import type { Context } from 'cordis'
import z from 'schemastery'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm/message'

export const name = '@dsh-external/dsh-self-analyze'

/** 硬依赖：命令注册表 + 工具注册表 + 定时器（复盘回合结束后的限时清理兜底）。 */
export const inject = ['commands', 'tools', 'timer']

export interface Config {
  /** 生成给模型看的会话概览时，每轮任务提示词的预览字符上限。 */
  promptPreviewChars: number
  /** 单轮过程里每步模型输出文本的预览字符上限。 */
  stepPreviewChars: number
  /** 单轮过程里工具参数摘要的字符上限。 */
  toolArgsPreviewChars: number
  /** 官方价格在线同步配置。 */
  priceSync: {
    enabled: boolean
    url: string
    intervalMs: number
    timeoutMs: number
  }
}

const PRICE_SYNC_URL = 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing/'

export const Config = z.object({
  promptPreviewChars: z.number().default(120),
  stepPreviewChars: z.number().default(400),
  toolArgsPreviewChars: z.number().default(160),
  priceSync: z.object({
    enabled: z.boolean().default(true),
    url: z.string().default(PRICE_SYNC_URL),
    intervalMs: z.number().default(12 * 60 * 60 * 1000),
    timeoutMs: z.number().default(15_000),
  }),
})

// ---------------------------------------------------------------------------
// 最小结构类型（只读叶子字段，从宽）。
// ---------------------------------------------------------------------------
interface TokenUsageLike {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}
interface SessionEventLike {
  type: string
  time: number
  data?: Record<string, unknown> | null
}
interface SessionLike {
  id?: unknown
  events: SessionEventLike[]
}

// invocation.agent 的结构（命令注入给 handler 的真实 Agent）。
interface ReviewAgent {
  ctx?: HostContext
  session?: SessionLike | undefined
  followup: (message: UserMessage) => void
  whenIdle?: () => Promise<void>
}
interface CommandInput {
  agent: ReviewAgent | undefined
  rawInput: string
}
interface CommandResultLike {
  kind: 'success' | 'error'
  text: string
}
interface CommandDefinitionLike {
  name: string
  description: string
  input?: { hint: string }
  handler: (input: CommandInput) => CommandResultLike | Promise<CommandResultLike>
}
// 工具注入的系统工具定义结构（与 host 容器 tools 服务一致）。
interface ToolExecContext {
  agent?: { session?: SessionLike } | undefined
  signal: AbortSignal
}
interface ToolDefinitionLike {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (args: Record<string, unknown>, value: string) => { type: 'text'; text: string }[]
  }
  execute: (args: Record<string, unknown>, exec: ToolExecContext) => string | Promise<string>
}
type HostContext = Context & {
  logger?: { warn?: (msg: string, ...args: unknown[]) => void; info?: (msg: string, ...args: unknown[]) => void }
  commands: {
    register(definition: CommandDefinitionLike): () => void
  }
  tools: {
    register(definition: ToolDefinitionLike): () => void
    restrict(filter: { allow?: readonly string[]; deny?: readonly string[] }): () => void
  }
  setTimeout(cb: () => void, ms: number): unknown
}

// ---------------------------------------------------------------------------
// 费用：内置 DeepSeek 官方价格表（与 dsh-billing 口径一致）。
// 结构与 dsh-billing 相同：每个模型可有 schedules（含峰/谷两档），
// 未配置 schedule 的模型用扁平 base 价。价目为官方 2026-08-17 起生效值。
// ---------------------------------------------------------------------------
const BEIJING_OFFSET_MINUTES = 480
const DEFAULT_PEAK_WINDOWS: [number, number][] = [[9, 12], [14, 18]]

interface PriceEntry {
  cacheHit: number
  cacheMiss: number
  output: number
  schedules?: PriceSchedule[]
}
interface PriceSchedule {
  effectiveAt: string
  timezoneOffsetMinutes: number
  peakWindows: [number, number][]
  offPeak: PriceEntry
  peak: PriceEntry
}

const DEFAULT_PRICING: Record<string, PriceEntry> = {
  'deepseek-v4-flash': {
    cacheHit: 0.02, cacheMiss: 1, output: 2,
    schedules: [{
      effectiveAt: '2026-08-17T00:00:00+08:00',
      timezoneOffsetMinutes: BEIJING_OFFSET_MINUTES,
      peakWindows: DEFAULT_PEAK_WINDOWS,
      offPeak: { cacheHit: 0.05, cacheMiss: 1.5, output: 4.5 },
      peak: { cacheHit: 0.1, cacheMiss: 3.0, output: 9.0 },
    }],
  },
  'deepseek-v4-pro': {
    cacheHit: 0.025, cacheMiss: 3, output: 6,
    schedules: [{
      effectiveAt: '2026-08-17T00:00:00+08:00',
      timezoneOffsetMinutes: BEIJING_OFFSET_MINUTES,
      peakWindows: DEFAULT_PEAK_WINDOWS,
      offPeak: { cacheHit: 0.15, cacheMiss: 4.5, output: 13.5 },
      peak: { cacheHit: 0.30, cacheMiss: 9.0, output: 27.0 },
    }],
  },
  'deepseek-chat': { cacheHit: 0.2, cacheMiss: 2, output: 3 },
  'deepseek-reasoner': { cacheHit: 1, cacheMiss: 4, output: 16 },
}

/** 未配置单价的模型使用的兜底单价（同 deepseek-v4-pro 扁平价）。 */
const DEFAULT_FALLBACK_PRICE: PriceEntry = { cacheHit: 0.025, cacheMiss: 3, output: 6 }

// ---- 活跃单价：内置默认 ← 官方在线同步（apply 里 update 后替换） ----
let ACTIVE_PRICING: Record<string, PriceEntry> = DEFAULT_PRICING
let ACTIVE_FALLBACK: PriceEntry = DEFAULT_FALLBACK_PRICE

/** 未配置模型名时返回兜底单价。 */
function priceFor(model: string): PriceEntry {
  const bare = model.includes(':') ? model.slice(model.lastIndexOf(':') + 1) : model
  const entry = ACTIVE_PRICING[bare]
  return entry ?? ACTIVE_FALLBACK
}

// ---- 官方价格页在线解析与分层（与 dsh-billing 同逻辑，自包含、不依赖它） ----
/** 把 HTML 解析成 {行: [单元格文本]} 的表格列表。 */
/** 把 HTML 解析成「表格列表，每张表格=行列表，每行=单元格文本列表」。 */
function htmlTables(html: string): string[][][] {
  const tables: string[][][] = []
  for (const table of html.matchAll(/<table[^>]*>([\s\S]*?)<\/table>/gi)) {
    const rows: string[][] = []
    for (const tr of table[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells: string[] = []
      for (const cell of tr[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)) {
        const text = cell[1]
          .replace(/<[^>]+>/g, '')
          .replace(/&nbsp;/g, ' ')
          .replace(/\u00a0/g, ' ')
          .trim()
        cells.push(text)
      }
      if (cells.length > 0) rows.push(cells)
    }
    if (rows.length > 0) tables.push(rows)
  }
  return tables
}

function parseYuan(text: unknown): number {
  const match = String(text).match(/([\d.]+)\s*元/)
  return match ? Number(match[1]) : NaN
}

/** 解析官方价格页 → { models }；解析不到任何模型时返回 null。 */
function parsePricingHtml(html: string): Record<string, PriceEntry> | null {
  const tables = htmlTables(html)
  const models: Record<string, PriceEntry> = {}

  // 1) 主价格表
  for (const rows of tables) {
    const header = rows[0] ?? []
    const modelCols: { idx: number; model: string }[] = []
    for (let i = 1; i < header.length; i++) {
      if (/^deepseek-[\w.-]+$/.test(header[i] ?? '')) modelCols.push({ idx: i, model: header[i] as string })
    }
    if (modelCols.length === 0) continue
    const hitLabel = '百万tokens输入（缓存命中）'
    const missLabel = '百万tokens输入（缓存未命中）'
    const outLabel = '百万tokens输出'
    const findRow = (label: string): string[] | null => rows.find((r) => r.includes(label)) ?? null
    const hitRow = findRow(hitLabel)
    const missRow = findRow(missLabel)
    const outRow = findRow(outLabel)
    if (!hitRow || !missRow || !outRow) continue
    for (const { idx, model } of modelCols) {
      const entry: PriceEntry = {
        cacheHit: parseYuan(hitRow[hitRow.indexOf(hitLabel) + idx]),
        cacheMiss: parseYuan(missRow[missRow.indexOf(missLabel) + idx]),
        output: parseYuan(outRow[outRow.indexOf(outLabel) + idx]),
      }
      if ([entry.cacheHit, entry.cacheMiss, entry.output].every(Number.isFinite)) models[model] = entry
    }
  }

  // 2) 峰谷价表
  const scheduleTable = tables.find((rows) => rows.some((r) => r.includes('空闲时段'))) ?? null
  if (scheduleTable) {
    const peak: Record<string, number[]> = {}
    const offPeak: Record<string, number[]> = {}
    let currentModel: string | null = null
    for (const row of scheduleTable) {
      if (/^deepseek-[\w.-]+$/.test(row[0] ?? '')) {
        currentModel = row[0] as string
        if (row[1] === '空闲时段') offPeak[currentModel] = [parseYuan(row[2]), parseYuan(row[3]), parseYuan(row[4])]
        else if (row[1] === '高峰时段') peak[currentModel] = [parseYuan(row[2]), parseYuan(row[3]), parseYuan(row[4])]
      } else if (currentModel && (row[0] === '空闲时段' || row[0] === '高峰时段')) {
        ;(row[0] === '空闲时段' ? offPeak : peak)[currentModel] = [parseYuan(row[1]), parseYuan(row[2]), parseYuan(row[3])]
      }
    }
    const eff = html.match(/北京时间\s*(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(\d{1,2}):(\d{2})/)
    const windowsText = html.match(/高峰时段为北京时间([\s\S]*?)(?:（|。|；|<)/)?.[1] ?? ''
    const windows = [...windowsText.matchAll(/(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})/g)]
      .map<[number, number]>((m) => [Number(m[1]), Number(m[3])])
    if (eff && windows.length > 0) {
      const effectiveAt = `${eff[1]}-${String(eff[2]).padStart(2, '0')}-${String(eff[3]).padStart(2, '0')}T${String(eff[4]).padStart(2, '0')}:${String(eff[5]).padStart(2, '0')}:00+08:00`
      for (const model of Object.keys(offPeak)) {
        const off = offPeak[model]
        const pk = peak[model]
        if (pk && off && off.every(Number.isFinite) && pk.every(Number.isFinite)) {
          models[model] = {
            ...(models[model] ?? {}),
            schedules: [{
              effectiveAt,
              timezoneOffsetMinutes: BEIJING_OFFSET_MINUTES,
              peakWindows: windows,
              offPeak: { cacheHit: off[0], cacheMiss: off[1], output: off[2] },
              peak: { cacheHit: pk[0], cacheMiss: pk[1], output: pk[2] },
            }],
          }
        }
      }
    }
  }

  if (Object.keys(models).length === 0) return null
  // 保留内置里的 model 作为铺垫（在线页只需给出有价格的模型即可覆盖/补充）
  for (const [model, entry] of Object.entries(DEFAULT_PRICING)) {
    if (!(model in models)) models[model] = entry
  }
  return models
}

/** 某模型在某时间点适用的单价条目（含峰谷时段判断，与 dsh-billing rateAt 同逻辑）。 */
function rateAt(pricingEntry: PriceEntry, timeMs: number): PriceEntry {
  let active: PriceSchedule | undefined
  for (const sched of pricingEntry.schedules ?? []) {
    const effectiveAt = new Date(sched.effectiveAt).getTime()
    if (Number.isFinite(effectiveAt) && timeMs >= effectiveAt) {
      if (!active || effectiveAt > new Date(active.effectiveAt).getTime()) active = sched
    }
  }
  if (!active) return pricingEntry
  const offset = Number.isFinite(active.timezoneOffsetMinutes) ? active.timezoneOffsetMinutes : BEIJING_OFFSET_MINUTES
  const shifted = new Date(timeMs + offset * 60000)
  const hour = shifted.getUTCHours()
  const windows = Array.isArray(active.peakWindows) && active.peakWindows.length > 0
    ? active.peakWindows
    : DEFAULT_PEAK_WINDOWS
  const inPeak = windows.some(([start, end]) => hour >= start && hour < end)
  return inPeak ? active.peak : active.offPeak
}

interface StepUsage {
  turn: number
  step: number
  time: number
  usage: TokenUsageLike | null
  model: string | null
}

/** 收集每个 (turn,step) 的记账用量，含模型名与时间（用于算峰谷价）。 */
function collectStepUsage(session: SessionLike): Map<string, StepUsage> {
  const steps = new Map<string, StepUsage>()
  const open = (turn: number, step: number, time: number): StepUsage => {
    const key = `${turn}:${step}`
    let bucket = steps.get(key)
    if (!bucket) {
      bucket = { turn, step, time, usage: null, model: null }
      steps.set(key, bucket)
    }
    return bucket
  }
  for (const event of session.events) {
    const data = event.data
    if (!data) continue
    if (event.type === 'assistant/chunk') {
      const chunk = data.chunk as { type?: string; usage?: TokenUsageLike } | undefined
      if (!chunk || chunk.type !== 'usage') continue
      const turn = toNumber(data.turn, 0)
      const step = toNumber(data.step, 0)
      const bucket = open(turn, step, event.time)
      const u = chunk.usage ?? {}
      const acc = bucket.usage ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 }
      acc.inputTokens = (acc.inputTokens ?? 0) + toNumber(u.inputTokens)
      acc.outputTokens = (acc.outputTokens ?? 0) + toNumber(u.outputTokens)
      acc.cacheReadTokens = (acc.cacheReadTokens ?? 0) + toNumber(u.cacheReadTokens)
      acc.cacheWriteTokens = (acc.cacheWriteTokens ?? 0) + toNumber(u.cacheWriteTokens)
      bucket.usage = acc
    } else if (event.type === 'assistant/message') {
      const turn = toNumber(data.turn, 0)
      const step = toNumber(data.step, 0)
      const bucket = open(turn, step, event.time)
      const message = asMessage(data)
      const source = message?.source
      if (source?.provider || source?.model) bucket.model = `${source.provider ?? ''}:${source.model ?? ''}`
      if (!bucket.usage && data.usage) bucket.usage = data.usage as TokenUsageLike
    }
  }
  return steps
}

/** 一步的费用（人民币）。输入/缓存命中/输出 分别按该时刻单价计。 */
function stepCost(bucket: StepUsage): number {
  if (!bucket.usage) return 0
  const price = rateAt(priceFor(bucket.model ?? '(unknown)'), bucket.time)
  const u = bucket.usage
  const input = toNumber(u.inputTokens)
  const cache = toNumber(u.cacheReadTokens)
  const output = toNumber(u.outputTokens)
  return (input * price.cacheMiss + cache * price.cacheHit + output * price.output) / 1e6
}

// ---------------------------------------------------------------------------
// 纯折叠。
// ---------------------------------------------------------------------------
function toNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}
function asMessage(data: Record<string, unknown> | null): {
  source?: { kind?: string; provider?: string; model?: string }
  content?: unknown
} | undefined {
  if (!data) return undefined
  const message = data.message
  if (!message || typeof message !== 'object' || message === null) return undefined
  return message as { source?: { kind?: string; provider?: string; model?: string }; content?: unknown }
}
function extractText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const b = block as { type?: string; text?: string }
    if (b.type === 'text' && typeof b.text === 'string') out += b.text
    else if (b.type === 'reasoning' && typeof b.text === 'string') out += b.text
  }
  return out
}
function clip(text: string, chars: number): string {
  if (text.length <= chars) return text
  return text.slice(0, chars) + '…'
}

const EMPTY_COUNTS = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0 }

interface TurnOverview {
  turn: number
  status: string
  steps: number
  toolCalls: number
  toolNames: string[]
  prompt: string
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  costYuan: number
}

/** 折叠全部事件 → 按轮次总览（含费用；输入给模型 / 工具 overview）。 */
function buildOverview(session: SessionLike, previewChars: number): TurnOverview[] {
  const turns = new Map<number, TurnOverview>()
  const ensure = (turn: number): TurnOverview => {
    let t = turns.get(turn)
    if (!t) {
      t = { turn, status: '—', steps: 0, toolCalls: 0, toolNames: [], prompt: '', ...EMPTY_COUNTS, costYuan: 0 }
      turns.set(turn, t)
    }
    return t
  }
  for (const event of session.events) {
    const data = event.data
    if (!data) continue
    switch (event.type) {
      case 'turn/start':
        ensure(toNumber(data.turn, 0))
        break
      case 'turn/end': {
        const t = ensure(toNumber(data.turn, 0))
        const reason = data.reason as { kind?: string } | undefined
        t.status = reason?.kind ?? '—'
        break
      }
      case 'step/start': {
        const t = ensure(toNumber(data.turn, 0))
        t.steps += 1
        break
      }
      case 'tool/call': {
        const t = ensure(toNumber(data.turn, 0))
        t.toolCalls += 1
        if (typeof data.name === 'string' && !t.toolNames.includes(data.name)) t.toolNames.push(data.name)
        break
      }
      case 'user/message': {
        const t = ensure(toNumber(data.turn, 0))
        const message = asMessage(data)
        if (message?.source?.kind === 'user' && t.prompt === '') {
          t.prompt = clip(extractText(message?.content), previewChars)
        }
        break
      }
      default:
        break
    }
  }
  for (const bucket of collectStepUsage(session).values()) {
    if (!bucket.usage) continue
    const t = ensure(bucket.turn)
    const u = bucket.usage
    t.inputTokens += toNumber(u.inputTokens)
    t.cacheReadTokens += toNumber(u.cacheReadTokens)
    t.cacheWriteTokens += toNumber(u.cacheWriteTokens)
    t.outputTokens += toNumber(u.outputTokens)
    t.reasoningTokens += toNumber(u.reasoningTokens)
    t.costYuan += stepCost(bucket)
  }
  return [...turns.values()].sort((a, b) => a.turn - b.turn)
}

function fmtYuan(v: number): string {
  if (v < 0.01 && v > 0) return `¥${v.toFixed(4)}`
  return `¥${v.toFixed(2)}`
}

/** 模型可读的单轮总览行（含费用）。 */
function overviewLine(t: TurnOverview): string {
  const tokens = `${t.inputTokens.toLocaleString()}in/${t.cacheReadTokens.toLocaleString()}cache/${t.outputTokens.toLocaleString()}out`
  const cost = t.costYuan > 0 ? ` cost=${fmtYuan(t.costYuan)}` : ''
  return `[第${t.turn}轮] 状态=${t.status} 步数=${t.steps} 工具=${t.toolCalls}次(${t.toolNames.join(',') || '无'}) tokens=${tokens}${cost}${t.prompt ? ` 任务="${t.prompt}"` : ''}`
}

/** 整段会话的自我复盘指令（作为 /analyze followup 的 content）。 */
function buildSessionReviewPrompt(overview: TurnOverview[]): string {
  const lines: string[] = []
  lines.push('请对本会话做一次自我复盘。以下是本会话各轮次的真实运行数据（由会话日志折叠，含费用估算、口径与 dsh-billing 一致）：')
  lines.push('')
  for (const t of overview) lines.push(overviewLine(t))
  lines.push('')
  lines.push('请基于这些数据，结合你在会话里实际做过的事情，输出复盘结论，包含：')
  lines.push('1）整体概览：共几轮、总 token 与费用消耗特征（有无某轮异常偏高、缓存命中率过低导致的输入浪费、串行了不该做的事）。')
  lines.push('2）逐轮复盘：每一轮你采用了什么路径，哪里走了弯路——例如不必要的工具调用、反复试错、先斩后奏、')
  lines.push('   前置条件未满足就动手、把答案写死而不是先读权威配置等。')
  lines.push('3）可执行的改进/少走弯路方法清单：针对本会话暴露的具体问题，给出下次同类任务应当遵循的具体准则。')
  lines.push('')
  lines.push('如果你需要进一步查某一轮的具体过程（模型当时说了什么、做了什么工具）或精确费用，可调用 self_analyze 工具（scope=turn, turn=<n>）。')
  lines.push('请直接给出复盘正文，不要复述上面的原始数据。')
  return lines.join('\n')
}

// ---- 单轮过程回放（聚焦某轮） ----
interface TurnStep {
  step: number
  assistantText: string
  usage: TokenUsageLike | null
  model: string | null
  toolCallIds: string[]
}
interface TurnTrace {
  turn: number
  status: string
  prompt: string
  steps: TurnStep[]
  tools: { callId: string; name: string; args: string; step: number; error?: string }[]
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  costYuan: number
  found: boolean
}

function replayTurn(session: SessionLike, targetTurn: number): TurnTrace {
  const usageSteps = collectStepUsage(session)
  const trace: TurnTrace = {
    turn: targetTurn, status: '—', prompt: '', steps: [], tools: [],
    inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costYuan: 0, found: false,
  }
  const stepOf = new Map<string, TurnStep>()
  const stepFor = (turn: number, step: number): TurnStep | undefined => {
    if (turn !== targetTurn) return undefined
    trace.found = true
    let s = stepOf.get(String(step))
    if (!s) {
      s = { step, assistantText: '', usage: null, model: null, toolCallIds: [] }
      stepOf.set(String(step), s)
      trace.steps.push(s)
    }
    return s
  }
  for (const event of session.events) {
    const data = event.data
    if (!data) continue
    const turn = toNumber(data.turn, -1)
    switch (event.type) {
      case 'turn/start':
        if (turn === targetTurn) trace.found = true
        break
      case 'turn/end': {
        if (turn !== targetTurn) break
        const reason = data.reason as { kind?: string } | undefined
        trace.status = reason?.kind ?? '—'
        break
      }
      case 'user/message': {
        if (turn !== targetTurn) break
        const message = asMessage(data)
        if (message?.source?.kind === 'user' && trace.prompt === '') {
          trace.prompt = extractText(message?.content)
        }
        break
      }
      case 'step/start':
      case 'step/end':
        stepFor(turn, toNumber(data.step, 0))
        break
      case 'assistant/chunk': {
        const chunk = data.chunk as { type?: string; text?: string } | undefined
        if (chunk?.type === 'text-delta' || chunk?.type === 'reasoning-delta') {
          const s = stepFor(turn, toNumber(data.step, 0))
          if (s && typeof chunk.text === 'string') s.assistantText += chunk.text
        }
        break
      }
      case 'assistant/message': {
        const s = stepFor(turn, toNumber(data.step, 0))
        if (!s) break
        const message = asMessage(data)
        const content = extractText(message?.content)
        if (s.assistantText === '') s.assistantText = content
        const source = message?.source
        if (source?.provider || source?.model) s.model = `${source.provider ?? ''}:${source.model ?? ''}`
        if (!s.usage && data.usage) s.usage = data.usage as TokenUsageLike
        break
      }
      case 'tool/call': {
        if (turn !== targetTurn) break
        const callId = typeof data.callId === 'string' ? data.callId : `#${trace.tools.length + 1}`
        const args = typeof data.arguments === 'string' ? data.arguments : ''
        const step = toNumber(data.step, 0)
        trace.tools.push({ callId, name: String(data.name ?? '?'), args, step })
        stepFor(turn, step)?.toolCallIds.push(callId)
        break
      }
      case 'tool/result': {
        if (turn !== targetTurn) break
        const step = toNumber(data.step, 0)
        const errorObj = data.error as { name?: string } | undefined
        const errorName = errorObj?.name
        if (errorName) {
          const call = [...trace.tools].reverse().find((c) => c.step === step)
          if (call && !call.error) call.error = errorName
        }
        break
      }
      default:
        break
    }
  }
  // 汇总该轮用量与费用
  for (const bucket of usageSteps.values()) {
    if (bucket.turn !== targetTurn || !bucket.usage) continue
    const u = bucket.usage
    trace.inputTokens += toNumber(u.inputTokens)
    trace.cacheReadTokens += toNumber(u.cacheReadTokens)
    trace.outputTokens += toNumber(u.outputTokens)
    trace.costYuan += stepCost(bucket)
  }
  return trace
}

/** 模型可读的单轮过程文本。 */
function renderTurnDetail(trace: TurnTrace, stepChars: number, toolArgsChars: number): string {
  if (!trace.found) {
    return `本会话日志中没有第 ${trace.turn} 轮。请用 scope=overview 查看实际轮次号。`
  }
  const lines: string[] = []
  lines.push(`第 ${trace.turn} 轮 · 状态=${trace.status} · 步骤=${trace.steps.length} · 工具调用=${trace.tools.length} 次`)
  lines.push(`tokens：输入 ${trace.inputTokens.toLocaleString()} + 缓存 ${trace.cacheReadTokens.toLocaleString()} / 输出 ${trace.outputTokens.toLocaleString()}`)
  lines.push(`费用估算：${trace.costYuan > 0 ? fmtYuan(trace.costYuan) : '无记账用量'}`)
  if (trace.prompt) lines.push(`任务提示词：${clip(trace.prompt, 400)}`)
  lines.push('')
  for (const step of trace.steps) {
    lines.push(`—— 步骤 ${step.step}${step.model ? ` [${step.model}]` : ''} ——`)
    if (step.assistantText) lines.push(clip(step.assistantText, stepChars))
    for (const call of trace.tools.filter((c) => c.step === step.step && step.toolCallIds.includes(c.callId))) {
      const bad = call.error ? ' ⚠️(报错)' : ''
      lines.push(`  → ${call.name}${bad} ${clip(call.args.replace(/\s+/g, ' '), toolArgsChars)}`)
    }
    if (!step.assistantText && !trace.tools.some((c) => c.step === step.step)) lines.push('  （本步无文本输出也无工具调用）')
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// 工具 self_analyze：模型自助查证。
// ---------------------------------------------------------------------------
function renderOverviewText(overview: TurnOverview[]): string {
  if (overview.length === 0) return '本会话还没有任何轮次记录。'
  const total = overview.reduce((acc, t) => {
    acc.input += t.inputTokens
    acc.cache += t.cacheReadTokens
    acc.output += t.outputTokens
    acc.cost += t.costYuan
    acc.steps += t.steps
    acc.tools += t.toolCalls
    return acc
  }, { input: 0, cache: 0, output: 0, cost: 0, steps: 0, tools: 0 })
  const lines: string[] = []
  lines.push(`🔍 会话自我分析 · ${overview.length} 轮 · 累计输入 ${total.input.toLocaleString()}+缓存 ${total.cache.toLocaleString()} / 输出 ${total.output.toLocaleString()} · ${total.steps} 步 · ${total.tools} 次工具`)
  lines.push(`累计费用估算：${fmtYuan(total.cost)}${overview.some(t => t.turn === 0 && t.steps === 0) ? '（含空轮）' : ''}`)
  lines.push('')
  for (const t of overview) lines.push(overviewLine(t))
  lines.push('')
  lines.push('要查某一轮的具体过程，调用本工具 scope=turn 并指定 turn=<n>。')
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// 命令注册：/analyze 触发模型自我分析回合。
// ---------------------------------------------------------------------------
export function apply(ctx: HostContext, config: Config): void {
  const previewChars = Math.max(0, config.promptPreviewChars)
  const stepChars = Math.max(0, config.stepPreviewChars)
  const toolArgsChars = Math.max(0, config.toolArgsPreviewChars)

  // ---- 单价在线同步：内置默认 ← 官方价格页（不依赖 dsh-billing） ----
  const syncCfg = config.priceSync && typeof config.priceSync === 'object' ? config.priceSync : {}
  const sync = { enabled: true, url: PRICE_SYNC_URL, intervalMs: 12 * 60 * 60 * 1000, timeoutMs: 15_000, ...syncCfg }
  async function runSync(): Promise<boolean> {
    try {
      const controller = new AbortController()
      const guard = setTimeout(() => controller.abort(new Error('价格同步超时')), sync.timeoutMs)
      const response = await fetch(sync.url, { signal: controller.signal })
      clearTimeout(guard)
      if (!response.ok) throw new Error(`价格页返回 HTTP ${response.status}`)
      const parsed = parsePricingHtml(await response.text())
      if (!parsed) throw new Error('价格页解析不到任何模型价格')
      ACTIVE_PRICING = parsed
      ctx.logger?.info?.('@dsh-external/dsh-self-analyze: 官方单价已同步（%d 个模型）', Object.keys(parsed).length)
      return true
    } catch (error) {
      ctx.logger?.warn?.('@dsh-external/dsh-self-analyze: 官方单价同步失败，继续使用内置默认：%s', error instanceof Error ? error.message : String(error))
      return false
    }
  }
  if (sync.enabled) {
    let retryDelay = 60 * 1000
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = (delay: number): void => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        void runSync().then((ok) => {
          retryDelay = ok ? 60 * 1000 : Math.min(retryDelay * 2, 30 * 60 * 1000)
          schedule(ok ? sync.intervalMs : retryDelay)
        })
      }, delay)
    }
    void runSync().then((ok) => schedule(ok ? sync.intervalMs : retryDelay))
    ctx.effect(() => () => { if (timer) clearTimeout(timer) })
  }

  // ---- 工具：self_analyze（模型自助查证）----
  ctx.effect(() => ctx.tools.register({
    name: 'self_analyze',
    description: '会话自我分析：读取本会话各轮次 token 消耗与费用总览（scope=overview），或某一轮的完整过程与精确费用（scope=turn, turn=<n>）。用于模型在复盘/自查时按需查证', 
    parameters: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['overview', 'turn'],
          description: 'overview=各轮总览；turn=某轮过程明细',
        },
        turn: {
          type: 'number',
          description: 'scope=turn 时必填：要展开的轮次号',
        },
      },
      required: ['scope'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    execute(args, exec) {
      // 参数可能被包装在 { args: {...} } 信封里（本会话工具路由的入参形状），
      // 直接解析两种形态以保证无论模型如何传递都能读到 scope/turn。
      const rawRoot = typeof args === 'object' && args !== null
        ? args as Record<string, unknown>
        : {}
      const nested = typeof rawRoot.args === 'object' && rawRoot.args !== null ? rawRoot.args as Record<string, unknown> : undefined
      const scope = nested ? nested.scope : rawRoot.scope
      if (scope !== 'overview' && scope !== 'turn') {
        return 'scope 必须是 overview 或 turn。'
      }
      const rawTurn = nested ? nested.turn : rawRoot.turn
      const session = exec.agent?.session as SessionLike | undefined
      if (!session || !Array.isArray(session.events)) {
        return '当前调用没有关联会话，无法分析。'
      }
      if (scope === 'overview') {
        return renderOverviewText(buildOverview(session, previewChars))
      }
      const turn = typeof rawTurn === 'number' && Number.isFinite(rawTurn) ? rawTurn : NaN
      if (Number.isNaN(turn)) {
        return 'scope=turn 时必须提供 turn=<n>。'
      }
      return renderTurnDetail(replayTurn(session, turn), stepChars, toolArgsChars)
    },
  }), '@dsh-external/dsh-self-analyze: tool self_analyze')

  // ---- 命令：/analyze（极简触发，强制模型用 self_analyze 取数再总结）----
  // 不塞大提示词。命令只注入一句简短指令并唤醒一轮模型回合；同时在该 agent 的
  // scoped ctx 上 tools.restrict({ allow: ['self_analyze'] })——让这一轮里模型只有
  // self_analyze 这一个工具可调，逼它必须调工具读数据，而不是凭感觉空总结。
  // 复盘回合结束后（whenIdle）自动解除限制。
  ctx.effect(() => ctx.commands.register({
    name: 'analyze',
    description: '触发 AI 对本会话做自我复盘。命令强制本轮可用工具仅剩 self_analyze，AI 必须先调用它读取各轮真实 token/费用/过程，再输出复盘结论',
    input: { hint: '[轮次号] 缺省=整段会话复盘；填 n 聚焦第 n 轮' },
    handler: ({ agent, rawInput }) => {
      try {
        if (!agent) {
          return { kind: 'error', text: '当前没有关联会话，无法触发自我分析。' }
        }
        const scopedCtx = agent.ctx
        let lift: (() => void) | undefined
        if (scopedCtx && typeof scopedCtx.tools?.restrict === 'function') {
          try {
            lift = scopedCtx.tools.restrict({ allow: ['self_analyze'] })
          } catch (restrictError) {
            ctx.logger?.warn?.(`@dsh-external/dsh-self-analyze: restrict failed: ${restrictError instanceof Error ? restrictError.message : String(restrictError)}`)
            lift = undefined
          }
        }

        const arg = rawInput.trim()
        const n = /^\d+$/.test(arg) ? Number(arg) : NaN
        const content = !Number.isNaN(n)
          ? `<self_review>
请对第 ${n} 轮做一次聚焦自我复盘。
本轮只能调用 self_analyze 工具。请先调用 self_analyze（scope=turn, turn=${n}）读取该轮的真实过程与 token/费用，再基于其中暴露的弯路输出复盘结论：消耗在哪、走了哪些弯路、若重来的更优路径、以及一条可复用准则。
直接输出复盘正文。</self_review>`
          : `<self_review>
请对本会话做一次自我复盘。
本轮只能调用 self_analyze 工具。请先调用 self_analyze（scope=overview）读取各轮次的真实 token 消耗、费用与过程概览；若发现某轮明显偏高，再调用 self_analyze（scope=turn, turn=<n>）展开细看。
然后输出：1) 整体概览消耗特征 2) 逐轮复盘哪些弯路 3) 可执行的少走弯路方法清单。
直接输出复盘正文，不要凭记忆臆测数据。</self_review>`
        agent.followup(createUserMessage({ content: [{ type: 'text', text: content }], source: { kind: 'user' } }))

        // 复盘回合结束后解除工具限制：whenIdle 提前解绑，timer 作为兜底（<15 行数据、一两轮工具调用，
        // 复盘通常在约 30s 内结束）；cleanup 幂等，避免重复解绑或限制残留。
        if (lift) {
          const cleanup = (): void => { if (lift) { lift(); lift = undefined } }
          let timed = false
          if (typeof agent.whenIdle === 'function') {
            agent.whenIdle().then(() => { timed = true; cleanup() }, () => { timed = true; cleanup() })
          }
          ctx.setTimeout(() => { if (!timed) cleanup() }, 120_000)
        }
        return { kind: 'success', text: Number.isNaN(n) ? '已触发整段会话自我复盘（本轮仅暴露 self_analyze 工具，AI 将先读数据再总结）…' : `已触发第 ${n} 轮聚焦复盘（本轮仅暴露 self_analyze 工具，AI 将先读该轮过程再总结）…` }
      } catch (error) {
        return { kind: 'error', text: `触发自我分析失败：${error instanceof Error ? error.message : String(error)}` }
      }
    },
  }), '@dsh-external/dsh-self-analyze: /analyze')
}
