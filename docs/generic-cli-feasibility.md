# RemoDeck 通用 CLI 底座可行性评估

> 评估日期：2026-11-29  
> **最新状态（2026-12-03）**：Layer 2（内置交互终端抽屉 + CLI 预设菜单）与 **Layer 1（[generic-acp-provider.mjs](../src/providers/generic-acp-provider.mjs) + [generic-acp-catalog.mjs](../src/providers/generic-acp-catalog.mjs) + 启动自动扫描接入 + `<dataDir>/custom-clis.json`）均已落地**。  
> 背景：在完成「内置交互终端（`TerminalService` + xterm.js 抽屉）」和「应用内引导登录」之后，进一步评估如何用低维护成本接入更多第三方 AI Coding CLI（如 OpenCode、Gemini CLI、Goose、Kiro、Cline、Mistral Vibe、Aider、Pi 等），而不再每新增一个 CLI 就手写一套定制 Provider。

---

## 1. 现状盘点：RemoDeck 现有 5 个 Provider 的协议形态

| Provider | 通信协议 | 源码体量 / 复杂度 | 关键能力 |
| --- | --- | --- | --- |
| **Codex** (`codex-provider.mjs`) | 私有 JSON-RPC (`codex app-server`) + `exec` 回退 | ~1140 行 + 多个配套模块 | 多账号探测、配额读取、历史直读、OAuth URL 签发 |
| **Claude** (`claude-provider.mjs`) | `stream-json` NDJSON + `~/.claude` 历史/配额读取 | ~900 行 + runner/history | 会话续跑、权限审批、多实例、实时用量 |
| **Antigravity** (`antigravity-provider.mjs`) | **ACP (`agy acp`)** + 本地对话库直读 | ~1250 行 + `antigravity-acp-client.mjs` | 流式回复、Tool Call、Plan 更新、AskQuestion、自动压缩 |
| **Grok** (`grok-provider.mjs`) | 无头 runner + 配置/模型目录读取 | ~500 行 + runner/history | 会话续跑、多配置、模型目录 |
| **Qoder** (`qoder-provider.mjs`) | **ACP (`qoder --acp`)** + 控制端会话索引 | **仅 ~277 行**（复用 `AntigravityAcpClient` 协议规范） | 完整流式对话、工具执行卡片、权限审批、规划模式、中断 |

**核心观察**：
1. **Qoder 的接入实践已经证明可行性**：只要目标 CLI 支持 **ACP (Agent Client Protocol)**，整套 Provider 只需要 **200~300 行**适配代码就能接入 RemoDeck 的全部富文本 UI 能力（手机排版、权限审批卡、排队、`Goal` 模式、执行统计、小精灵巡检）。
2. **非 ACP 的纯 TUI CLI 协议高度碎片化**：Aider、Pi、Cursor CLI、Copilot CLI 等大多只提供交互式终端 TUI 或零散的非标 `--json`，强行把终端字符流抓屏解析成聊天气泡既脆弱又极难维护。

---

## 2. 三层通用底座可行性对比

### 方案 A（Layer 1）：通用 ACP 协议底座（`GenericAcpProvider` + `custom-clis.json`）

- **可行性：高（推荐作为下一阶段正式扩展层）**
- **思路**：把 `QoderProvider` 与 `AntigravityAcpClient` 中的通用 ACP 客户端逻辑抽离为 `src/providers/generic-acp-provider.mjs`，从 `<dataDir>/custom-clis.json` 读取自定义 CLI 定义，动态向 `ProviderHub` 注册 Provider。
- **能保留的全部 RemoDeck 原生能力**：
  - 桌面 & 手机统一对话流、代码块与 Markdown 渲染
  - `session/request_permission` 与命令执行的图形化/手机端审批弹窗
  - 控制端排队（`queued-turns`）、`/goal` 自动推进、`execution-stats` 耗时统计
  - 树状任务关联与小精灵巡检收菜
