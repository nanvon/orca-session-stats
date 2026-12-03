import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

import type { SupportedAgent } from './types'

export type LocatedSession = {
  agent: SupportedAgent
  sessionId: string
  filePath: string
  mtimeMs: number
}

const sessionPathCache = new Map<string, string>()

export function normalizeAgentKind(agent: string | null | undefined): SupportedAgent | null {
  if (!agent) return null
  const lower = agent.toLowerCase()
  if (lower === 'claude' || lower === 'claude-code') return 'claude'
  if (lower === 'codex') return 'codex'
  if (lower === 'antigravity' || lower === 'agy') return 'antigravity'
  return null
}

export function encodeClaudeProjectDir(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-')
}

function safeStatMtime(filePath: string): number | null {
  try {
    const stat = fs.statSync(filePath)
    return stat.isFile() ? stat.mtimeMs : null
  } catch {
    return null
  }
}

export function locateClaudeBySessionId(
  sessionId: string,
  cwd?: string | null,
  homeDir = os.homedir()
): LocatedSession | null {
  const cacheKey = `claude:${homeDir}:${sessionId}`
  const cached = sessionPathCache.get(cacheKey)
  if (cached) {
    const mtime = safeStatMtime(cached)
    if (mtime !== null) return { agent: 'claude', sessionId, filePath: cached, mtimeMs: mtime }
    sessionPathCache.delete(cacheKey)
  }

  const projectsRoot = path.join(homeDir, '.claude', 'projects')
  if (cwd) {
    const candidate = path.join(projectsRoot, encodeClaudeProjectDir(cwd), `${sessionId}.jsonl`)
    const mtime = safeStatMtime(candidate)
    if (mtime !== null) {
      sessionPathCache.set(cacheKey, candidate)
      return { agent: 'claude', sessionId, filePath: candidate, mtimeMs: mtime }
    }
  }
  try {
    for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const candidate = path.join(projectsRoot, entry.name, `${sessionId}.jsonl`)
      const mtime = safeStatMtime(candidate)
      if (mtime !== null) {
        sessionPathCache.set(cacheKey, candidate)
        return { agent: 'claude', sessionId, filePath: candidate, mtimeMs: mtime }
      }
    }
  } catch {
    // 目录不存在时忽略
  }
  return null
}

function listRecentCodexFiles(homeDir = os.homedir(), maxDays = 7): { filePath: string; mtimeMs: number }[] {
  const root = path.join(homeDir, '.codex', 'sessions')
  const results: { filePath: string; mtimeMs: number }[] = []
  const now = new Date()
  for (let offset = 0; offset < maxDays; offset++) {
    const d = new Date(now.getTime() - offset * 86_400_000)
    const dir = path.join(
      root,
      String(d.getFullYear()),
      String(d.getMonth() + 1).padStart(2, '0'),
      String(d.getDate()).padStart(2, '0')
    )
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.jsonl')) continue
        const full = path.join(dir, name)
        const mtime = safeStatMtime(full)
        if (mtime !== null) results.push({ filePath: full, mtimeMs: mtime })
      }
    } catch {
      // 当天目录可能不存在
    }
  }
  results.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return results
}

export function locateCodexBySessionId(sessionId: string, homeDir = os.homedir()): LocatedSession | null {
  const cacheKey = `codex:${homeDir}:${sessionId}`
  const cached = sessionPathCache.get(cacheKey)
  if (cached) {
    const mtime = safeStatMtime(cached)
    if (mtime !== null) return { agent: 'codex', sessionId, filePath: cached, mtimeMs: mtime }
    sessionPathCache.delete(cacheKey)
  }

  for (const item of listRecentCodexFiles(homeDir, 14)) {
    if (path.basename(item.filePath).includes(sessionId)) {
      sessionPathCache.set(cacheKey, item.filePath)
      return { agent: 'codex', sessionId, filePath: item.filePath, mtimeMs: item.mtimeMs }
    }
  }
  return null
}

export function locateAgyBySessionId(sessionId: string, homeDir = os.homedir()): LocatedSession | null {
  const candidate = path.join(
    homeDir,
    '.gemini',
    'antigravity-cli',
    'brain',
    sessionId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  )
  const mtime = safeStatMtime(candidate)
  if (mtime !== null) {
    return { agent: 'antigravity', sessionId, filePath: candidate, mtimeMs: mtime }
  }
  return null
}

export function locateBySessionId(
  agent: SupportedAgent,
  sessionId: string,
  cwd?: string | null,
  homeDir = os.homedir()
): LocatedSession | null {
  if (agent === 'claude') return locateClaudeBySessionId(sessionId, cwd, homeDir)
  if (agent === 'codex') return locateCodexBySessionId(sessionId, homeDir)
  return locateAgyBySessionId(sessionId, homeDir)
}

