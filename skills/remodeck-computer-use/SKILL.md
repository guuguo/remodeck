---
name: remodeck-computer-use
description: Cross-platform background desktop and native app automation (macOS, Windows, Linux) for AI coding agents. Prefers MIT-licensed Cua Driver (MCP tools or `cua-driver call` CLI) using OS Accessibility trees + window screenshots without stealing mouse/keyboard focus, with `agent-desktop` CLI as a fallback.
---

# Cross-Platform Computer Use (`remodeck-computer-use`)

Control native desktop applications across **macOS**, **Windows**, and **Linux** reliably using **OS Accessibility Trees** (`cua-driver` preferred, `agent-desktop` fallback) instead of blind foreground pixel clicking.

---

## 1. Tool Choice Hierarchy

1. **Web pages / web apps**: Prefer your browser automation tool (Playwright, Chrome CDP, etc.) when inspecting or controlling standard browser tabs.
2. **Terminal / CLI / local files**: Prefer shell commands and file tools directly — never automate a terminal window via GUI clicks when a direct command exists.
3. **Native desktop apps (macOS / Windows / Linux)**:
   - **Preferred backend (`cua-driver`, MIT)**: Use mounted `cua-driver` MCP tools (`list_apps`, `list_windows`, `get_window_state`, `click`, `type_text`, `press_key`, `hotkey`, `scroll`) first; if MCP tools are not mounted in the current session, invoke `cua-driver call <tool> '<json>'`. It operates **in the background by default** (`delivery_mode: "background"`) without stealing the user's cursor or window focus.
   - **Fallback backend (`agent-desktop`)**: If `cua-driver` is not installed, check `agent-desktop status` and use its accessibility-ref CLI loop.

---

## 2. Preferred Backend: `cua-driver` (MCP + CLI)

### Preflight & Permissions

1. Check if `cua-driver` MCP tools are already available in your tool list. If not, check CLI readiness:
   ```bash
   cua-driver doctor
   ```
2. **If `cua-driver` is not installed**:
   - macOS / Linux: `/bin/bash -c "$(curl -fsSL https://cua.ai/driver/install.sh)"` (or install in RemoDeck Settings → 扩展与桥接; advanced troubleshooting under 记忆与技能).
   - Windows (PowerShell): `irm https://cua.ai/driver/install.ps1 | iex`
3. **macOS TCC permissions** (Accessibility + Screen Recording):
   - Check status: `cua-driver permissions status`
   - If missing, ask the user to run `cua-driver permissions grant` and approve permissions for `CuaDriver` / `Cua Spaces` in System Settings. **Never** attempt to bypass OS TCC/permission dialogs.
4. **Windows session requirement**:
   - `cua-driver` must run inside an **active interactive desktop session** (Session 1+ with an attached desktop), not Session 0 services or disconnected RDP.
5. **License & privilege boundaries**:
   - Use standard `cua-driver` (MIT) only. Do **not** install AGPL `cua-perception` or pass `--grant existing-profile` / `--dangerously-bypass-approvals` unless the user explicitly requested and authorized it.

### Core Observe → Act → Verify Loop (`cua-driver`)

Prefer **MCP tool calls** when mounted; equivalent CLI syntax is shown beside each step.

1. **Discover apps & target window (`pid`, `window_id`)**:
   - MCP: `list_apps` / `list_windows`
   - CLI: `cua-driver call list_windows '{"app":"Calculator"}'`
2. **Observe window accessibility tree + screenshot together**:
   - MCP: `get_window_state` with `{ "pid": <pid>, "window_id": <window_id> }`
   - CLI: `cua-driver call get_window_state '{"pid":1234,"window_id":567}'`
   - Prefer acting on returned **`element_token`** identifiers rather than raw pixel coordinates.
3. **Act in background (`delivery_mode: "background"`)**:
   - Target `{ "kind": "window", "pid": <pid>, "window_id": <window_id> }` and pass `element_token` whenever available:
     - `click`, `double_click`, `right_click`, `scroll`
     - `type_text`, `press_key`, `hotkey`
   - CLI example:
     ```bash
     cua-driver call click '{"target":{"kind":"window","pid":1234,"window_id":567},"element_token":"...","delivery_mode":"background"}'
     ```
4. **Verify after acting**:
   - Re-call `get_window_state` after state-changing actions to verify the UI actually updated (especially inside Electron/Catalyst/custom web renderers, where synthetic keystrokes or hotkeys may report `unverifiable` or multi-line `\n` in `type_text` may submit prematurely).
5. **Background fallback (`foreground` / pixel coords)**:
   - Only when an app (e.g. Canvas/WebGL surface, game, or focus-polling Electron renderer) rejects background events or lacks accessibility nodes, fall back to `delivery_mode: "foreground"` or screenshot-derived coordinates, and **inform the user before touching foreground focus or pointer**.

---

## 3. Fallback Backend: `agent-desktop` CLI

When `cua-driver` is unavailable and `agent-desktop status` succeeds, follow a strict **snapshot → act on ref → re-snapshot** loop (`@<snapshot_id>:<element_id>`):

```bash
agent-desktop list-apps
agent-desktop snapshot --app "AppName" -i --compact
# Dense Electron/IDE windows:
agent-desktop snapshot --skeleton --app "AppName" -i --compact
agent-desktop snapshot --root @s8f3k2p9:e3 -i --compact

agent-desktop click @s8f3k2p9:e8
printf '%s' "text to enter" | agent-desktop type @s8f3k2p9:e12 --stdin
agent-desktop snapshot --app "AppName" -i --compact
```

- Re-snapshot on `STALE_REF`; pass `--window-id <id>` on `AMBIGUOUS_TARGET`; use `agent-desktop screenshot` + `--headed` only as a last resort after informing the user.

---

## 4. Safety, Privacy, and Human-Handoff Gates

- **Protect private desktop data**: Accessibility trees, screenshots, and clipboard contents can contain sensitive personal or credential data. Never echo secrets in replies, commit them, or transmit them externally; pass sensitive input via `--stdin` (CLI) or avoid logging raw payloads.
- **Confirm irreversible or external actions**: Before clicking or submitting actions that send messages/emails, delete data, transfer funds, modify production systems, or approve OAuth grants on the user's behalf, stop and obtain explicit user confirmation.
- **Never bypass security gates**: Never attempt to solve or bypass CAPTCHAs, MFA prompts, OS keychain/password dialogs, or login walls. Pause and hand off to the user (for example via RemoDeck's `remodeck verify` human-verification panel when available).
