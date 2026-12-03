import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type { ParsedSessionStats } from './types'

const MIN_WINDOW_MS = 300
const DEFAULT_CONTEXT_WINDOW = 200_000
const MODEL_1M_WINDOW = 1_000_000

const NON_PROMPT_PREFIXES = [
  '[Request interrupted by user',
  '<command-name>',
  '<local-command-',
  '<bash-input>',
  '<bash-stdout>',
  '<bash-stderr>'
]

function extractUserText(rec: Record<string, unknown>): { text: string; hasImage: boolean; hasToolResult: boolean } {
  const msg = rec.message as { role?: unknown; content?: unknown } | undefined
  if (!msg || msg.role !== 'user') return { text: '', hasImage: false, hasToolResult: false }
  let text = ''
  let hasImage = false
  let hasToolResult = rec.toolUseResult !== undefined
  if (typeof msg.content === 'string') {
    text = msg.content.trim()
  } else if (Array.isArray(msg.content)) {
    const textParts: string[] = []
    for (const block of msg.content) {
      if (!block || typeof block !== 'object') continue
      const b = block as { type?: unknown; text?: unknown }
      if (b.type === 'text' && typeof b.text === 'string') textParts.push(b.text)
      else if (b.type === 'image') hasImage = true
      else if (b.type === 'tool_result') hasToolResult = true
    }
    text = textParts.join('\n').trim()
  }
  return { text, hasImage, hasToolResult }
}

type ClaudeUsage = {
  input_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  output_tokens?: number
}

type ClaudeAssistantStep = {
  requestId: string
  requestRef?: string
  firstTs: number | null
  lastTs: number | null
  firstBlockStreamMs: number
  totalBlockStreamMs: number
  model: string | null
  stopReason: string | null
  usage: ClaudeUsage
  isSidechain: boolean
  isSynthetic: boolean
  turnIndex: number
}

type ClaudeTurnInfo = {
  startedAt: number | null
  lastActivityTs: number | null
  endedAt: number | null
  completed: boolean
  hasModelWork: boolean
  explicitDurationMs: number | null
}

export type ClaudeSettingsConfig = {
  autoCompactWindow: number | null
  modelAutoCompact: Record<string, number>
  envAutoCompactWindow: number | null
  envMaxContextTokens: number | null
}

let cachedSettingsMtime = -1
let cachedSettings: ClaudeSettingsConfig = {
  autoCompactWindow: null,
  modelAutoCompact: {},
  envAutoCompactWindow: null,
  envMaxContextTokens: null
}

function positive(val: unknown): number | null {
  const n = Number(val)
  return Number.isFinite(n) && n > 0 ? n : null
}

export function readClaudeSettings(homeDir = os.homedir()): ClaudeSettingsConfig {
  const settingsPath = path.join(homeDir, '.claude', 'settings.json')
  try {
    const stat = fs.statSync(settingsPath)
    if (stat.mtimeMs !== cachedSettingsMtime) {
      cachedSettingsMtime = stat.mtimeMs
      const raw = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as {
        autoCompactWindow?: unknown
        modelSettings?: Record<string, { autoCompactWindow?: unknown }>
        env?: Record<string, unknown>
      }
      const modelAutoCompact: Record<string, number> = {}
      if (raw.modelSettings && typeof raw.modelSettings === 'object') {
        for (const [k, v] of Object.entries(raw.modelSettings)) {
          const w = positive(v?.autoCompactWindow)
          if (w !== null) modelAutoCompact[k] = w
        }
      }
      cachedSettings = {
        autoCompactWindow: positive(raw.autoCompactWindow),
        modelAutoCompact,
        envAutoCompactWindow: positive(raw.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW),
        envMaxContextTokens: positive(raw.env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS)
      }
    }
    return cachedSettings
  } catch {
    return {
      autoCompactWindow: null,
      modelAutoCompact: {},
      envAutoCompactWindow: null,
      envMaxContextTokens: null
    }
  }
}

