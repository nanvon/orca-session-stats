import fs from 'node:fs'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'

import {
  DEFAULT_DISPLAY_CONFIG,
  formatStatusBarItems,
  type SessionStatsDisplayConfig
} from './format'
import { createAgyState, feedAgyLines, finalizeAgyState, type AgyParseState } from './parsers/agy'
import { createClaudeState, feedClaudeLines, finalizeClaudeState, type ClaudeParseState } from './parsers/claude'
import { createCodexState, feedCodexLines, finalizeCodexState, type CodexParseState } from './parsers/codex'
import {
  locateBySessionId,
  locateNewestByCwd,
  normalizeAgentKind,
  type LocatedSession
} from './parsers/locate'
import type { ParsedSessionStats, StatusBarPatch, SupportedAgent } from './parsers/types'

const FAST_POLL_MS = 500
const TICK_MS = 1000
const STICKY_SWITCH_DELAY_MS = 3000
const CWD_CACHE_TTL_MS = 30_000

type AgentInfo = {
  terminalId: string | null
  agent: SupportedAgent | null
  state: 'working' | 'blocked' | 'waiting' | 'done'
  stateStartedAt: number
  sessionId: string | null
}

type IncrementalReader = {
  filePath: string
  agent: SupportedAgent
  sessionId: string
  inode: number
  offset: number
  partialLine: string
  lastMtimeMs: number
  state:
    | { kind: 'claude'; inner: ClaudeParseState }
    | { kind: 'codex'; inner: CodexParseState }
    | { kind: 'antigravity'; inner: AgyParseState }
}

let cleanupFn: (() => void) | null = null

function createIncrementalReader(loc: LocatedSession): IncrementalReader {
  if (loc.agent === 'claude') {
    return {
      filePath: loc.filePath,
      agent: loc.agent,
      sessionId: loc.sessionId,
      inode: -1,
      offset: 0,
      partialLine: '',
      lastMtimeMs: -1,
      state: { kind: 'claude', inner: createClaudeState() }
    }
  }
  if (loc.agent === 'codex') {
    return {
      filePath: loc.filePath,
      agent: loc.agent,
      sessionId: loc.sessionId,
      inode: -1,
      offset: 0,
      partialLine: '',
      lastMtimeMs: -1,
      state: { kind: 'codex', inner: createCodexState(loc.sessionId) }
    }
  }
  return {
    filePath: loc.filePath,
    agent: loc.agent,
    sessionId: loc.sessionId,
    inode: -1,
    offset: 0,
    partialLine: '',
    lastMtimeMs: -1,
    state: { kind: 'antigravity', inner: createAgyState() }
  }
}