- **适用范围**：所有实现 ACP stdio server 的 Agent CLI（例如 **OpenCode**、**Gemini CLI**、**Goose**、**Kiro**、**Cline**、**Mistral Vibe**、**Qoder** 及各类自研 ACP Agent）。
- **风险与局限**：
  - 仅能覆盖支持 ACP 的 CLI；对于只在本地存私密历史库的引擎，初次接入会采用像 Qoder 一样的控制端会话镜像（`<provider>-threads.json`）。
  - 个别 CLI 的 ACP 子命令参数或权限字段细节略有差异，需要通过配置字段声明（见下文 Schema）。

### 方案 B（Layer 2）：内置 PTY 终端快捷启动层

- **可行性：极高（已在本次变更 Step 1 落地）**
- **思路**：通过 `src/terminal-service.mjs` 的 `detectInstalledCliPresets()` 自动扫描本机已安装的 CLI（如 `opencode`、`gemini`、`aider`、`pi` 等），在内置交互终端抽屉的 `+` 菜单一键启动真实 PTY。
- **优势**：
  - **零协议适配成本**：任何在终端能跑的工具都能直接跑在 RemoDeck 窗口和远程中继里；
  - 配合**「引用终端输出发给 AI」**按钮，还可以把纯终端 CLI 的报错或产出无缝喂回结构化主会话。
- **定位**：作为非 ACP 工具与交互式操作（如登录、`git rebase`、本地 dev server）的通用兜底方案，不与 Layer 1 冲突。

### 方案 C（Layer 3）：通用 `-p / --print` 无头单次命令封装

- **可行性：低到中（不推荐作为主底座）**
- **问题**：各家无头参数、会话 `--resume` 机制、权限绕过参数与输出格式全不统一，且普遍缺乏交互式 `request_permission` 回调，手机端无法在执行中途点批准，仅适合极少数一次性批处理脚本。

---

## 3. 推荐的 `custom-clis.json` 声明式配置 Schema（供下一阶段参考）

当准备落地 Layer 1（`GenericAcpProvider`）时，只需在 `<dataDir>/custom-clis.json` 约定如下极简配置结构即可免改源码接入新 ACP CLI：

```json
{
  "version": 1,
  "providers": [
    {
      "id": "opencode",
      "label": "OpenCode",
      "binary": "opencode",
      "acpArgs": ["acp"],
      "loginArgs": ["auth", "login"],
      "models": ["auto"],
      "defaultModel": "auto",
      "env": {},
      "capabilities": {
        "images": true,
        "planMode": true,
        "resumeSession": true
      }
    }
  ]
}
```

### 配套接入清单（预计工作量小、零破坏性）
1. **抽离公共 ACP 传输层**：复用现有 `AntigravityAcpClient` / `QoderAcpClient` 的 JSON-RPC stdio 帧解析、`session/new`、`session/load`、`session/prompt`、`session/cancel` 与 `session/request_permission` 映射，消除两套文件之间的重复实现。
2. **动态 Provider 注册**：`ProviderHub` 启动时校验 `id` 不与内建五强（`codex` / `claude` / `antigravity` / `grok` / `qoder`）冲突后注册实例，并同步暴露到 `detectInstalledCliPresets()` 与登录引导卡片。
3. **保留人工/内建专精适配器**：Codex、Claude、Antigravity 仍保留独立深度适配器，确保多账号额度读取、历史库零侵入索引与专属能力不受影响。

---

## 4. 结论

**通用 CLI 底座已实现「双层协同」**：
1. **底层兜底（已落地）**：内置真 PTY 终端抽屉 + CLI 预设菜单，先做到“任何终端 CLI 都能直接在 RemoDeck 内打开与遥控”。
2. **协议升级（已落地）**：已实现 `GenericAcpProvider` + `BUILTIN_ACP_CLI_CATALOG` + `<dataDir>/custom-clis.json`，支持启动时自动扫描本机已安装的 ACP CLI（Gemini CLI / OpenCode / Qwen Code / Kimi Code / CodeBuddy / iFlow CLI / Cline / Goose / Kiro CLI / Auggie / GitHub Copilot / Mistral Vibe）并免重启热扫描接入，保留完整富文本对话、手机端审批、排队、`Goal` 与执行统计。