export function resolveClaudeContextWindow(
  model: string | null,
  settings: ClaudeSettingsConfig,
  maxObservedContext = 0
): number {
  const effectiveModel = model ?? ''
  const baseModel = effectiveModel.replace(/\[1m\]$/i, '')
  const has1MSuffix = /\[1m\]$/i.test(effectiveModel)
  const isKnown1M =
    has1MSuffix ||
    /claude-(?:opus|sonnet)-(?:4-[56]|5)/.test(effectiveModel.toLowerCase()) ||
    maxObservedContext > DEFAULT_CONTEXT_WINDOW

  const envMax = positive(process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS) ?? settings.envMaxContextTokens
  const modelWindow = isKnown1M
    ? MODEL_1M_WINDOW
    : envMax !== null && envMax > DEFAULT_CONTEXT_WINDOW
      ? envMax
      : DEFAULT_CONTEXT_WINDOW

  const configuredCompact =
    positive(process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) ??
    settings.envAutoCompactWindow ??
    (baseModel ? settings.modelAutoCompact[baseModel] : undefined) ??
    (effectiveModel ? settings.modelAutoCompact[effectiveModel] : undefined) ??
    settings.autoCompactWindow

  if (configuredCompact !== null && configuredCompact !== undefined && configuredCompact > 0) {
    return configuredCompact < modelWindow ? configuredCompact : modelWindow
  }
  return modelWindow
}

function parseTs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string' || !value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function classifyUserRecord(
  rec: Record<string, unknown>
): 'prompt' | 'interrupt' | 'tool_result' | 'ignore' {
  if (rec.isSidechain === true) return 'ignore'
  if (rec.isMeta === true || rec.isCompactSummary === true) return 'ignore'
  const { text, hasImage, hasToolResult } = extractUserText(rec)
  if (text.startsWith('[Request interrupted by user')) return 'interrupt'
  if (hasToolResult) return 'tool_result'
  if (!text && !hasImage) return 'ignore'
  if (NON_PROMPT_PREFIXES.some((prefix) => text.startsWith(prefix))) return 'ignore'
  return 'prompt'
}

export type ClaudeParseState = {
  lineSeq: number
  apiRequests: Map<string, number>
  stepsByRequestId: Map<string, ClaudeAssistantStep>
  stepOrder: string[]
  turns: ClaudeTurnInfo[]
  startedAt: number | null
  updatedAt: number
  cwd: string | null
  costUsd: number | null
  assistantAfterCostState: boolean
  isThirdParty: boolean
  explicitContextTokens: number | null
  maxObservedContext: number
}

export function createClaudeState(): ClaudeParseState {
  return {
    lineSeq: 0,
    apiRequests: new Map(),
    stepsByRequestId: new Map(),
    stepOrder: [],
    turns: [],
    startedAt: null,
    updatedAt: 0,
    cwd: null,
    costUsd: null,
    assistantAfterCostState: false,
    isThirdParty: false,
    explicitContextTokens: null,
    maxObservedContext: 0
  }
}

function closeOpenTurnIfAny(state: ClaudeParseState): void {
  const idx = state.turns.length - 1
  if (idx < 0) return
  const t = state.turns[idx]
  if (t.completed) return
  if (!t.hasModelWork) {
    state.turns.pop()
    return
  }
  t.completed = true
  t.endedAt = t.lastActivityTs ?? t.startedAt
}

