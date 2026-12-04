import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'

import { formatCount, formatDuration, formatStatusBarItems, formatTokensCn } from './format'
import { parseAgyTranscript } from './parsers/agy'
import {
  createClaudeState,
  feedClaudeLines,
  finalizeClaudeState,
  parseClaudeTranscript,
  type ClaudeSettingsConfig
} from './parsers/claude'
import { parseCodexTranscript } from './parsers/codex'
import { locateNewestByCwd } from './parsers/locate'
import * as main from './worker'

const DEFAULT_TEST_SETTINGS: ClaudeSettingsConfig = {
  autoCompactWindow: 400_000,
  modelAutoCompact: { 'custom-routed-model': 272_000 },
  envAutoCompactWindow: null,
  envMaxContextTokens: 1_000_000
}

describe('format helpers', () => {
  test('formats duration, counts, and Chinese token units consistently', () => {
    assert.equal(formatDuration(9500), '9s')
    assert.equal(formatDuration(125_000), '2m 5s')
    assert.equal(formatCount(950), '950')
    assert.equal(formatCount(1200), '1.2k')
    assert.equal(formatCount(100_000), '100k')
    assert.equal(formatTokensCn(9500), '9500')
    assert.equal(formatTokensCn(124_000), '12.4 万')
    assert.equal(formatTokensCn(150_000_000), '1.5 亿')
  })
})

