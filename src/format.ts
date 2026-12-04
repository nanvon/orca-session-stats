import type { ParsedSessionStats, StatusBarPatch, StatusBarTone } from './parsers/types'

const MAX_STATUS_TEXT = 64
const MAX_STATUS_TOOLTIP = 256
const NO_DATA = '-'
const CONTEXT_WARNING_TOKENS = 200_000
const CONTEXT_DANGER_TOKENS = 300_000

export type SessionStatsDisplayConfig = {
  refreshMode: 'event' | 'live'
  enableCwdFallback: boolean
  showSpeed: boolean
  showTtft: boolean
  showContext: boolean
  showCache: boolean
  showTokens: boolean
  showCost: boolean
  showTurnTime: boolean
  showTotalTime: boolean
  hideWhenIdle: boolean
}

export const DEFAULT_DISPLAY_CONFIG: SessionStatsDisplayConfig = {
  refreshMode: 'event',
  enableCwdFallback: true,
  showSpeed: true,
  showTtft: false,
  showContext: true,
  showCache: true,
  showTokens: false,
  showCost: false,
  showTurnTime: true,
  showTotalTime: false,
  hideWhenIdle: true
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

export function formatCount(value: number): string {
  if (value < 1000) return Math.round(value).toString()
  if (value < 10_000) return `${Number((value / 1000).toFixed(1))}k`
  if (value < 1_000_000) return `${Math.round(value / 1000)}k`
  if (value < 10_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`
  return `${Math.round(value / 1_000_000)}M`
}

export function formatTokensCn(value: number): string {
  const trim = (v: number): string => {
    const s = v.toFixed(2)
    return s.includes('.') ? s.replace(/\.?0+$/, '') : s
  }
  if (value >= 100_000_000) return `${trim(value / 100_000_000)} 亿`
  if (value >= 10_000) return `${trim(value / 10_000)} 万`
  return `${Math.round(value)}`
}

function clampText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text
  return `${text.slice(0, Math.max(0, maxLen - 1))}…`
}

function resolveContextTone(contextTokens: number | null): StatusBarTone {
  if (contextTokens === null) return 'neutral'
  if (contextTokens >= CONTEXT_DANGER_TOKENS) return 'danger'
  if (contextTokens >= CONTEXT_WARNING_TOKENS) return 'warning'
  return 'neutral'
}

function agentLabel(agent: ParsedSessionStats['agent']): string {
  if (agent === 'claude') return 'Claude'
  if (agent === 'codex') return 'Codex'
  return 'AGY'
}

export type FormatViewInput = {
  stats: ParsedSessionStats | null
  streaming: boolean
  liveMs: number | null
  workspaceName: string | null
  config?: Partial<SessionStatsDisplayConfig>
}

export function formatStatusBarItems(input: FormatViewInput): StatusBarPatch[] {
  const cfg: SessionStatsDisplayConfig = { ...DEFAULT_DISPLAY_CONFIG, ...input.config }
  const { stats, streaming, liveMs, workspaceName } = input

  if (!stats) {
    if (cfg.hideWhenIdle) {
      return [
        { id: 'speed', visible: false },
        { id: 'ttft', visible: false },
        { id: 'context', visible: false },
        { id: 'cache', visible: false },
        { id: 'token', visible: false },
        { id: 'cost', visible: false },
        { id: 'turn-time', visible: false },
        { id: 'total-time', visible: false }
      ]
    }
    const tip = workspaceName
      ? `当前工作区（${workspaceName}）暂无匹配的 Claude / Codex / AGY 会话，点击刷新`
      : '当前未聚焦工作区'
    const clampedTip = clampText(tip, MAX_STATUS_TOOLTIP)
    return [
      cfg.showSpeed
        ? { id: 'speed', tone: 'neutral', text: `本轮 ${NO_DATA}`, tooltip: clampedTip, visible: true }
        : { id: 'speed', visible: false },
      cfg.showTtft
        ? { id: 'ttft', tone: 'neutral', text: `首字 ${NO_DATA}`, tooltip: clampedTip, visible: true }
        : { id: 'ttft', visible: false },
      cfg.showContext
        ? { id: 'context', tone: 'neutral', text: `上下文 ${NO_DATA}`, tooltip: clampedTip, visible: true }
        : { id: 'context', visible: false },
      cfg.showCache
        ? { id: 'cache', tone: 'neutral', text: `缓存命中 ${NO_DATA}`, tooltip: clampedTip, visible: true }
        : { id: 'cache', visible: false },
      cfg.showTokens
        ? { id: 'token', tone: 'neutral', text: `token ${NO_DATA}`, tooltip: clampedTip, visible: true }
        : { id: 'token', visible: false },
      { id: 'cost', visible: false },
      cfg.showTurnTime
        ? { id: 'turn-time', tone: 'neutral', text: `本轮 ${NO_DATA}`, tooltip: clampedTip, visible: true }
        : { id: 'turn-time', visible: false },
      cfg.showTotalTime
        ? { id: 'total-time', tone: 'neutral', text: `累计 ${NO_DATA}`, tooltip: clampedTip, visible: true }
        : { id: 'total-time', visible: false }
    ]
  }

  // 进行中若当前轮尚未结算任何步骤，显示 实时 -，不沿用上一轮均速
  const speed = streaming ? stats.tps : (stats.turnTps ?? stats.tps)
  const speedLabel = streaming ? '实时' : '本轮'
  const speedText = speed === null ? `${speedLabel} ${NO_DATA}` : `${speedLabel} ${Math.round(speed)} t/s`

  const ttftText = stats.ttftMs === null ? `首字 ${NO_DATA}` : `首字 ${(stats.ttftMs / 1000).toFixed(1)}s`

  const hasContext = stats.contextTokens !== null && stats.contextWindow !== null && stats.contextWindow > 0
  const percent = hasContext ? (stats.contextTokens! / stats.contextWindow!) * 100 : 0
  const contextText = hasContext
    ? `上下文 ${formatCount(stats.contextTokens!)}/${formatCount(stats.contextWindow!)} ${percent.toFixed(1)}%`
    : `上下文 ${NO_DATA}`

  const totalInput = stats.inputTokens + stats.cacheReadTokens + stats.cacheWriteTokens
  const hasCache = stats.cacheReadTokens > 0 || stats.cacheWriteTokens > 0
  const hitRate = totalInput > 0 ? Math.round((stats.cacheReadTokens / totalInput) * 100) : 0
  const cacheText = hasCache ? `缓存命中 ${hitRate}%` : `缓存命中 ${NO_DATA}`

  const totalAllTokens = totalInput + stats.outputTokens
  const tokenText = totalAllTokens > 0 ? `token ${formatTokensCn(totalAllTokens)}` : `token ${NO_DATA}`

  const hasCost = cfg.showCost && stats.costUsd !== null && stats.costUsd > 0
  const costText = hasCost ? `$${stats.costUsd!.toFixed(3)}` : ''

  const currentTurnMs = liveMs ?? stats.turnMs
  const activeExtraMs = streaming && liveMs !== null ? liveMs : 0
  const totalMs = Math.max(stats.totalTurnMs, 0) + Math.max(activeExtraMs, 0)
  const turnTimeText = currentTurnMs === null ? `本轮 ${NO_DATA}` : `本轮 ${formatDuration(currentTurnMs)}`
  const totalTimeText =
    currentTurnMs === null && totalMs === 0 ? `累计 ${NO_DATA}` : `累计 ${formatDuration(totalMs)}`

  const headerTip = `${agentLabel(stats.agent)}${stats.model ? ` (${stats.model})` : ''} · ${stats.sessionId.slice(0, 8)}`
  const notePart = stats.note ? ` · ${stats.note}` : ''
  const detailTip = clampText(
    `${headerTip}${notePart} | 输入 ${formatCount(totalInput)} (缓存读 ${formatCount(stats.cacheReadTokens)}) · 输出 ${formatCount(stats.outputTokens)}`,
    MAX_STATUS_TOOLTIP
  )

  return [
    cfg.showSpeed
      ? {
          id: 'speed',
          tone: 'neutral',
          text: clampText(speedText, MAX_STATUS_TEXT),
          tooltip: clampText(`${headerTip}${notePart} | 点击重新扫描会话`, MAX_STATUS_TOOLTIP),
          visible: true
        }
      : { id: 'speed', visible: false },
    cfg.showTtft
      ? {
          id: 'ttft',
          tone: 'neutral',
          text: clampText(ttftText, MAX_STATUS_TEXT),
          tooltip: detailTip,
          visible: true
        }
      : { id: 'ttft', visible: false },
    cfg.showContext
      ? {
          id: 'context',
          tone: resolveContextTone(stats.contextTokens),
          text: clampText(contextText, MAX_STATUS_TEXT),
          tooltip: detailTip,
          visible: true
        }
      : { id: 'context', visible: false },
    cfg.showCache
      ? {
          id: 'cache',
          tone: 'neutral',
          text: clampText(cacheText, MAX_STATUS_TEXT),
          tooltip: detailTip,
          visible: true
        }
      : { id: 'cache', visible: false },
    cfg.showTokens
      ? {
          id: 'token',
          tone: 'neutral',
          text: clampText(tokenText, MAX_STATUS_TEXT),
          tooltip: detailTip,
          visible: true
        }
      : { id: 'token', visible: false },
    hasCost
      ? {
          id: 'cost',
          tone: 'neutral',
          text: clampText(costText, MAX_STATUS_TEXT),
          tooltip: detailTip,
          visible: true
        }
      : { id: 'cost', visible: false },
    cfg.showTurnTime
      ? {
          id: 'turn-time',
          tone: 'neutral',
          text: clampText(turnTimeText, MAX_STATUS_TEXT),
          tooltip: detailTip,
          visible: true
        }
      : { id: 'turn-time', visible: false },
    cfg.showTotalTime
      ? {
          id: 'total-time',
          tone: 'neutral',
          text: clampText(totalTimeText, MAX_STATUS_TEXT),
          tooltip: detailTip,
          visible: true
        }
      : { id: 'total-time', visible: false }
  ]
}