export function feedClaudeLines(state: ClaudeParseState, lines: string[]): void {
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    state.lineSeq++
    let rec: Record<string, unknown>
    try {
      rec = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }

    if (rec.entrypoint === 'claude-desktop-3p') {
      state.isThirdParty = true
    }

    const ts = parseTs(rec.timestamp)
    if (ts !== null) {
      if (state.startedAt === null || ts < state.startedAt) state.startedAt = ts
      if (ts > state.updatedAt) state.updatedAt = ts
    }
    if (typeof rec.cwd === 'string' && rec.cwd) state.cwd = rec.cwd

    const recType = rec.type
    if (recType === 'cost-state') {
      const unknownCost = rec.hasUnknownModelCost === true
      if (!state.isThirdParty && !unknownCost && typeof rec.totalCostUSD === 'number' && rec.totalCostUSD > 0) {
        state.costUsd = rec.totalCostUSD
        state.assistantAfterCostState = false
      } else {
        state.costUsd = null
      }
      if (typeof rec.startTime === 'number' && Number.isFinite(rec.startTime)) {
        if (state.startedAt === null || rec.startTime < state.startedAt) state.startedAt = rec.startTime
      }
      continue
    }

    if (recType === 'api-request') {
      const id = typeof rec.id === 'string' ? rec.id : null
      if (id && ts !== null) state.apiRequests.set(id, ts)
      let current = state.turns[state.turns.length - 1]
      if (!current || current.completed) {
        current = {
          startedAt: ts,
          lastActivityTs: ts,
          endedAt: null,
          completed: false,
          hasModelWork: true,
          explicitDurationMs: null
        }
        state.turns.push(current)
      } else {
        current.hasModelWork = true
        if (ts !== null) current.lastActivityTs = ts
      }
      continue
    }

    if (recType === 'user') {
      const kind = classifyUserRecord(rec)
      if (kind === 'prompt') {
        closeOpenTurnIfAny(state)
        state.turns.push({
          startedAt: ts,
          lastActivityTs: ts,
          endedAt: null,
          completed: false,
          hasModelWork: false,
          explicitDurationMs: null
        })
      } else if (kind === 'interrupt') {
        const current = state.turns[state.turns.length - 1]
        if (current && !current.completed) {
          if (ts !== null) current.lastActivityTs = ts
          closeOpenTurnIfAny(state)
        }
      } else if (kind === 'tool_result' && ts !== null) {
        const current = state.turns[state.turns.length - 1]
        if (current && !current.completed) current.lastActivityTs = ts
      }
      continue
    }

    if (recType === 'system') {
      const sub = rec.subtype
      if (sub === 'compact_boundary') {
        const metaObj = rec.compactMetadata as { postTokens?: unknown } | undefined
        const post = positive(metaObj?.postTokens)
        if (post !== null) state.explicitContextTokens = post
      } else if (sub === 'stop_hook_summary' || sub === 'api_error') {
        const current = state.turns[state.turns.length - 1]
        if (current) {
          if (ts !== null) current.lastActivityTs = ts
          if (current.hasModelWork) {
            current.completed = true
            current.endedAt = ts ?? current.lastActivityTs
          }
        }
      } else if (sub === 'turn_duration') {
        const current = state.turns[state.turns.length - 1]
        if (current) {
          if (ts !== null) current.lastActivityTs = ts
          if (current.hasModelWork) {
            current.completed = true
            current.endedAt = ts ?? current.lastActivityTs
            if (typeof rec.durationMs === 'number' && Number.isFinite(rec.durationMs) && rec.durationMs >= 0) {
              current.explicitDurationMs = rec.durationMs
            }
          }
        }
      }
      continue
    }

    if (recType === 'assistant') {
      const msg = (rec.message as { id?: unknown; model?: unknown; usage?: ClaudeUsage; stop_reason?: unknown } | undefined) ?? {}
      const rawModel =
        typeof rec.requestedModel === 'string' && rec.requestedModel && rec.requestedModel !== '<synthetic>'
          ? rec.requestedModel
          : typeof msg.model === 'string' && msg.model && msg.model !== '<synthetic>'
            ? msg.model
            : null
      const isSynthetic = msg.model === '<synthetic>'
      const isSidechain = rec.isSidechain === true

      if (!isSidechain && !isSynthetic) {
        state.assistantAfterCostState = true
      }

      if (!isSidechain) {
        let current = state.turns[state.turns.length - 1]
        if (!current || current.completed) {
          current = {
            startedAt: ts,
            lastActivityTs: ts,
            endedAt: null,
            completed: false,
            hasModelWork: !isSynthetic,
            explicitDurationMs: null
          }
          state.turns.push(current)
        } else {
          if (!isSynthetic) current.hasModelWork = true
          if (ts !== null) current.lastActivityTs = ts
        }
      }

      const turnIndex = Math.max(0, state.turns.length - 1)
      const reqId =
        typeof rec.requestId === 'string' && rec.requestId
          ? rec.requestId
          : typeof msg.id === 'string' && msg.id
            ? msg.id
            : typeof rec.requestRef === 'string' && rec.requestRef
              ? rec.requestRef
              : `line-${state.lineSeq}`

      const thinkMs =
        typeof rec.thinkingDurationMs === 'number' && Number.isFinite(rec.thinkingDurationMs)
          ? rec.thinkingDurationMs
          : 0
      const toolMs =
        typeof rec.toolInputStreamMs === 'number' && Number.isFinite(rec.toolInputStreamMs)
          ? rec.toolInputStreamMs
          : 0
      const blockStreamMs = thinkMs + toolMs

      let step = state.stepsByRequestId.get(reqId)
      if (!step) {
        step = {
          requestId: reqId,
          requestRef: typeof rec.requestRef === 'string' ? rec.requestRef : undefined,
          firstTs: ts,
          lastTs: ts,
          firstBlockStreamMs: blockStreamMs,
          totalBlockStreamMs: blockStreamMs,
          model: rawModel,
          stopReason: typeof msg.stop_reason === 'string' ? msg.stop_reason : null,
          usage: msg.usage ?? {},
          isSidechain,
          isSynthetic,
          turnIndex
        }
        state.stepsByRequestId.set(reqId, step)
        state.stepOrder.push(reqId)
      } else {
        if (ts !== null) {
          if (step.firstTs === null || ts < step.firstTs) {
            step.firstTs = ts
            step.firstBlockStreamMs = blockStreamMs
          }
          if (step.lastTs === null || ts > step.lastTs) step.lastTs = ts
        }
        step.totalBlockStreamMs += blockStreamMs
        if (rawModel) step.model = rawModel
        if (typeof msg.stop_reason === 'string') step.stopReason = msg.stop_reason
        if (msg.usage) step.usage = msg.usage
        if (!isSynthetic) step.isSynthetic = false
      }

      if (step.usage) {
        const ctx =
          (step.usage.input_tokens ?? 0) +
          (step.usage.cache_read_input_tokens ?? 0) +
          (step.usage.cache_creation_input_tokens ?? 0)
        if (!isSidechain && ctx > 0) {
          state.explicitContextTokens = ctx
          if (ctx > state.maxObservedContext) state.maxObservedContext = ctx
        }
      }

      if (!isSidechain) {
        const current = state.turns[state.turns.length - 1]
        if (current) {
          if (current.startedAt === null && ts !== null) current.startedAt = ts
          if (
            step.stopReason === 'end_turn' ||
            step.stopReason === 'stop_sequence' ||
            step.stopReason === 'max_tokens'
          ) {
            current.completed = true
            current.endedAt = ts ?? current.lastActivityTs
          }
        }
      }
    }
  }
}

