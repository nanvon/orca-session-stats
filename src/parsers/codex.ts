import type { ParsedSessionStats } from './types'

const MIN_WINDOW_MS = 300

function parseTs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string' || !value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

type CodexTokenUsage = {
  input_tokens?: number
  cached_input_tokens?: number
  cache_write_input_tokens?: number
  output_tokens?: number
}

type CodexTurnState = {
  startedAt: number | null
  step1StartTs: number | null
  lastActivityTs: number | null
  endedAt: number | null
  completed: boolean
  explicitDurationMs: number | null
  ttftMs: number | null
  firstOutputTs: number | null
  genOutput: number
  genMs: number
}

export type CodexParseState = {
  sessionId: string
  model: string | null
  cwd: string | null
  startedAt: number | null
  updatedAt: number
  contextWindow: number | null
  latestContextTokens: number | null
  totalInputIncludingCached: number
  totalCachedRead: number
  totalCacheWrite: number
  totalOutput: number
  prevStepTotalOutput: number
  currentStepStartTs: number | null
  lastModelOutputTs: number | null
  lastToolOutputTs: number | null
  turns: CodexTurnState[]
  activeTurn: CodexTurnState | null
}

export function createCodexState(sessionId: string): CodexParseState {
  return {
    sessionId,
    model: null,
    cwd: null,
    startedAt: null,
    updatedAt: 0,
    contextWindow: null,
    latestContextTokens: null,
    totalInputIncludingCached: 0,
    totalCachedRead: 0,
    totalCacheWrite: 0,
    totalOutput: 0,
    prevStepTotalOutput: 0,
    currentStepStartTs: null,
    lastModelOutputTs: null,
    lastToolOutputTs: null,
    turns: [],
    activeTurn: null
  }
}

export function feedCodexLines(state: CodexParseState, lines: string[]): void {
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    let rec: Record<string, unknown>
    try {
      rec = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }

    const ts = parseTs(rec.timestamp)
    if (ts !== null) {
      if (state.startedAt === null || ts < state.startedAt) state.startedAt = ts
      if (ts > state.updatedAt) state.updatedAt = ts
      if (state.activeTurn) state.activeTurn.lastActivityTs = ts
    }

    const payload = (rec.payload as Record<string, unknown> | undefined) ?? {}
    if (rec.type === 'session_meta') {
      if (typeof payload.id === 'string' && payload.id) state.sessionId = payload.id
      if (typeof payload.cwd === 'string' && payload.cwd) state.cwd = payload.cwd
      continue
    }

    if (rec.type === 'turn_context') {
      if (typeof payload.model === 'string' && payload.model) state.model = payload.model
      if (typeof payload.cwd === 'string' && payload.cwd) state.cwd = payload.cwd
      continue
    }

    if (rec.type === 'response_item') {
      const itemType = payload.type
      const isAssistantOutput =
        itemType === 'reasoning' ||
        itemType === 'function_call' ||
        (itemType === 'message' && payload.role === 'assistant')

      if (isAssistantOutput && ts !== null) {
        state.lastModelOutputTs = ts
        if (state.activeTurn && state.activeTurn.firstOutputTs === null) {
          state.activeTurn.firstOutputTs = ts
        }
      } else if (itemType === 'message' && (payload.role === 'user' || payload.role === 'developer') && ts !== null) {
        if (state.activeTurn && state.activeTurn.firstOutputTs === null) {
          state.currentStepStartTs = ts
          state.activeTurn.step1StartTs = ts
        }
      } else if (itemType === 'function_call_output' && ts !== null) {
        state.lastToolOutputTs = ts
      }
      continue
    }

    if (rec.type === 'event_msg') {
      const evType = payload.type
      if (evType === 'task_started') {
        if (typeof payload.model_context_window === 'number' && payload.model_context_window > 0) {
          state.contextWindow = payload.model_context_window
        }
        state.activeTurn = {
          startedAt: ts,
          step1StartTs: ts,
          lastActivityTs: ts,
          endedAt: null,
          completed: false,
          explicitDurationMs: null,
          ttftMs: null,
          firstOutputTs: null,
          genOutput: 0,
          genMs: 0
        }
        state.turns.push(state.activeTurn)
        state.currentStepStartTs = ts
        state.lastModelOutputTs = null
        state.lastToolOutputTs = null
        continue
      }

      if (evType === 'token_count') {
        const info = payload.info as
          | {
              total_token_usage?: CodexTokenUsage
              last_token_usage?: CodexTokenUsage
              model_context_window?: number
            }
          | null
          | undefined
        if (!info) continue
        if (typeof info.model_context_window === 'number' && info.model_context_window > 0) {
          state.contextWindow = info.model_context_window
        }
        const tot = info.total_token_usage
        const last = info.last_token_usage
        if (last && typeof last.input_tokens === 'number') {
          state.latestContextTokens = last.input_tokens
        }
        if (tot) {
          state.totalInputIncludingCached = tot.input_tokens ?? state.totalInputIncludingCached
          state.totalCachedRead = tot.cached_input_tokens ?? state.totalCachedRead
          state.totalCacheWrite = tot.cache_write_input_tokens ?? state.totalCacheWrite
          const newOut = tot.output_tokens ?? state.totalOutput
          const deltaOut = Math.max(0, newOut - state.prevStepTotalOutput)
          state.prevStepTotalOutput = newOut
          state.totalOutput = newOut

          const stepEndTs = state.lastModelOutputTs ?? ts
          if (
            state.activeTurn &&
            stepEndTs !== null &&
            state.currentStepStartTs !== null &&
            stepEndTs >= state.currentStepStartTs
          ) {
            const stepMs = stepEndTs - state.currentStepStartTs
            if (deltaOut > 0 && stepMs >= MIN_WINDOW_MS) {
              state.activeTurn.genOutput += deltaOut
              state.activeTurn.genMs += stepMs
            }
            if (state.activeTurn.firstOutputTs === null) {
              state.activeTurn.firstOutputTs = stepEndTs
            }
          }
          state.currentStepStartTs = state.lastToolOutputTs ?? ts
          state.lastModelOutputTs = null
          state.lastToolOutputTs = null
        }
        continue
      }

      if (evType === 'task_complete' || evType === 'turn_aborted') {
        if (state.activeTurn) {
          state.activeTurn.completed = true
          state.activeTurn.endedAt = ts ?? state.activeTurn.lastActivityTs
          if (typeof payload.duration_ms === 'number' && Number.isFinite(payload.duration_ms) && payload.duration_ms >= 0) {
            state.activeTurn.explicitDurationMs = payload.duration_ms
          }
          if (
            typeof payload.time_to_first_token_ms === 'number' &&
            Number.isFinite(payload.time_to_first_token_ms) &&
            payload.time_to_first_token_ms >= 0
          ) {
            state.activeTurn.ttftMs = payload.time_to_first_token_ms
          }
        }
        state.activeTurn = null
        state.currentStepStartTs = null
        state.lastModelOutputTs = null
        state.lastToolOutputTs = null
      }
    }
  }
}

