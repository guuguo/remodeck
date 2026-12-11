---
name: remodeck-model-dispatch
description: Query live model availability, account quotas, health/cooldown status, and user account notes from RemoDeck before dispatching, spawning, or switching to another model or agent CLI (e.g., codex exec, claude -p, gemini, grok, or subagent model routing). Use whenever an agent needs to pick or call another model/account so it never routes to unavailable, rate-limited, exhausted, or disabled models.
---

# RemoDeck 模型与账号调度（remodeck-model-dispatch）

当 Agent 需要**调用其他模型、派发外部 CLI 子任务（如 `codex exec`、`claude -p`、`gemini` 等）或切换模型/账号**时，**必须先读取 RemoDeck 的实时模型与账号状态**，避免调度到已限流、冷却中、额度耗尽、鉴权失效或已停用的模型/账号。

---

## 1. 调度前必查（单命令获取实时状态）

优先使用 `remodeck models`（若尚未加入 PATH，在 RemoDeck 仓库目录下使用 `node scripts/ac-models.mjs`）：

```bash
# 查看所有可用账号、剩余额度、用户备注及支持的模型列表（推荐首选）
remodeck models --available --json

# 查看全部账号（含不可用原因，用于排查为什么某个账号没被选中）
remodeck models --json

# 按指定 provider 或模型名获取最优推荐账号
remodeck models recommend --provider codex --json
remodeck models recommend --model gpt-6.2-sol --json

# 如怀疑额度或健康状态缓存过期，可加 --refresh 强制刷新
remodeck models --available --refresh --json
```

---

## 2. 调度决策规则

拿到 `remodeck models` 输出后，严格按以下规则选择目标账号与模型：

1. **绝不调度到不可用账号**：
   - 仅选择 `available === true`（`dispatchStatus === "available"`）的账号。
   - 若 `dispatchStatus` 为 `cooldown`、`exhausted`、`disabled`、`needs_login`、`not_installed` 或 `unavailable`，必须跳过并改选其他可用账号。
2. **优先读取账号备注（`note`），无备注则看默认信息（`defaultInfo`）**：
   - 若账号有 `note`（`noteSource === "custom"`），说明用户对该账号有明确用途/偏好备注（例如「主力写代码」「仅用于评审」「备用小号」「别用这个跑大任务」），调度时必须优先遵守备注意图。
   - 若 `note` 为空（`noteSource === "default"`），直接使用 `defaultInfo`（别名/邮箱/套餐/线路）+ `quota.summaryText`（剩余额度）+ `health.status` 进行判断。
3. **只选用该账号实际支持的模型**：
   - 从目标账号的 `models` 列表中挑选模型 `id`（或使用 `defaultModel`），不要凭记忆猜测模型名。
4. **按 `dispatchHint` 正确传递环境**：
   - 多开或非默认账号需使用 `dispatchHint.home` 对应的环境变量（例如 `CODEX_HOME='<home>' codex exec ...` 或 `CLAUDE_CONFIG_DIR='<home>' claude -p ...`），避免误用默认配置目录。
   - 若 `health.codexExecMode === true`，说明该 Codex 通道需走官方 `codex exec` 子命令。

---

## 3. 维护账号备注（当用户要求备注或调整偏好时）

用户可以通过 CLI 或 RemoDeck 界面为任意账号添加、修改或清除备注：

```bash
# 设置账号备注（格式为 <provider:profileId>）
remodeck models note codex:codex "主力写代码，额度充足"

# 清除备注，恢复使用默认发现信息
remodeck models note codex:codex --clear
```