describe('Claude parser fixes (B1, B2, H1, H2, M4, M8)', () => {
  test('deduplicates by message.id when requestId is null (3p / routed models)', () => {
    const lines = [
      JSON.stringify({ type: 'user', timestamp: '2026-12-03T07:00:00.000Z', message: { role: 'user', content: 'hi' } }),
      JSON.stringify({ type: 'api-request', id: 'req-ref-1', timestamp: '2026-12-03T07:00:00.200Z' }),
      ...[0, 1, 2].map((blk) =>
        JSON.stringify({
          type: 'assistant',
          entrypoint: 'claude-desktop-3p',
          requestId: null,
          requestRef: 'req-ref-1',
          requestedModel: 'custom-routed-model[1m]',
          apiBlockIndex: blk,
          timestamp: `2026-12-03T07:00:0${blk + 1}.200Z`,
          isSidechain: false,
          message: {
            id: 'msg_same_1',
            model: 'upstream-model-a',
            stop_reason: blk === 2 ? 'end_turn' : null,
            usage: { input_tokens: 100, cache_read_input_tokens: 5000, cache_creation_input_tokens: 200, output_tokens: 450 }
          }
        })
      ),
      JSON.stringify({ type: 'cost-state', totalCostUSD: 16.05, hasUnknownModelCost: true })
    ].join('\n')

    const parsed = parseClaudeTranscript(lines, {
      sessionId: 'sess-3p',
      filePath: '/tmp/sess-3p.jsonl',
      mtimeMs: 1000,
      settings: DEFAULT_TEST_SETTINGS
    })

    // token 不得按 3 个 block 翻倍成 3x
    assert.equal(parsed.inputTokens, 100)
    assert.equal(parsed.cacheReadTokens, 5000)
    assert.equal(parsed.cacheWriteTokens, 200)
    assert.equal(parsed.outputTokens, 450)
    // H2: requestedModel 命中 modelSettings[custom-routed-model]=272000
    assert.equal(parsed.model, 'custom-routed-model[1m]')
    assert.equal(parsed.contextWindow, 272_000)
    // H1: 3p 与 hasUnknownModelCost 下隐藏不可信费用
    assert.equal(parsed.costUsd, null)
    // 450 / 3s = 150 t/s
    assert.equal(Math.round(parsed.turnTps ?? 0), 150)
  })

  test('ignores interrupted/command/compact-summary records and does not count idle 1h gap', () => {
    const lines = [
      JSON.stringify({ type: 'user', timestamp: '2026-12-03T07:00:00.000Z', message: { role: 'user', content: 'task 1' } }),
      JSON.stringify({ type: 'api-request', id: 'r1', timestamp: '2026-12-03T07:00:00.100Z' }),
      JSON.stringify({
        type: 'assistant',
        requestId: 'a1',
        requestRef: 'r1',
        timestamp: '2026-12-03T07:00:10.000Z',
        isSidechain: false,
        message: { model: 'claude-sonnet-5-5', stop_reason: 'tool_use', usage: { input_tokens: 50, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 100 } }
      }),
      JSON.stringify({ type: 'user', timestamp: '2026-12-03T07:00:10.500Z', message: { role: 'user', content: '[Request interrupted by user]' } }),
      JSON.stringify({ type: 'user', timestamp: '2026-12-03T07:05:00.000Z', message: { role: 'user', content: '<command-name>/model</command-name>' } }),
      JSON.stringify({ type: 'user', timestamp: '2026-12-03T07:05:01.000Z', message: { role: 'user', content: '<local-command-stdout>ok</local-command-stdout>' } }),
      JSON.stringify({ type: 'user', isCompactSummary: true, timestamp: '2026-12-03T07:06:00.000Z', message: { role: 'user', content: 'summary' } }),
      // 1 小时后用户再提问
      JSON.stringify({ type: 'user', timestamp: '2026-12-03T08:00:00.000Z', message: { role: 'user', content: 'task 2' } }),
      JSON.stringify({ type: 'api-request', id: 'r2', timestamp: '2026-12-03T08:00:00.100Z' }),
      JSON.stringify({
        type: 'assistant',
        requestId: 'a2',
        requestRef: 'r2',
        timestamp: '2026-12-03T08:00:07.000Z',
        isSidechain: false,
        message: { model: 'claude-sonnet-5-5', stop_reason: 'end_turn', usage: { input_tokens: 60, cache_read_input_tokens: 200, cache_creation_input_tokens: 0, output_tokens: 200 } }
      })
    ].join('\n')

    const parsed = parseClaudeTranscript(lines, {
      sessionId: 'sess-gap',
      filePath: '/tmp/sess-gap.jsonl',
      mtimeMs: Date.parse('2026-12-03T08:00:07.000Z'),
      settings: DEFAULT_TEST_SETTINGS
    })

    // 约 10s + 7s = 17s，绝不允许包含 1 小时（3,600,000ms）空闲
    assert.ok(parsed.totalTurnMs >= 16_000 && parsed.totalTurnMs <= 19_000, `unexpected totalTurnMs: ${parsed.totalTurnMs}`)
    assert.equal(parsed.streaming, false)
  })

  test('handles api_error, synthetic model, max_tokens, compact_boundary, and stale cost-state', () => {
    const lines = [
      JSON.stringify({ type: 'user', timestamp: '2026-12-03T07:00:00.000Z', message: { role: 'user', content: 'go' } }),
      JSON.stringify({ type: 'api-request', id: 'r1', timestamp: '2026-12-03T07:00:00.100Z' }),
      JSON.stringify({
        type: 'assistant',
        requestId: 'a1',
        requestRef: 'r1',
        timestamp: '2026-12-03T07:00:05.000Z',
        isSidechain: false,
        message: { model: 'claude-opus-5-5', stop_reason: 'max_tokens', usage: { input_tokens: 1000, cache_read_input_tokens: 200_000, cache_creation_input_tokens: 0, output_tokens: 500 } }
      }),
      JSON.stringify({ type: 'cost-state', totalCostUSD: 0.88 }),
      // compact_boundary 之后立即降到 postTokens，且后续又有一条 <synthetic> 错误和普通 assistant（让 cost-state 过期）
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        timestamp: '2026-12-03T07:00:06.000Z',
        compactMetadata: { postTokens: 21_500 }
      }),
      JSON.stringify({
        type: 'assistant',
        requestId: 'syn1',
        timestamp: '2026-12-03T07:00:07.000Z',
        isSidechain: false,
        message: { model: '<synthetic>', stop_reason: 'stop_sequence', usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 } }
      }),
      JSON.stringify({
        type: 'system',
        subtype: 'api_error',
        timestamp: '2026-12-03T07:00:08.000Z'
      })
    ].join('\n')

    const parsed = parseClaudeTranscript(lines, {
      sessionId: 'sess-compact',
      filePath: '/tmp/sess-compact.jsonl',
      mtimeMs: Date.parse('2026-12-03T07:00:08.000Z'),
      settings: DEFAULT_TEST_SETTINGS
    })

    assert.equal(parsed.model, 'claude-opus-5-5')
    assert.equal(parsed.contextTokens, 21_500)
    assert.equal(parsed.contextWindow, 400_000)
    assert.equal(parsed.streaming, false)
    // 未产生新真实 assistant 时 cost-state 依然有效
    assert.equal(parsed.costUsd, 0.88)

    // 再增量追加一条真实 assistant，cost-state 变为过期
    const state = createClaudeState()
    feedClaudeLines(state, lines.split('\n'))
    feedClaudeLines(state, [
      JSON.stringify({
        type: 'assistant',
        requestId: 'a2',
        timestamp: '2026-12-03T07:01:00.000Z',
        isSidechain: false,
        message: { model: 'claude-opus-5-5', stop_reason: 'end_turn', usage: { input_tokens: 100, cache_read_input_tokens: 21500, cache_creation_input_tokens: 0, output_tokens: 50 } }
      })
    ])
    const updated = finalizeClaudeState(state, { sessionId: 'sess-compact', filePath: '/tmp/sess-compact.jsonl', mtimeMs: 9999, settings: DEFAULT_TEST_SETTINGS })
    assert.equal(updated.costUsd, null)
    assert.equal(updated.outputTokens, 550)
  })
})

