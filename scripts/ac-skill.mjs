#!/usr/bin/env node
/**
 * ac-skill: install, inspect, diagnose, or uninstall built-in RemoDeck skills across Claude Code, Codex, and Antigravity.
 *
 *   remodeck skill status [--skill remodeck-memory|remodeck-computer-use|remodeck-usage|remodeck-model-dispatch|all] [--json]
 *   remodeck skill install [--skill ...] [--clients claude,codex,antigravity] [--force]
 *   remodeck skill uninstall [--skill ...] [--clients claude,codex,antigravity]
 *   remodeck skill doctor [--json]
 *   remodeck skill connect-mcp [--clients claude,codex,cursor,droid] [--json]
 */
import os from "node:os";
import {
  connectComputerUseMcp,
  diagnoseComputerUseRuntime,
  getAllSkillsSyncStatus,
  getSkillSyncStatus,
  inspectComputerUseRuntime,
  installAllSkills,
  installSkill,
  uninstallAllSkills,
  uninstallSkill,
} from "../src/skill-sync.mjs";

function parseArgs(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      if ((k === "clients" || k === "home" || k === "skill") && i + 1 < argv.length) flags[k] = argv[++i];
      else flags[k] = true;
    } else {
      pos.push(a);
    }
  }
  return { flags, pos };
}

function formatSingleStatus(status) {
  const lines = [`技能：${status.skillName}（源目录：${status.sourceDir}）`];
  for (const t of status.targets) {
    const state = t.upToDate
      ? "已同步"
      : t.conflict
        ? "已有未托管同名目录"
        : t.installed
          ? "需更新"
          : "未安装";
    lines.push(`- ${t.client.padEnd(12)} ${state} · ${t.path}`);
  }
  return lines.join("\n");
}

function formatRuntimeSummary(runtime) {
  if (!runtime) return "";
  const cua = runtime.runtimes?.cuaDriver;
  const ad = runtime.runtimes?.agentDesktop;
  const lines = [];
  if (cua?.installed) {
    lines.push(`Computer Use 运行时：cua-driver 已就绪（${cua.executable}）`);
  } else if (ad?.installed) {
    lines.push(`Computer Use 运行时：agent-desktop 已就绪（兼容后端：${ad.executable}）；推荐安装 cua-driver：${runtime.installCommand}`);
  } else {
    lines.push(`Computer Use 运行时：未检测到 cua-driver（可执行 ${runtime.installCommand}）`);
  }
  if (runtime.mcpConfigured) {
    const mcpMap = [
      ["Claude", runtime.mcpConfigured.claude],
      ["Codex", runtime.mcpConfigured.codex],
      ["Antigravity", runtime.mcpConfigured.antigravity],
      ["Gemini", runtime.mcpConfigured.gemini],
    ].map(([label, ok]) => `${label}:${ok ? "已接入" : "未接入"}`);
    lines.push(`MCP 连接状态：${mcpMap.join(" | ")}`);
  }
  return lines.join("\n");
}

function formatAllStatus(skills, runtime = null) {
  const blocks = (Array.isArray(skills) ? skills : []).map(formatSingleStatus);
  const runtimeBlock = formatRuntimeSummary(runtime);
  if (runtimeBlock) blocks.push(runtimeBlock);
  return blocks.join("\n\n");
}

async function main() {
  const [cmd = "status", ...rest] = process.argv.slice(2);
  const { flags } = parseArgs(rest);
  const homeDir = flags.home || os.homedir();
  const clients = flags.clients ? String(flags.clients).split(",") : undefined;
  const skillFlag = String(flags.skill || "all").trim();

  if (cmd === "status") {
    if (skillFlag === "all") {
      const all = await getAllSkillsSyncStatus({ homeDir, ...(clients ? { clients } : {}) });
      const runtime = inspectComputerUseRuntime({ homeDir });
      process.stdout.write(
        flags.json
          ? `${JSON.stringify({ ...all, computerUseRuntime: runtime }, null, 2)}\n`
          : `${formatAllStatus(all.skills, runtime)}\n`,
      );
      return;
    }
    const status = await getSkillSyncStatus({ homeDir, skillName: skillFlag, ...(clients ? { clients } : {}) });
    process.stdout.write(flags.json ? `${JSON.stringify(status, null, 2)}\n` : `${formatSingleStatus(status)}\n`);
    return;
  }

  if (cmd === "install") {
    if (skillFlag === "all") {
      const res = await installAllSkills({ homeDir, ...(clients ? { clients } : {}), force: Boolean(flags.force) });
      process.stdout.write(
        flags.json
          ? `${JSON.stringify(res, null, 2)}\n`
          : `${formatAllStatus(res.skills)}\n`,
      );
      return;
    }
    const res = await installSkill({ homeDir, skillName: skillFlag, ...(clients ? { clients } : {}), force: Boolean(flags.force) });
    process.stdout.write(flags.json ? `${JSON.stringify(res, null, 2)}\n` : `${formatSingleStatus(res.status)}\n`);
    return;
  }

  if (cmd === "uninstall") {
    if (skillFlag === "all") {
      const res = await uninstallAllSkills({ homeDir, ...(clients ? { clients } : {}) });
      process.stdout.write(
        flags.json
          ? `${JSON.stringify(res, null, 2)}\n`
          : `${formatAllStatus(res.skills)}\n`,
      );
      return;
    }
    const res = await uninstallSkill({ homeDir, skillName: skillFlag, ...(clients ? { clients } : {}) });
    process.stdout.write(flags.json ? `${JSON.stringify(res, null, 2)}\n` : `${formatSingleStatus(res.status)}\n`);
    return;
  }

  if (cmd === "doctor" || cmd === "diagnose") {
    const res = await diagnoseComputerUseRuntime({ homeDir });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(`${res.summary}\n`);
      if (res.doctor?.raw) process.stdout.write(`${res.doctor.raw}\n`);
      if (res.output) process.stdout.write(`${res.output}\n`);
    }
    return;
  }

  if (cmd === "connect-mcp") {
    const res = await connectComputerUseMcp({ homeDir, ...(clients ? { clients } : {}) });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(`${res.message}\n`);
      if (res.output) process.stdout.write(`${res.output}\n`);
    }
    return;
  }

  throw new Error(`未知子命令：${cmd}（支持 status / install / uninstall / doctor / connect-mcp）`);
}

main().catch((err) => {
  process.stderr.write(`ac-skill: ${err?.message || err}\n`);
  process.exit(1);
});