export function finalizeClaudeState(
  state: ClaudeParseState,
  meta: {
    sessionId: string
    filePath: string
    mtimeMs: number
    settings?: ClaudeSettingsConfig
  }
): ParsedSessionStats {
  let inputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let outputTokens = 0
  let latestModel: string | null = null

  const turnPerf = new Map<number, { output: number; genMs: number; ttftMs: number | null }>()

  for (const reqId of state.stepOrder) {
    const step = state.stepsByRequestId.get(reqId)!
    const u = step.usage
    const inTok = u.input_tokens ?? 0
    const crTok = u.cache_read_input_tokens ?? 0
    const cwTok = u.cache_creation_input_tokens ?? 0
    const outTok = u.output_tokens ?? 0

    const isDuplicateToolStep = inTok === 0 && cwTok === 0 && outTok === 0 && step.stopReason === 'tool_use'
    if (isDuplicateToolStep) continue

    inputTokens += inTok
    cacheReadTokens += crTok
    cacheWriteTokens += cwTok
    outputTokens += outTok

    if (step.isSidechain || step.isSynthetic) continue
    if (step.model) latestModel = step.model

    const apiReqTs = step.requestRef ? state.apiRequests.get(step.requestRef) : undefined
    let stepTtft: number | null = null
    let genMs = 0

    if (step.firstBlockStreamMs > 0 && step.firstTs !== null && step.lastTs !== null) {
      const streamStartTs = step.firstTs - step.firstBlockStreamMs
      if (apiReqTs !== undefined && streamStartTs >= apiReqTs) {
        stepTtft = streamStartTs - apiReqTs
      }
      genMs = Math.max(step.totalBlockStreamMs, step.lastTs - streamStartTs)
    } else if (apiReqTs !== undefined && step.lastTs !== null && step.lastTs > apiReqTs) {
      genMs = Math.max(step.totalBlockStreamMs, step.lastTs - apiReqTs)
    } else if (step.totalBlockStreamMs > 0) {
      genMs = step.totalBlockStreamMs
    } else if (step.firstTs !== null && step.lastTs !== null && step.lastTs > step.firstTs) {
      genMs = step.lastTs - step.firstTs
    }

    const acc = turnPerf.get(step.turnIndex) ?? { output: 0, genMs: 0, ttftMs: null }
    if (stepTtft !== null) acc.ttftMs = stepTtft
    if (outTok > 0 && genMs >= MIN_WINDOW_MS) {
      acc.output += outTok
      acc.genMs += genMs
    }
    turnPerf.set(step.turnIndex, acc)
  }

  let totalTurnMs = 0
  let lastCompletedTurnMs: number | null = null
  let lastCompletedTps: number | null = null
  let lastCompletedTtftMs: number | null = null

  for (let i = 0; i < state.turns.length; i++) {
    const t = state.turns[i]
    if (!t.hasModelWork) continue
    if (t.completed) {
      const dur =
        t.explicitDurationMs !== null
          ? t.explicitDurationMs
          : t.startedAt !== null && t.endedAt !== null && t.endedAt >= t.startedAt
            ? t.endedAt - t.startedAt
            : null
      if (dur !== null) {
        totalTurnMs += dur
        lastCompletedTurnMs = dur
      }
      const perf = turnPerf.get(i)
      if (perf && perf.genMs >= MIN_WINDOW_MS && perf.output > 0) {
        lastCompletedTps = perf.output / (perf.genMs / 1000)
      }
      if (perf && perf.ttftMs !== null) {
        lastCompletedTtftMs = perf.ttftMs
      }
    }
  }

  const lastTurnIdx = state.turns.length - 1
  const lastTurn = lastTurnIdx >= 0 ? state.turns[lastTurnIdx] : null
  const isOpen = lastTurn !== null && !lastTurn.completed
  const activePerf = lastTurnIdx >= 0 ? turnPerf.get(lastTurnIdx) : undefined
  const activeTurnTps =
    activePerf && activePerf.genMs >= MIN_WINDOW_MS && activePerf.output > 0
      ? activePerf.output / (activePerf.genMs / 1000)
      : null

  const frozenOpenTurnMs =
    isOpen && lastTurn.startedAt !== null && lastTurn.lastActivityTs !== null && lastTurn.lastActivityTs >= lastTurn.startedAt
      ? lastTurn.lastActivityTs - lastTurn.startedAt
      : null

  const settings = meta.settings ?? readClaudeSettings()
  const contextWindow = resolveClaudeContextWindow(latestModel, settings, state.maxObservedContext)

  const effectiveCost =
    state.isThirdParty || state.assistantAfterCostState || state.costUsd === null || state.costUsd <= 0
      ? null
      : state.costUsd

  return {
    agent: 'claude',
    sessionId: meta.sessionId,
    filePath: meta.filePath,
    model: latestModel,
    cwd: state.cwd,
    startedAt: state.startedAt,
    updatedAt: Math.max(state.updatedAt, meta.mtimeMs),
    streaming: isOpen,
    tps: isOpen ? activeTurnTps : (lastCompletedTps ?? activeTurnTps),
    turnTps: lastCompletedTps ?? activeTurnTps,
    ttftMs: isOpen ? (activePerf?.ttftMs ?? null) : (lastCompletedTtftMs ?? activePerf?.ttftMs ?? null),
    activeTurnStartedAt: isOpen ? lastTurn.startedAt : null,
    lastActivityAt: lastTurn?.lastActivityTs ?? (state.updatedAt || null),
    turnMs: isOpen ? frozenOpenTurnMs : lastCompletedTurnMs,
    totalTurnMs,
    contextTokens: state.explicitContextTokens,
    contextWindow,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    costUsd: effectiveCost,
    note: '仅主会话'
  }
}

export function parseClaudeTranscript(
  content: string,
  meta: {
    sessionId: string
    filePath: string
    mtimeMs: number
    autoCompactWindow?: number | null
    settings?: ClaudeSettingsConfig
  }
): ParsedSessionStats {
  const state = createClaudeState()
  feedClaudeLines(state, content.split('\n'))
  const settings =
    meta.settings ??
    (meta.autoCompactWindow !== undefined
      ? {
          autoCompactWindow: meta.autoCompactWindow,
          modelAutoCompact: {},
          envAutoCompactWindow: null,
          envMaxContextTokens: null
        }
      : readClaudeSettings())
  return finalizeClaudeState(state, { ...meta, settings })
}