describe('Codex & AGY parser fixes (H5, H6, M1, M2, M5)', () => {
  test('parses Codex time_to_first_token_ms, duration_ms, and turn_aborted', () => {
    const lines = [
      JSON.stringify({ type: 'session_meta', timestamp: '2026-12-03T07:10:00.000Z', payload: { id: 'codex-1', cwd: '/repo' } }),
      JSON.stringify({ type: 'turn_context', timestamp: '2026-12-03T07:10:00.050Z', payload: { model: 'gpt-5-codex', cwd: '/repo' } }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-03T07:10:00.100Z',
        payload: { type: 'task_started', turn_id: 't1', model_context_window: 950_000 }
      }),
      JSON.stringify({ type: 'response_item', timestamp: '2026-12-03T07:10:03.100Z', payload: { type: 'message', role: 'assistant' } }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-03T07:10:03.110Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 10000, cached_input_tokens: 8000, cache_write_input_tokens: 0, output_tokens: 200 },
            last_token_usage: { input_tokens: 10000, cached_input_tokens: 8000, cache_write_input_tokens: 0, output_tokens: 200 },
            model_context_window: 950_000
          }
        }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-03T07:10:03.150Z',
        payload: { type: 'task_complete', turn_id: 't1', duration_ms: 3050, time_to_first_token_ms: 1000 }
      }),
      // 第二轮被用户中断（turn_aborted）
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-03T07:11:00.000Z',
        payload: { type: 'task_started', turn_id: 't2', model_context_window: 950_000 }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-03T07:11:04.000Z',
        payload: { type: 'turn_aborted', turn_id: 't2', reason: 'interrupted', duration_ms: 4000 }
      })
    ].join('\n')

    const parsed = parseCodexTranscript(lines, {
      sessionId: 'codex-1',
      filePath: '/tmp/codex.jsonl',
      mtimeMs: 2000
    })

    assert.equal(parsed.ttftMs, 1000)
    // 第一轮 200 tokens / (3000ms - 1000ms TTFT) = 100 t/s
    assert.equal(Math.round(parsed.turnTps ?? 0), 100)
    assert.equal(parsed.totalTurnMs, 7050)
    assert.equal(parsed.turnMs, 4000)
    assert.equal(parsed.streaming, false)
  })

  test('locates Codex session by cwd even when session_meta line exceeds 4KB and ignores guardian_review', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-stats-test-'))
    try {
      const now = new Date()
      const dir = path.join(
        tmpHome,
        '.codex',
        'sessions',
        String(now.getFullYear()),
        String(now.getMonth() + 1).padStart(2, '0'),
        String(now.getDate()).padStart(2, '0')
      )
      fs.mkdirSync(dir, { recursive: true })
      const padding = 'x'.repeat(16_000)
      const userId = '11111111-1111-4111-8111-111111111111'
      const reviewId = '22222222-2222-4222-8222-222222222222'
      const userFile = path.join(dir, `rollout-2026-12-03T10-00-00-${userId}.jsonl`)
      const reviewFile = path.join(dir, `rollout-2026-12-03T10-05-00-${reviewId}.jsonl`)

      fs.writeFileSync(
        userFile,
        JSON.stringify({ type: 'session_meta', payload: { id: userId, base_instructions: padding, cwd: '/my/repo', thread_source: 'user' } }) + '\n'
      )
      fs.writeFileSync(
        reviewFile,
        JSON.stringify({ type: 'session_meta', payload: { id: reviewId, base_instructions: padding, cwd: '/my/repo', thread_source: 'guardian_review' } }) + '\n'
      )

      const found = locateNewestByCwd('/my/repo', 'codex', tmpHome)
      assert.equal(found?.sessionId, userId)
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true })
    }
  })

  test('estimates AGY final step before USER_INPUT and leaves ttftMs null', () => {
    const lines = [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: '2026-12-03T07:20:00Z' }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-03T07:20:01Z',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 1000,
        cache_read_tokens: 0,
        output_tokens: 500,
        tool_calls: [{ name: 'read_file' }]
      }),
      JSON.stringify({ step_index: 3, type: 'GENERIC', created_at: '2026-12-03T07:20:06Z' }),
      JSON.stringify({
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-03T07:20:07Z',
        model: 'gemini-4-hydrogen-high',
        input_tokens: 500,
        cache_read_tokens: 1500,
        output_tokens: 300,
        tool_calls: []
      }),
      // 第二轮紧跟在最终回答后
      JSON.stringify({ step_index: 5, type: 'USER_INPUT', created_at: '2026-12-03T07:30:00Z' })
    ].join('\n')

    const parsed = parseAgyTranscript(lines, {
      sessionId: 'agy-1',
      filePath: '/tmp/transcript.jsonl',
      mtimeMs: Date.parse('2026-12-03T07:30:00Z')
    })

    assert.equal(parsed.ttftMs, null)
    // 第一步 500 tokens / 5s = 100 t/s；末步 300 tokens 按均速估算约 3s → 第 1 轮合计约 10s
    assert.ok(parsed.totalTurnMs >= 9500 && parsed.totalTurnMs <= 10_500)
    assert.ok(parsed.note?.includes('末步含估算'))
  })
})

