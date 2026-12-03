import type { ParsedSessionStats } from './types'

const MIN_WINDOW_MS = 1000
const DEFAULT_AGY_WINDOW = 1_000_000
const CLAUDE_MODEL_WINDOW = 200_000

function parseTs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string' || !value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function resolveAgyContextWindow(model: string | null): number {
  if (!model) return DEFAULT_AGY_WINDOW
  const lower = model.toLowerCase()
  if (lower.includes('claude') && !lower.includes('1m')) return CLAUDE_MODEL_WINDOW
  return DEFAULT_AGY_WINDOW
}

type AgyStepRecord = {
  stepIndex: number
  type: string
  status: string | null
  ts: number | null
  model: string | null
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  hasToolCalls: boolean
}

export type AgyParseState = {
  byStepIndex: Map<number, AgyStepRecord>
  order: number[]
  fallbackIndex: number
  /** stepIndex -> worker 观测到该最终步骤写盘完成时的精确时间 */
  observedEndByStep: Map<number, number>
}

export function createAgyState(): AgyParseState {
  return {
    byStepIndex: new Map(),
    order: [],
    fallbackIndex: 0,
    observedEndByStep: new Map()
  }
}

export function feedAgyLines(state: AgyParseState, lines: string[]): void {
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    let rec: Record<string, unknown>
    try {
      rec = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    const idx = typeof rec.step_index === 'number' ? rec.step_index : state.fallbackIndex++
    const step: AgyStepRecord = {
      stepIndex: idx,
      type: typeof rec.type === 'string' ? rec.type : 'GENERIC',
      status: typeof rec.status === 'string' ? rec.status : null,
      ts: parseTs(rec.created_at),
      model: typeof rec.model === 'string' ? rec.model : null,
      inputTokens: typeof rec.input_tokens === 'number' ? rec.input_tokens : 0,
      cacheReadTokens: typeof rec.cache_read_tokens === 'number' ? rec.cache_read_tokens : 0,
      outputTokens: typeof rec.output_tokens === 'number' ? rec.output_tokens : 0,
      hasToolCalls: Array.isArray(rec.tool_calls) && rec.tool_calls.length > 0
    }
    if (!state.byStepIndex.has(idx)) state.order.push(idx)
    state.byStepIndex.set(idx, step)
  }
}