function computeCodexTurnTps(t: CodexTurnState): number | null {
  if (t.genOutput <= 0 || t.genMs < MIN_WINDOW_MS) return null
  // task_complete.time_to_first_token_ms 从 task_started 起算；只扣除落入 step1StartTs 之后的真实首字等待，避免重复扣减提示词组装时间
  let deductMs = 0
  if (t.ttftMs !== null && t.startedAt !== null) {
    const firstTokenTs = t.startedAt + t.ttftMs
    const step1Start = t.step1StartTs ?? t.startedAt
    if (firstTokenTs > step1Start) {
      deductMs = firstTokenTs - step1Start
    }
  }
  const effectiveMs = deductMs > 0 && t.genMs > deductMs + MIN_WINDOW_MS ? t.genMs - deductMs : t.genMs
  return t.genOutput / (effectiveMs / 1000)
}

export function finalizeCodexState(
  state: CodexParseState,
  meta: { filePath: string; mtimeMs: number }
): ParsedSessionStats {
  let totalTurnMs = 0
  let lastCompletedTurnMs: number | null = null
  let lastCompletedTps: number | null = null
  let lastCompletedTtftMs: number | null = null

  for (const t of state.turns) {
    if (!t.completed) continue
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
    const tps = computeCodexTurnTps(t)
    if (tps !== null) lastCompletedTps = tps
    if (t.ttftMs !== null) lastCompletedTtftMs = t.ttftMs
  }

  const latestTurn = state.turns.length > 0 ? state.turns[state.turns.length - 1] : null
  const isOpen = state.activeTurn !== null && !state.activeTurn.completed
  const activeTps = isOpen ? computeCodexTurnTps(state.activeTurn!) : null

  const frozenOpenTurnMs =
    isOpen &&
    state.activeTurn!.startedAt !== null &&
    state.activeTurn!.lastActivityTs !== null &&
    state.activeTurn!.lastActivityTs >= state.activeTurn!.startedAt
      ? state.activeTurn!.lastActivityTs - state.activeTurn!.startedAt
      : null

  const uncachedInput = Math.max(0, state.totalInputIncludingCached - state.totalCachedRead - state.totalCacheWrite)

  return {
    agent: 'codex',
    sessionId: state.sessionId,
    filePath: meta.filePath,
    model: state.model,
    cwd: state.cwd,
    startedAt: state.startedAt,
    updatedAt: Math.max(state.updatedAt, meta.mtimeMs),
    streaming: isOpen,
    tps: isOpen ? activeTps : (lastCompletedTps ?? activeTps),
    turnTps: lastCompletedTps ?? activeTps,
    ttftMs: isOpen ? state.activeTurn!.ttftMs : lastCompletedTtftMs,
    activeTurnStartedAt: isOpen ? state.activeTurn!.startedAt : null,
    lastActivityAt: latestTurn?.lastActivityTs ?? (state.updatedAt || null),
    turnMs: isOpen ? frozenOpenTurnMs : lastCompletedTurnMs,
    totalTurnMs,
    contextTokens: state.latestContextTokens,
    contextWindow: state.contextWindow,
    inputTokens: uncachedInput,
    cacheReadTokens: state.totalCachedRead,
    cacheWriteTokens: state.totalCacheWrite,
    outputTokens: state.totalOutput,
    costUsd: null,
    note: '仅主会话'
  }
}

export function parseCodexTranscript(
  content: string,
  meta: { sessionId: string; filePath: string; mtimeMs: number }
): ParsedSessionStats {
  const state = createCodexState(meta.sessionId)
  feedCodexLines(state, content.split('\n'))
  return finalizeCodexState(state, { filePath: meta.filePath, mtimeMs: meta.mtimeMs })
}