/** 读取 JSONL 首行（支持高达 256KB 的 Codex session_meta，避免 4KB 截断失效）。 */
export function readFirstLineJson(filePath: string, maxBytes = 256 * 1024): Record<string, unknown> | null {
  try {
    const fd = fs.openSync(filePath, 'r')
    try {
      const chunkSize = 16 * 1024
      const chunks: Buffer[] = []
      let total = 0
      let newlineOffset = -1
      while (total < maxBytes) {
        const buf = Buffer.alloc(Math.min(chunkSize, maxBytes - total))
        const bytes = fs.readSync(fd, buf, 0, buf.length, total)
        if (bytes <= 0) break
        const slice = buf.subarray(0, bytes)
        const nl = slice.indexOf(0x0a)
        if (nl >= 0) {
          chunks.push(slice.subarray(0, nl))
          newlineOffset = total + nl
          break
        }
        chunks.push(slice)
        total += bytes
      }
      if (chunks.length === 0 || (newlineOffset < 0 && total >= maxBytes)) return null
      const head = Buffer.concat(chunks).toString('utf8').trim()
      if (!head) return null
      return JSON.parse(head) as Record<string, unknown>
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
}

function readClaudeEntrypoint(filePath: string): string | null {
  try {
    const fd = fs.openSync(filePath, 'r')
    try {
      const buf = Buffer.alloc(32 * 1024)
      const bytes = fs.readSync(fd, buf, 0, buf.length, 0)
      if (bytes <= 0) return null
      const lines = buf.subarray(0, bytes).toString('utf8').split('\n')
      for (const l of lines.slice(0, 12)) {
        const trimmed = l.trim()
        if (!trimmed) continue
        try {
          const rec = JSON.parse(trimmed) as { entrypoint?: unknown }
          if (typeof rec.entrypoint === 'string') return rec.entrypoint
        } catch {
          // 忽略末尾半行
        }
      }
      return null
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return null
  }
}

function extractCodexSessionId(fileName: string): string {
  const m = fileName.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i)
  return m ? m[1] : fileName.replace(/\.jsonl$/, '')
}

function locateNewestAgyByCwd(cwd: string, homeDir = os.homedir()): LocatedSession | null {
  const dbPath = path.join(homeDir, '.gemini', 'antigravity-cli', 'conversation_summaries.db')
  if (safeStatMtime(dbPath) === null) return null
  const targetUri = pathToFileURL(path.resolve(cwd)).href
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const rows = db
      .prepare(
        'SELECT conversation_id, workspace_uris, nesting_depth FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT 50'
      )
      .all() as { conversation_id?: unknown; workspace_uris?: unknown; nesting_depth?: unknown }[]
    for (const row of rows) {
      if (typeof row.nesting_depth === 'number' && row.nesting_depth > 0) continue
      if (typeof row.conversation_id !== 'string' || typeof row.workspace_uris !== 'string') continue
      let uris: unknown
      try {
        uris = JSON.parse(row.workspace_uris)
      } catch {
        continue
      }
      if (!Array.isArray(uris)) continue
      const matched = uris.some(
        (u) => typeof u === 'string' && (u === targetUri || u === `file://${cwd}`)
      )
      if (!matched) continue
      const found = locateAgyBySessionId(row.conversation_id, homeDir)
      if (found) return found
    }
  } catch {
    // 忽略只读数据库占用或不存在
  } finally {
    try {
      db?.close()
    } catch {
      // ignore
    }
  }
  return null
}

/** 当 Orca 未提供 sessionId 时，按工作目录匹配最近更新的 Claude / Codex / AGY 会话。 */
export function locateNewestByCwd(
  cwd: string,
  preferredAgent?: SupportedAgent | null,
  homeDir = os.homedir()
): LocatedSession | null {
  const candidates: (LocatedSession & { priority: number })[] = []

  if (!preferredAgent || preferredAgent === 'claude') {
    const dir = path.join(homeDir, '.claude', 'projects', encodeClaudeProjectDir(cwd))
    try {
      const files: { filePath: string; name: string; mtimeMs: number }[] = []
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.jsonl') || name.startsWith('agent-')) continue
        const full = path.join(dir, name)
        const mtime = safeStatMtime(full)
        if (mtime !== null) files.push({ filePath: full, name, mtimeMs: mtime })
      }
      files.sort((a, b) => b.mtimeMs - a.mtimeMs)
      for (const f of files.slice(0, 6)) {
        const entry = readClaudeEntrypoint(f.filePath)
        // 优先匹配 Orca 启动的 Claude 会话（避免被独立 Claude Desktop 窗口抢占）
        const priority = entry === 'orca' || entry === 'cli' ? 1 : 0
        candidates.push({
          agent: 'claude',
          sessionId: f.name.replace(/\.jsonl$/, ''),
          filePath: f.filePath,
          mtimeMs: f.mtimeMs,
          priority
        })
      }
    } catch {
      // ignore
    }
  }

  if (!preferredAgent || preferredAgent === 'codex') {
    let checked = 0
    for (const item of listRecentCodexFiles(homeDir, 5)) {
      if (checked++ >= 25) break
      const meta = readFirstLineJson(item.filePath)
      const pl = (meta?.payload as { cwd?: unknown; thread_source?: unknown } | undefined) ?? {}
      const itemCwd = typeof pl.cwd === 'string' ? pl.cwd : typeof meta?.cwd === 'string' ? meta.cwd : null
      if (itemCwd !== cwd) continue
      // 过滤掉 guardian_review 等非用户主线程
      if (typeof pl.thread_source === 'string' && pl.thread_source !== 'user') continue
      candidates.push({
        agent: 'codex',
        sessionId: extractCodexSessionId(path.basename(item.filePath)),
        filePath: item.filePath,
        mtimeMs: item.mtimeMs,
        priority: 1
      })
      break
    }
  }

  if (!preferredAgent || preferredAgent === 'antigravity') {
    const agy = locateNewestAgyByCwd(cwd, homeDir)
    if (agy) candidates.push({ ...agy, priority: 1 })
  }

  candidates.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority
    return b.mtimeMs - a.mtimeMs
  })
  const best = candidates[0]
  if (!best) return null
  return { agent: best.agent, sessionId: best.sessionId, filePath: best.filePath, mtimeMs: best.mtimeMs }
}
