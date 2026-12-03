export type SupportedAgent = 'claude' | 'codex' | 'antigravity'

export type ParsedSessionStats = {
  agent: SupportedAgent
  sessionId: string
  filePath: string
  model: string | null
  cwd: string | null
  startedAt: number | null
  updatedAt: number
  /** Whether the latest turn in the transcript is still open / in progress. */
  streaming: boolean
  /** Current turn live or latest-step speed in tokens/s; null when streaming with no settled step yet. */
  tps: number | null
  /** Last completed turn average generation speed in tokens/s. */
  turnTps: number | null
  /** Most recent step time-to-first-token in ms (null when unavailable, e.g. AGY). */
  ttftMs: number | null
  /** Transcript start timestamp of the latest open turn (used so waiting->working does not reset timer). */
  activeTurnStartedAt: number | null
  /** Last activity timestamp observed in the transcript. */
  lastActivityAt: number | null
  /** Elapsed duration of the active (frozen at lastActivity) or last completed turn in ms. */
  turnMs: number | null
  /** Sum of completed turn durations observed in the transcript in ms. */
  totalTurnMs: number
  contextTokens: number | null
  contextWindow: number | null
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  costUsd: number | null
  /** Optional tooltip note (e.g. estimation or main-session scope). */
  note?: string | null
}

export type StatusBarTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export type StatusBarItemId =
  | 'speed'
  | 'ttft'
  | 'context'
  | 'cache'
  | 'token'
  | 'cost'
  | 'turn-time'
  | 'total-time'

export type StatusBarPatch = {
  id: StatusBarItemId
  text?: string
  tone?: StatusBarTone
  tooltip?: string
  visible?: boolean
}