function readAppendedAndParse(
  reader: IncrementalReader,
  cwd: string | null,
  liveSettled: boolean
): { reader: IncrementalReader; stats: ParsedSessionStats | null } {
  let stat: fs.Stats
  try {
    stat = fs.statSync(reader.filePath)
  } catch {
    return { reader, stats: null }
  }

  let activeReader = reader
  const resetNeeded =
    activeReader.inode !== -1 && (stat.ino !== activeReader.inode || stat.size < activeReader.offset)
  if (resetNeeded) {
    activeReader = createIncrementalReader({
      agent: activeReader.agent,
      sessionId: activeReader.sessionId,
      filePath: activeReader.filePath,
      mtimeMs: stat.mtimeMs
    })
  }
  activeReader.inode = stat.ino

  if (stat.size > activeReader.offset) {
    const delta = stat.size - activeReader.offset
    const fd = fs.openSync(activeReader.filePath, 'r')
    try {
      const buf = Buffer.alloc(delta)
      const bytesRead = fs.readSync(fd, buf, 0, delta, activeReader.offset)
      if (bytesRead > 0) {
        const text = activeReader.partialLine + buf.subarray(0, bytesRead).toString('utf8')
        const endsWithNewline = text.endsWith('\n')
        const parts = text.split('\n')
        activeReader.partialLine = endsWithNewline ? '' : (parts.pop() ?? '')
        activeReader.offset += bytesRead
        if (parts.length > 0) {
          if (activeReader.state.kind === 'claude') feedClaudeLines(activeReader.state.inner, parts)
          else if (activeReader.state.kind === 'codex') feedCodexLines(activeReader.state.inner, parts)
          else feedAgyLines(activeReader.state.inner, parts)
        }
      }
    } finally {
      fs.closeSync(fd)
    }
  }
  activeReader.lastMtimeMs = stat.mtimeMs

  let stats: ParsedSessionStats
  if (activeReader.state.kind === 'claude') {
    stats = finalizeClaudeState(activeReader.state.inner, {
      sessionId: activeReader.sessionId,
      filePath: activeReader.filePath,
      mtimeMs: stat.mtimeMs
    })
  } else if (activeReader.state.kind === 'codex') {
    stats = finalizeCodexState(activeReader.state.inner, {
      filePath: activeReader.filePath,
      mtimeMs: stat.mtimeMs
    })
  } else {
    stats = finalizeAgyState(activeReader.state.inner, {
      sessionId: activeReader.sessionId,
      filePath: activeReader.filePath,
      mtimeMs: stat.mtimeMs,
      cwd,
      liveSettled
    })
  }
  return { reader: activeReader, stats }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const disposables: Disposable[] = []
  let disposed = false

  let focusedWorkspaceId: string | null = null
  let focusedWorkspaceName: string | null = null
  let focusedBranch: string | null = null
  let focusedCwd: string | null = null
  const workspacePathById = new Map<string, string>()
  let workspaceEntries: { id: string; name: string; branch: string | null; path: string }[] = []

  let config: SessionStatsDisplayConfig = { ...DEFAULT_DISPLAY_CONFIG }

  let currentAgents: AgentInfo[] = []
  let activeAgentRef: AgentInfo | null = null
  let prevTrackedWorking = false

  let cachedLocation: LocatedSession | null = null
  let cachedReader: IncrementalReader | null = null
  let cachedStats: ParsedSessionStats | null = null
  let stickySince = 0
  const cwdLookupCache = new Map<string, { located: LocatedSession | null; lookedUpAt: number }>()

  const lastRenderedById = new Map<string, string>()
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let tickTimer: ReturnType<typeof setInterval> | null = null
  let fsWatcher: fs.FSWatcher | null = null
  let watchedFilePath: string | null = null
  let syncInFlight: Promise<void> | null = null
  let syncQueuedForce = false
  let agentRefreshTimer: ReturnType<typeof setTimeout> | null = null

  async function loadSettings(): Promise<void> {
    try {
      const s = await orca.settings.get()
      config = {
        refreshMode: s.refreshMode === 'live' ? 'live' : 'event',
        enableCwdFallback: typeof s.enableCwdFallback === 'boolean' ? s.enableCwdFallback : DEFAULT_DISPLAY_CONFIG.enableCwdFallback,
        showSpeed: typeof s.showSpeed === 'boolean' ? s.showSpeed : DEFAULT_DISPLAY_CONFIG.showSpeed,
        showTtft: typeof s.showTtft === 'boolean' ? s.showTtft : DEFAULT_DISPLAY_CONFIG.showTtft,
        showContext: typeof s.showContext === 'boolean' ? s.showContext : DEFAULT_DISPLAY_CONFIG.showContext,
        showCache: typeof s.showCache === 'boolean' ? s.showCache : DEFAULT_DISPLAY_CONFIG.showCache,
        showTokens: typeof s.showTokens === 'boolean' ? s.showTokens : DEFAULT_DISPLAY_CONFIG.showTokens,
        showCost: typeof s.showCost === 'boolean' ? s.showCost : DEFAULT_DISPLAY_CONFIG.showCost,
        showTurnTime: typeof s.showTurnTime === 'boolean' ? s.showTurnTime : DEFAULT_DISPLAY_CONFIG.showTurnTime,
        showTotalTime: typeof s.showTotalTime === 'boolean' ? s.showTotalTime : DEFAULT_DISPLAY_CONFIG.showTotalTime,
        hideWhenIdle: typeof s.hideWhenIdle === 'boolean' ? s.hideWhenIdle : DEFAULT_DISPLAY_CONFIG.hideWhenIdle
      }
    } catch {
      // ignore
    }
  }

  function resolveFocusedCwd(): string | null {
    if (focusedWorkspaceId) {
      const direct = workspacePathById.get(focusedWorkspaceId)
      if (direct) return direct
      const suffixMatch = workspaceEntries.find((w) => w.id.endsWith(`:${focusedWorkspaceId}`))
      if (suffixMatch) return suffixMatch.path
    }
    if (focusedWorkspaceName) {
      const exact = workspaceEntries.filter(
        (w) => w.name === focusedWorkspaceName && (!focusedBranch || w.branch === focusedBranch)
      )
      if (exact.length === 1) return exact[0].path
    }
    return null
  }

  async function refreshWorkspacePaths(): Promise<void> {
    try {
      const res = await orca.host.call('workspace.list', {})
      workspacePathById.clear()
      workspaceEntries = res.workspaces.map((ws) => ({
        id: ws.id,
        name: ws.name,
        branch: ws.branch,
        path: ws.path
      }))
      for (const ws of res.workspaces) {
        if (ws.id && ws.path) workspacePathById.set(ws.id, ws.path)
      }
      focusedCwd = resolveFocusedCwd() ?? focusedCwd
    } catch {
      // ignore
    }
  }

  async function refreshFocusedAgents(): Promise<void> {
    try {
      const res = await orca.host.call('agents.list')
      currentAgents = res.agents.map((a) => ({
        terminalId: a.terminalId,
        agent: normalizeAgentKind(a.agent),
        state: a.state,
        stateStartedAt: a.stateStartedAt,
        sessionId: a.sessionId ?? null
      }))
    } catch {
      currentAgents = []
    }
  }

  function findMatchingAgentForSession(located: LocatedSession | null): AgentInfo | null {
    const supported = currentAgents.filter((a) => a.agent !== null)
    if (located) {
      const exact = supported.find((a) => a.agent === located.agent && a.sessionId === located.sessionId)
      if (exact) return exact
      const sameKind = supported.filter((a) => a.agent === located.agent)
      if (sameKind.length === 1) return sameKind[0]
      const workingSameKind = sameKind.find((a) => a.state === 'working')
      if (workingSameKind) return workingSameKind
      return sameKind[0] ?? null
    }
    return supported[0] ?? null
  }

  function lookupByCwdCached(
    cwd: string,
    preferred: SupportedAgent | null,
    forceLookup: boolean
  ): LocatedSession | null {
    const key = `${cwd}::${preferred ?? 'any'}`
    const now = Date.now()
    const cached = cwdLookupCache.get(key)
    if (!forceLookup && cached) {
      if (cached.located) {
        try {
          if (fs.statSync(cached.located.filePath).isFile()) return cached.located
        } catch {
          // 文件被删则重新扫描
        }
      } else if (now - cached.lookedUpAt < CWD_CACHE_TTL_MS) {
        return null
      }
    }
    const found = locateNewestByCwd(cwd, preferred)
    cwdLookupCache.set(key, { located: found, lookedUpAt: now })
    return found
  }

  function pickTargetSession(forceLookup: boolean): { located: LocatedSession | null; activeAgent: AgentInfo | null } {
    const now = Date.now()
    const supported = currentAgents.filter((a) => a.agent !== null)

    if (cachedLocation) {
      const currentMatched = findMatchingAgentForSession(cachedLocation)
      if (currentMatched?.state === 'working') {
        return { located: cachedLocation, activeAgent: currentMatched }
      }
    }

    const sorted = [...supported].sort((a, b) => {
      if (a.state === 'working' && b.state !== 'working') return -1
      if (b.state === 'working' && a.state !== 'working') return 1
      return b.stateStartedAt - a.stateStartedAt
    })

    for (const item of sorted) {
      if (item.agent && item.sessionId) {
        const found = locateBySessionId(item.agent, item.sessionId, focusedCwd)
        if (found) {
          if (
            cachedLocation &&
            cachedLocation.filePath !== found.filePath &&
            item.state === 'working' &&
            now - item.stateStartedAt < STICKY_SWITCH_DELAY_MS &&
            now - stickySince < STICKY_SWITCH_DELAY_MS
          ) {
            return { located: cachedLocation, activeAgent: findMatchingAgentForSession(cachedLocation) }
          }
          return { located: found, activeAgent: item }
        }
      }
    }

    const hasExplicitSessionId = sorted.some((a) => Boolean(a.sessionId))
    if (!hasExplicitSessionId && config.enableCwdFallback && focusedCwd && (supported.length === 0 || supported.length === 1)) {
      const preferred = supported.length === 1 ? supported[0].agent : null
      const byCwd = lookupByCwdCached(focusedCwd, preferred, forceLookup)
      if (byCwd) {
        const single = supported.length === 1 ? supported[0] : null
        // 新开对话尚未产生新记录时，不把开启前的旧文件当作当前会话
        if (!single || byCwd.mtimeMs >= single.stateStartedAt - 5000) {
          return { located: byCwd, activeAgent: findMatchingAgentForSession(byCwd) ?? supported[0] ?? null }
        }
      }
    }

    return { located: null, activeAgent: sorted[0] ?? null }
  }

  function updateFileWatcher(filePath: string | null): void {
    if (watchedFilePath === filePath) return
    fsWatcher?.close()
    fsWatcher = null
    watchedFilePath = filePath
    if (!filePath) return
    try {
      fsWatcher = fs.watch(filePath, () => {
        if (!disposed) void syncStatsAndRender(false)
      })
      fsWatcher.on('error', () => {
        fsWatcher?.close()
        fsWatcher = null
        watchedFilePath = null
      })
    } catch {
      fsWatcher = null
    }
  }

  async function applyStatusBarPatches(patches: StatusBarPatch[]): Promise<void> {
    for (const patch of patches) {
      const key = JSON.stringify(patch)
      if (lastRenderedById.get(patch.id) === key) continue
      try {
        await orca.host.call('statusBar.update', patch)
        lastRenderedById.set(patch.id, key)
      } catch {
        // 失败时不写缓存，留待下次重试
      }
    }
  }

  function computeTrackedBusyState(now: number, matchedAgent: AgentInfo | null): boolean {
    if (matchedAgent) {
      return matchedAgent.state === 'working'
    }
    const supported = currentAgents.filter((a) => a.agent !== null)
    if (supported.length > 0) return false
    const lastMtime = cachedReader?.lastMtimeMs ?? -1
    return cachedStats?.streaming === true && lastMtime > 0 && now - lastMtime < 10_000
  }

  function renderOnly(): Promise<void> {
    const now = Date.now()
    const matched = activeAgentRef
    const streaming = computeTrackedBusyState(now, matched)

    let liveMs: number | null = null
    if (streaming && config.refreshMode === 'live') {
      const turnStart = cachedStats?.activeTurnStartedAt ?? matched?.stateStartedAt ?? null
      if (turnStart !== null && turnStart > 0) {
        liveMs = Math.max(0, now - turnStart)
      } else if (cachedStats?.turnMs !== null && cachedStats?.turnMs !== undefined) {
        liveMs = cachedStats.turnMs
      }
    }

    const patches = formatStatusBarItems({
      stats: cachedStats,
      streaming,
      liveMs,
      workspaceName: focusedWorkspaceName,
      config
    })
    return applyStatusBarPatches(patches)
  }

  function ensureTickTimer(running: boolean): void {
    if (running && !tickTimer) {
      tickTimer = setInterval(() => {
        if (disposed) return
        void renderOnly()
      }, TICK_MS)
      tickTimer.unref?.()
    } else if (!running && tickTimer) {
      clearInterval(tickTimer)
      tickTimer = null
    }
  }

  function scheduleNextPoll(): void {
    if (disposed) return
    if (pollTimer) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
    const isBusy = computeTrackedBusyState(Date.now(), activeAgentRef)
    // 纯事件模式或空闲时彻底关闭所有后台定时器，靠 workspace.changed / agent.status.changed / fs.watch 驱动
    if (config.refreshMode !== 'live' || !isBusy) {
      ensureTickTimer(false)
      return
    }
    ensureTickTimer(true)
    pollTimer = setTimeout(() => {
      void syncStatsAndRender(false)
    }, FAST_POLL_MS)
    pollTimer.unref?.()
  }

  async function syncStatsAndRender(forceRescan: boolean): Promise<void> {
    if (disposed) return
    if (syncInFlight) {
      if (forceRescan) syncQueuedForce = true
      return syncInFlight
    }
    const run = (async () => {
      try {
        await refreshFocusedAgents()
        const shouldRescanCwd =
          forceRescan || (!cachedLocation && currentAgents.some((a) => a.agent !== null && a.state === 'working'))
        const { located, activeAgent } = pickTargetSession(shouldRescanCwd)
        activeAgentRef = activeAgent

        if (!located) {
          cachedLocation = null
          cachedReader = null
          cachedStats = null
          prevTrackedWorking = false
          updateFileWatcher(null)
          await renderOnly()
          scheduleNextPoll()
          return
        }

        if (cachedLocation?.filePath !== located.filePath || !cachedReader) {
          cachedLocation = located
          cachedReader = createIncrementalReader(located)
          cachedStats = null
          stickySince = Date.now()
          prevTrackedWorking = false
        }

        updateFileWatcher(located.filePath)

        const nowWorking = activeAgent?.state === 'working'
        const liveSettled = prevTrackedWorking && !nowWorking
        prevTrackedWorking = nowWorking

        let sizeOrTimeChanged = forceRescan && cachedStats === null
        try {
          const st = fs.statSync(located.filePath)
          if (st.size !== cachedReader.offset || st.mtimeMs !== cachedReader.lastMtimeMs || st.ino !== cachedReader.inode) {
            sizeOrTimeChanged = true
          }
        } catch {
          sizeOrTimeChanged = true
        }

        if (sizeOrTimeChanged || liveSettled) {
          const res = readAppendedAndParse(cachedReader, focusedCwd, liveSettled)
          cachedReader = res.reader
          cachedStats = res.stats
        }

        await renderOnly()
        scheduleNextPoll()
      } finally {
        syncInFlight = null
        if (syncQueuedForce && !disposed) {
          syncQueuedForce = false
          void syncStatsAndRender(true)
        }
      }
    })()
    syncInFlight = run
    return run
  }

  disposables.push(
    orca.settings.onDidChange(() => {
      void loadSettings().then(async () => {
        if (config.enableCwdFallback && !cachedLocation) {
          await syncStatsAndRender(true)
          return
        }
        await renderOnly()
        scheduleNextPoll()
      })
    }),
    orca.commands.register('session-stats.refresh', async () => {
      await refreshWorkspacePaths()
      cwdLookupCache.clear()
      cachedReader = null
      cachedStats = null
      await syncStatsAndRender(true)
      return 'refreshed'
    }),
    orca.events.on('workspace.changed', (payload) => {
      const ctx = payload.context
      focusedWorkspaceId = ctx?.workspaceId ?? null
      focusedWorkspaceName = ctx?.displayName ?? null
      focusedBranch = ctx?.branch ?? null
      focusedCwd = resolveFocusedCwd()
      cachedLocation = null
      cachedReader = null
      cachedStats = null
      activeAgentRef = null
      prevTrackedWorking = false
      void (async () => {
        if ((focusedWorkspaceId || focusedWorkspaceName) && !focusedCwd) {
          await refreshWorkspacePaths()
        }
        await syncStatsAndRender(true)
      })()
    }),
    orca.events.on('agent.status.changed', () => {
      if (agentRefreshTimer) return
      agentRefreshTimer = setTimeout(() => {
        agentRefreshTimer = null
        if (!disposed) void syncStatsAndRender(false)
      }, 150)
      agentRefreshTimer.unref?.()
    })
  )

  cleanupFn = () => {
    disposed = true
    if (pollTimer) clearTimeout(pollTimer)
    if (tickTimer) clearInterval(tickTimer)
    if (agentRefreshTimer) clearTimeout(agentRefreshTimer)
    fsWatcher?.close()
    for (const d of disposables) d.dispose()
  }

  await loadSettings()
  await refreshWorkspacePaths()
  try {
    const ctx = await orca.host.call('workspace.readContext')
    if (ctx) {
      focusedWorkspaceId = ctx.workspaceId ?? null
      focusedWorkspaceName = ctx.displayName ?? null
      focusedBranch = ctx.branch ?? null
      focusedCwd = resolveFocusedCwd()
    }
  } catch {
    // ignore
  }
  await syncStatsAndRender(true)
}

export function deactivate(): void {
  cleanupFn?.()
  cleanupFn = null
}