describe('statusBar formatting and worker state machine (H3, H4, M4)', () => {
  test('defaults to 4 minimal items (方案一) and restores hidden items via config toggles', () => {
    const sampleStats = {
      agent: 'claude' as const,
      sessionId: '12345678',
      filePath: '/tmp/a.jsonl',
      model: 'claude-sonnet-5-5',
      cwd: '/repo',
      startedAt: 0,
      updatedAt: 5000,
      streaming: true,
      tps: null,
      turnTps: 80,
      ttftMs: 1200,
      activeTurnStartedAt: 1000,
      lastActivityAt: 2000,
      turnMs: 3000,
      totalTurnMs: 10_000,
      contextTokens: 100_000,
      contextWindow: 400_000,
      inputTokens: 1000,
      cacheReadTokens: 9000,
      cacheWriteTokens: 0,
      outputTokens: 5000,
      costUsd: 0.45
    }

    // 默认方案一：只开 速度、上下文、缓存命中、本轮，其余隐藏
    const minimal = formatStatusBarItems({
      stats: sampleStats,
      streaming: true,
      liveMs: null,
      workspaceName: 'daily'
    })
    assert.equal(minimal.find((p) => p.id === 'speed')?.text, '实时 -')
    assert.equal(minimal.find((p) => p.id === 'speed')?.visible, true)
    assert.equal(minimal.find((p) => p.id === 'ttft')?.visible, false)
    assert.equal(minimal.find((p) => p.id === 'context')?.visible, true)
    assert.equal(minimal.find((p) => p.id === 'cache')?.visible, true)
    assert.equal(minimal.find((p) => p.id === 'token')?.visible, false)
    assert.equal(minimal.find((p) => p.id === 'cost')?.visible, false)
    assert.equal(minimal.find((p) => p.id === 'turn-time')?.text, '本轮 3s')
    assert.equal(minimal.find((p) => p.id === 'total-time')?.visible, false)

    // 全部打开后与原版 8 项齐平
    const full = formatStatusBarItems({
      stats: sampleStats,
      streaming: true,
      liveMs: 3000,
      workspaceName: 'daily',
      config: {
        refreshMode: 'live',
        showTtft: true,
        showTokens: true,
        showCost: true,
        showTotalTime: true
      }
    })
    assert.equal(full.find((p) => p.id === 'ttft')?.text, '首字 1.2s')
    assert.equal(full.find((p) => p.id === 'token')?.text, 'token 1.5 万')
    assert.equal(full.find((p) => p.id === 'cost')?.text, '$0.450')
    assert.equal(full.find((p) => p.id === 'total-time')?.text, '累计 13s')
    for (const p of full) assert.equal(p.tone ?? 'neutral', 'neutral')
  })

  test('sets context tone to warning at 200k and danger at 300k', () => {
    const base: ParsedSessionStats = {
      agent: 'claude',
      sessionId: 'tone-test',
      filePath: '/tmp/tone.jsonl',
      model: 'claude-sonnet-4-6',
      cwd: '/repo',
      startedAt: 1000,
      updatedAt: 2000,
      streaming: false,
      tps: 50,
      turnTps: 50,
      ttftMs: 500,
      activeTurnStartedAt: null,
      lastActivityAt: 2000,
      turnMs: 1000,
      totalTurnMs: 1000,
      contextTokens: 0,
      contextWindow: 1_000_000,
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 50,
      costUsd: null
    }

    const getContextTone = (tokens: number | null) =>
      formatStatusBarItems({
        stats: { ...base, contextTokens: tokens },
        streaming: false,
        liveMs: null,
        workspaceName: 'daily'
      }).find((p) => p.id === 'context')?.tone

    assert.equal(getContextTone(null), 'neutral')
    assert.equal(getContextTone(199_999), 'neutral')
    assert.equal(getContextTone(200_000), 'warning')
    assert.equal(getContextTone(299_999), 'warning')
    assert.equal(getContextTone(300_000), 'danger')
    assert.equal(getContextTone(500_000), 'danger')
  })

  test('ignores unrelated unsupported agent working state and stops ticking on done', async () => {
    let claudeState: 'working' | 'waiting' | 'done' = 'done'
    const host = mockHost({
      results: {
        'workspace.list': { workspaces: [] },
        'workspace.readContext': { workspaceId: 'ws-none', branch: 'main', displayName: 'demo', terminals: [] },
        'agents.list': () => ({
          agents: [
            {
              terminalId: 't1',
              title: 'pi',
              agent: 'pi',
              state: 'working',
              stateStartedAt: Date.now() - 10_000,
              sessionId: null,
              task: null
            },
            {
              terminalId: 't2',
              title: 'claude',
              agent: 'claude',
              state: claudeState,
              stateStartedAt: Date.now() - 5000,
              sessionId: null,
              task: null
            }
          ]
        }),
        'statusBar.update': { ok: true }
      }
    })
    const worker = await mountWorker(main, { host })
    try {
      assert.deepEqual(worker.refusals, [])
      // 只有不受支持的 pi 在 working 而 claude=done 时，不得进入走表（无会话默认隐藏）
      const updates = host.callsOf('statusBar.update') as { id: string; text?: string; visible?: boolean }[]
      assert.equal([...updates].reverse().find((u) => u.id === 'turn-time')?.visible, false)

      claudeState = 'done'
      await worker.emit('agent.status.changed', {
        workspaceId: 'ws-other',
        paneKey: 'pane-1',
        state: 'done',
        receivedAt: Date.now()
      })
      assert.equal(await worker.command('session-stats.refresh'), 'refreshed')
    } finally {
      await worker.deactivate()
    }
  })

  test('does not fall back to older cwd session when a new conversation has not written anything yet', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-stats-new-chat-'))
    const wsDir = path.join(tmpHome, 'repo')
    fs.mkdirSync(wsDir, { recursive: true })
    const claudeDir = path.join(tmpHome, '.claude', 'projects', wsDir.replace(/[^A-Za-z0-9]/g, '-'))
    fs.mkdirSync(claudeDir, { recursive: true })
    const oldFile = path.join(claudeDir, 'old-session.jsonl')
    fs.writeFileSync(
      oldFile,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-03T07:00:00.000Z', message: { role: 'user', content: 'old' } }),
        JSON.stringify({
          type: 'assistant',
          requestId: 'old-req',
          timestamp: '2026-12-03T07:00:05.000Z',
          isSidechain: false,
          message: {
            model: 'claude-sonnet-5-5',
            stop_reason: 'end_turn',
            usage: { input_tokens: 1000, cache_read_input_tokens: 9000, cache_creation_input_tokens: 0, output_tokens: 200 }
          }
        })
      ].join('\n'),
      'utf8'
    )
    const oldTime = new Date(Date.now() - 60_000)
    fs.utimesSync(oldFile, oldTime, oldTime)

    const origHome = process.env.HOME
    process.env.HOME = tmpHome
    try {
      const host = mockHost({
        results: {
          'workspace.list': { workspaces: [{ id: 'ws-1', name: 'repo', branch: 'main', path: wsDir }] },
          'workspace.readContext': { workspaceId: 'ws-1', branch: 'main', displayName: 'repo', terminals: [] },
          'agents.list': () => ({
            agents: [
              {
                terminalId: 't-new',
                title: 'claude',
                agent: 'claude',
                state: 'waiting',
                stateStartedAt: Date.now(),
                sessionId: 'brand-new-empty-session',
                task: null
              }
            ]
          }),
          'statusBar.update': { ok: true }
        }
      })
      const worker = await mountWorker(main, { host })
      try {
        const updates = host.callsOf('statusBar.update') as { id: string; text?: string; visible?: boolean }[]
        const lastContext = [...updates].reverse().find((u) => u.id === 'context')
        assert.equal(lastContext?.visible, false)
        assert.equal(lastContext?.text, undefined)
      } finally {
        await worker.deactivate()
      }

      // agents.list 为空（例如新开空对话尚未触发任何 agent）时，也不得捞取历史会话
      const emptyHost = mockHost({
        results: {
          'workspace.list': { workspaces: [{ id: 'ws-1', name: 'repo', branch: 'main', path: wsDir }] },
          'workspace.readContext': { workspaceId: 'ws-1', branch: 'main', displayName: 'repo', terminals: [] },
          'agents.list': () => ({ agents: [] }),
          'statusBar.update': { ok: true }
        }
      })
      const emptyWorker = await mountWorker(main, { host: emptyHost })
      try {
        const updates = emptyHost.callsOf('statusBar.update') as { id: string; text?: string; visible?: boolean }[]
        const lastContext = [...updates].reverse().find((u) => u.id === 'context')
        assert.equal(lastContext?.visible, false)
        assert.equal(lastContext?.text, undefined)
      } finally {
        await emptyWorker.deactivate()
      }
    } finally {
      process.env.HOME = origHome
      fs.rmSync(tmpHome, { recursive: true, force: true })
    }
  })
})