export function finalizeAgyState(
  state: AgyParseState,
  meta: {
    sessionId: string
    filePath: string
    mtimeMs: number
    cwd?: string | null
    liveSettled?: boolean
  }
): ParsedSessionStats {
  let startedAt: number | null = null
  let updatedAt = meta.mtimeMs
  let model: string | null = null
  let inputTokens = 0
  let cacheReadTokens = 0
  let outputTokens = 0
  let latestContextTokens: number | null = null

  type TurnAcc = {
    startedAt: number | null
    lastActivityTs: number | null
    endedAt: number | null
    completed: boolean
    genOutput: number
    genMs: number
    pendingFinalStep: { stepIndex: number; ts: number; outputTokens: number } | null
  }
  const turns: TurnAcc[] = []
  let currentTurn: TurnAcc | null = null
  let lastType: string | null = null
  let lastStatus: string | null = null
  let observedAvgTpsSumOut = 0
  let observedAvgTpsSumMs = 0

  for (let i = 0; i < state.order.length; i++) {
    const step = state.byStepIndex.get(state.order[i])!
    if (step.ts !== null) {
      if (startedAt === null || step.ts < startedAt) startedAt = step.ts
      if (step.ts > updatedAt) updatedAt = step.ts
    }
    lastType = step.type
    lastStatus = step.status

    if (step.type === 'USER_INPUT') {
      if (currentTurn && !currentTurn.completed) {
        currentTurn.completed = true
        currentTurn.endedAt ??= currentTurn.lastActivityTs ?? currentTurn.startedAt
      }
      currentTurn = {
        startedAt: step.ts,
        lastActivityTs: step.ts,
        endedAt: null,
        completed: false,
        genOutput: 0,
        genMs: 0,
        pendingFinalStep: null
      }
      turns.push(currentTurn)
      continue
    }

    if (step.type === 'PLANNER_RESPONSE') {
      if (!currentTurn) {
        currentTurn = {
          startedAt: step.ts,
          lastActivityTs: step.ts,
          endedAt: null,
          completed: false,
          genOutput: 0,
          genMs: 0,
          pendingFinalStep: null
        }
        turns.push(currentTurn)
      }
      if (step.ts !== null) currentTurn.lastActivityTs = step.ts
      if (step.model) model = step.model
      inputTokens += step.inputTokens
      cacheReadTokens += step.cacheReadTokens
      outputTokens += step.outputTokens

      const ctx = step.inputTokens + step.cacheReadTokens
      if (ctx > 0) latestContextTokens = ctx

      const nextStep = i + 1 < state.order.length ? state.byStepIndex.get(state.order[i + 1]) : undefined
      let endTs: number | null = null

      if (nextStep && nextStep.type !== 'USER_INPUT' && nextStep.ts !== null) {
        endTs = nextStep.ts
      } else if (state.observedEndByStep.has(step.stepIndex)) {
        endTs = state.observedEndByStep.get(step.stepIndex)!
      } else if (
        i === state.order.length - 1 &&
        meta.liveSettled === true &&
        step.ts !== null &&
        meta.mtimeMs > step.ts &&
        meta.mtimeMs - step.ts < 120_000
      ) {
        state.observedEndByStep.set(step.stepIndex, meta.mtimeMs)
        endTs = meta.mtimeMs
      }

      if (step.ts !== null && endTs !== null && endTs - step.ts >= MIN_WINDOW_MS && step.outputTokens > 0) {
        const dt = endTs - step.ts
        currentTurn.genOutput += step.outputTokens
        currentTurn.genMs += dt
        observedAvgTpsSumOut += step.outputTokens
        observedAvgTpsSumMs += dt
      } else if (step.ts !== null && endTs === null && step.outputTokens > 0) {
        currentTurn.pendingFinalStep = {
          stepIndex: step.stepIndex,
          ts: step.ts,
          outputTokens: step.outputTokens
        }
      }

      if (!step.hasToolCalls && step.status === 'DONE') {
        currentTurn.completed = true
        currentTurn.endedAt = endTs ?? step.ts
      }
      continue
    }

    if (currentTurn && step.ts !== null) {
      currentTurn.lastActivityTs = step.ts
    }
  }

  // 对没有记录结束时间的历史最终回答步，用会话实测均速估算其生成耗时以补齐本轮耗时与均速
  const fallbackTps =
    observedAvgTpsSumMs >= MIN_WINDOW_MS && observedAvgTpsSumOut > 0
      ? observedAvgTpsSumOut / (observedAvgTpsSumMs / 1000)
      : null
  let usedEstimate = false

  let totalTurnMs = 0
  let lastCompletedTurnMs: number | null = null
  let lastCompletedTps: number | null = null

  for (const t of turns) {
    if (!t.completed) continue
    let dur = t.startedAt !== null && t.endedAt !== null && t.endedAt >= t.startedAt ? t.endedAt - t.startedAt : null
    if (t.pendingFinalStep && fallbackTps !== null && fallbackTps > 0) {
      const estMs = Math.min(120_000, Math.max(MIN_WINDOW_MS, (t.pendingFinalStep.outputTokens / fallbackTps) * 1000))
      t.genOutput += t.pendingFinalStep.outputTokens
      t.genMs += estMs
      const estEnd = t.pendingFinalStep.ts + estMs
      if (t.startedAt !== null && estEnd >= t.startedAt) {
        dur = estEnd - t.startedAt
      }
      usedEstimate = true
    }
    if (dur !== null) {
      totalTurnMs += dur
      lastCompletedTurnMs = dur
    }
    if (t.genMs >= MIN_WINDOW_MS && t.genOutput > 0) {
      lastCompletedTps = t.genOutput / (t.genMs / 1000)
    }
  }

  const latestTurn = turns.length > 0 ? turns[turns.length - 1] : null
  const isOpen =
    latestTurn !== null &&
    !latestTurn.completed &&
    (lastType === 'USER_INPUT' || lastType === 'GENERIC' || lastStatus === 'RUNNING')

  const activeTps =
    isOpen && latestTurn!.genMs >= MIN_WINDOW_MS && latestTurn!.genOutput > 0
      ? latestTurn!.genOutput / (latestTurn!.genMs / 1000)
      : null

  const frozenOpenTurnMs =
    isOpen &&
    latestTurn!.startedAt !== null &&
    latestTurn!.lastActivityTs !== null &&
    latestTurn!.lastActivityTs >= latestTurn!.startedAt
      ? latestTurn!.lastActivityTs - latestTurn!.startedAt
      : null

  const noteParts = ['AGY 不含首字']
  if (usedEstimate) noteParts.push('末步含估算')

  return {
    agent: 'antigravity',
    sessionId: meta.sessionId,
    filePath: meta.filePath,
    model,
    cwd: meta.cwd ?? null,
    startedAt,
    updatedAt,
    streaming: isOpen,
    tps: isOpen ? activeTps : (lastCompletedTps ?? activeTps),
    turnTps: lastCompletedTps ?? activeTurnFallback(activeTps),
    ttftMs: null,
    activeTurnStartedAt: isOpen ? latestTurn!.startedAt : null,
    lastActivityAt: latestTurn?.lastActivityTs ?? (updatedAt || null),
    turnMs: isOpen ? frozenOpenTurnMs : lastCompletedTurnMs,
    totalTurnMs,
    contextTokens: latestContextTokens,
    contextWindow: resolveAgyContextWindow(model),
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens: 0,
    outputTokens,
    costUsd: null,
    note: noteParts.join(' · ')
  }
}

function activeTurnFallback(v: number | null): number | null {
  return v
}

export function parseAgyTranscript(
  content: string,
  meta: { sessionId: string; filePath: string; mtimeMs: number; cwd?: string | null; liveSettled?: boolean }
): ParsedSessionStats {
  const state = createAgyState()
  feedAgyLines(state, content.split('\n'))
  return finalizeAgyState(state, meta)
}
