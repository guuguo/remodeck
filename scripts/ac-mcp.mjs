#!/usr/bin/env node
/**
 * ac-mcp: Standalone stdio MCP server for RemoDeck shared memory, task tree, and optional read-only workspace access.
 *
 *   remodeck mcp [--data-dir <dir>] [--vault <path>] [--allow-workspace <dir>] [--read-only]
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { defaultDataDir } from "../src/instance-identity.mjs";
import { createMcpDispatcher, loadMcpConfig, startStdioMcpServer } from "../src/mcp-server.mjs";
import { defaultVaultPath, MemoryVault, resolveVaultPath } from "../src/memory-vault.mjs";
import { TaskStore } from "../src/task-store.mjs";

function parseArgs(argv) {
  const flags = { allowWorkspace: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--data-dir" && i + 1 < argv.length) flags.dataDir = argv[++i];
    else if (a === "--vault" && i + 1 < argv.length) flags.vault = argv[++i];
    else if (a === "--allow-workspace" && i + 1 < argv.length) flags.allowWorkspace.push(resolve(argv[++i]));
    else if (a === "--read-only") flags.readOnly = true;
    else if (a === "--help" || a === "-h") flags.help = true;
  }
  return flags;
}

const flags = parseArgs(process.argv.slice(2));
if (flags.help) {
  process.stdout.write("用法：remodeck mcp [--data-dir <dir>] [--vault <path>] [--allow-workspace <dir>] [--read-only]\n");
  process.exit(0);
}

const dataDir = flags.dataDir ? resolve(flags.dataDir) : defaultDataDir();
const taskStore = new TaskStore({ dataDir });

async function getVault() {
  if (flags.vault) return new MemoryVault(resolve(flags.vault));
  const explicit = await resolveVaultPath({ env: process.env, dataDir }).catch(() => "");
  const root = explicit || defaultVaultPath(dataDir);
  if (!root || !existsSync(root)) {
    return root ? new MemoryVault(root) : null;
  }
  return new MemoryVault(root);
}

async function getConfig() {
  const base = await loadMcpConfig(dataDir);
  if (flags.allowWorkspace.length > 0) {
    return {
      ...base,
      allowWorkspaceRead: true,
      allowedRoots: [...new Set([...(base.allowedRoots || []), ...flags.allowWorkspace])],
    };
  }
  return base;
}

const dispatcher = createMcpDispatcher({
  dataDir,
  getVault,
  getTaskStore: async () => taskStore,
  getConfig,
  readOnly: Boolean(flags.readOnly),
});

startStdioMcpServer({ dispatcher });
