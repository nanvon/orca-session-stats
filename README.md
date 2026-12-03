# Session Stats (Orca Plugin)

在 Orca 底部状态栏显示当前工作区 **Claude Code**、**Codex** 与 **Antigravity CLI (agy)** 会话的实时统计信息。

## 显示指标

默认只显示精简 4 项，无会话时自动隐藏：

- **生成速度**：当前步或本轮输出速率（`t/s`）
- **上下文占用**：已用上下文 / 窗口上限及百分比
- **缓存命中率**：累计缓存读取占总输入的百分比
- **本轮耗时**：当前轮或最近一轮执行耗时

以下指标可在设置中按需开启：

- 首字时间（TTFT）
- 累计 token
- 会话花费（仅直连 Claude 退出写盘后有可信值）
- 累计耗时

## 安装

### 从 GitHub 安装

```bash
orca plugin install https://github.com/nanvon/orca-session-stats.git
```

### 本地开发加载

```bash
git clone https://github.com/nanvon/orca-session-stats.git
cd orca-session-stats
orca plugin dev load .
```

## 设置说明

在 Orca **Settings → Plugins → Session Stats** 中可实时调整：

- `refreshMode`：刷新模式，默认 `event`（纯事件驱动，无后台定时器）；可选 `live`（生成中每秒跳秒）
- `enableCwdFallback`：按工作区目录兜底匹配会话（默认开启，支持空白终端手动运行 CLI 或匹配 AGY 原生会话）
- `hideWhenIdle`：当前工作区无活跃会话时隐藏状态栏条目（默认开启）
- 各项指标的显示开关

## 校验与测试

```bash
orca plugin validate .
orca plugin test .
```

## License

[MIT](LICENSE)
