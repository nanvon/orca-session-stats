# Session Stats (Orca Plugin)

在 Orca 主窗口底部状态栏显示当前聚焦工作区中 **Claude Code**、**Codex** 与 **Antigravity CLI (agy)** 会话的数据指标；默认采用**方案一（极简省电 4 项、纯事件驱动无定时器）**，所有精简掉的字段和实时走表均可在 Orca **Settings → Plugins → Session Stats** 里随时开关恢复，无需改代码。

## 默认显示（4 项 · 纯事件驱动）

- **生成速度**：`实时 xx t/s` / `本轮 xx t/s`
- **上下文占用**：`上下文 已用/窗口 百分比`
- **缓存命中率**：`缓存命中 xx%`
- **本轮耗时**：`本轮 xx`（写盘或轮次结束时更新，默认不每秒跳秒）

## 可配置项（在 Orca 设置中实时生效）

- `refreshMode`：刷新模式（默认 `event` 纯事件无定时器；可选 `live` 在生成中开启 1s 跳秒与 500ms 增量检测，空闲后仍自动停表）
- `enableCwdFallback`：按工作区目录兜底匹配会话（默认 `true`，仅切换工作区或手动刷新时扫描并缓存；关闭后只追踪 Orca 上报 `sessionId` 的会话）
- `showSpeed` / `showContext` / `showCache` / `showTurnTime`（默认开启）
- `showTtft` / `showTokens` / `showCost` / `showTotalTime`（默认关闭，需要时一键打开即可）
- `hideWhenIdle`：当前工作区无匹配会话时隐藏全部状态栏条目（默认 `true`）

## 开发与加载

```bash
orca plugin validate .
orca plugin test .
orca plugin dev load .
```
