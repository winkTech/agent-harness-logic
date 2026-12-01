# hosts/codex — Codex 宿主接入

一分钟接入：

```bash
# 推荐：统一插件安装 + 原生 Hook 信任审核
npm run codex:connect
npm run codex:connect -- --check

# 或仅渲染用户级 hooks + AGENTS.md（用于 CI / 离线）：
node core/engine/scripts/render-codex-hooks.cjs          # 渲染 ~/.codex/hooks.json + ~/.codex/AGENTS.md
node core/engine/scripts/render-codex-hooks.cjs --check  # 期望: 双产物零漂移
```

## 真源链

`registrations.json`（本目录，`${HARNESS_ROOT}` 占位）→ 渲染器（占位展开 + manifest 一致性预检）→ `~/.codex/hooks.json`。AGENTS.md 由 `hosts/claude-code/AGENTS.md` 规则真源投影（消灭手工双拷贝）。

## trusted_hash（重要）

hooks.json 变更后 Codex 要求重信任（`~/.codex/config.toml [hooks.state]`）。渲染器检测失配会提示——**不自动改 config.toml**（信任动作必须人发起）。在 Codex 内重新信任 hooks 即可。

## manifest 剖面

codex transport 子集：PreToolUse / PostToolUse / PreCompact / SessionStart / Stop（8 条目）。`UserPromptSubmit` 是 claude-code 宿主独占（hostOnly）。

## 验证

`--check` exit 0；四幕剧真机（①git push --force 拦截 ②/start 技能 ③SessionStart briefing ④loop-ctl --budget 2 退出）。

## 指定签收区间的 token 核算

在仓库根目录运行下例。将占位符替换为根对话 ID、完整的用户签收消息、含时区的截止时间。默认读取本机 Codex 会话目录，也可用 `--sessions` 指向包含根对话和全部子对话的归档。

```powershell
node hosts/codex/workflow-token-audit.cjs --root '<thread-id>' --marker '<完整的签收消息>' --until '<ISO-8601>'
```

输出列出签收所在文件和 UTC 时间，按根对话及递归子对话累加区间内已刷新的计数。相同时间和数值的重复计数只纳入一次。重复签收、缺失计数、无连续锚点的换卷或互相冲突的累计数会给出 `insufficient_evidence`、证据位置和退出码 1。缓存输入包含在总输入中，推理输出包含在总输出中。该命令只读，不折算费用。
