import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  BUILTIN_SKILLS,
  COMPUTER_USE_SKILL_NAME,
  connectComputerUseMcp,
  diagnoseComputerUseRuntime,
  enableComputerUse,
  getAllSkillsSyncStatus,
  getSkillSyncStatus,
  inspectComputerUseRuntime,
  installAllSkills,
  installComputerUseRuntime,
  installSkill,
  launchComputerUsePermissionsGuide,
  resolveComputerUseAcpMcpServers,
  SKILL_NAME,
  uninstallAllSkills,
  uninstallSkill,
  USAGE_SKILL_NAME,
} from "../src/skill-sync.mjs";

test("skill-sync installs, inspects, preserves unmanaged skills, and cleanly uninstalls", async (t) => {
  const homeDir = await mkdtemp(join(os.tmpdir(), "ac-skill-home-"));
  t.after(() => rm(homeDir, { recursive: true, force: true }));

  const initial = await getSkillSyncStatus({ homeDir });
  assert.equal(initial.sourceExists, true);
  assert.equal(initial.targets.every((x) => !x.installed), true);

  // Pre-seed an unmanaged claude skill directory with the same name.
  const claudeUnmanaged = join(homeDir, ".claude", "skills", SKILL_NAME);
  await mkdir(claudeUnmanaged, { recursive: true });
  await writeFile(join(claudeUnmanaged, "SKILL.md"), "user custom skill");

  const installed = await installSkill({ homeDir });
  const byClient = new Map(installed.results.map((r) => [r.client, r]));
  assert.equal(byClient.get("claude").action, "skipped_unmanaged");
  assert.equal(byClient.get("codex").action, "installed");
  assert.equal(byClient.get("antigravity").action, "installed");
  assert.equal(await readFile(join(claudeUnmanaged, "SKILL.md"), "utf8"), "user custom skill");

  const afterStatus = await getSkillSyncStatus({ homeDir });
  const statusMap = new Map(afterStatus.targets.map((x) => [x.client, x]));
  assert.equal(statusMap.get("claude").conflict, true);
  assert.equal(statusMap.get("codex").upToDate, true);
  assert.equal(statusMap.get("antigravity").upToDate, true);

  // Uninstall removes managed targets only; unmanaged directory stays untouched.
  const removed = await uninstallSkill({ homeDir });
  const remMap = new Map(removed.results.map((r) => [r.client, r]));
  assert.equal(remMap.get("claude").action, "skipped_unmanaged");
  assert.equal(remMap.get("codex").action, "removed");
  assert.equal(remMap.get("antigravity").action, "removed");
  assert.equal(await readFile(join(claudeUnmanaged, "SKILL.md"), "utf8"), "user custom skill");
  await assert.rejects(lstat(join(homeDir, ".codex", "skills", SKILL_NAME)));
});

test("skill-sync copy mode writes managed marker and cleans up on uninstall", async (t) => {
  const homeDir = await mkdtemp(join(os.tmpdir(), "ac-skill-copy-"));
  t.after(() => rm(homeDir, { recursive: true, force: true }));

  const res = await installSkill({ homeDir, clients: ["codex"], preferCopy: true });
  assert.equal(res.results[0].mode, "copy");
  const status = await getSkillSyncStatus({ homeDir, clients: ["codex"] });
  assert.equal(status.targets[0].managed, true);
  assert.equal(status.targets[0].upToDate, true);

  const uninstalled = await uninstallSkill({ homeDir, clients: ["codex"] });
  assert.equal(uninstalled.results[0].action, "removed");
});

test("skill-sync manages all built-in skills and inspects cua-driver, agent-desktop fallback, and MCP configs", async (t) => {
  const homeDir = await mkdtemp(join(os.tmpdir(), "ac-skill-all-"));
  t.after(() => rm(homeDir, { recursive: true, force: true }));

  assert.ok(BUILTIN_SKILLS.includes(COMPUTER_USE_SKILL_NAME));
  assert.ok(BUILTIN_SKILLS.includes(USAGE_SKILL_NAME));

  const installed = await installAllSkills({ homeDir, clients: ["codex", "antigravity"] });
  assert.equal(installed.skills.length, BUILTIN_SKILLS.length);
  for (const s of installed.skills) {
    assert.equal(s.sourceExists, true);
    assert.equal(
      s.targets.filter((x) => ["codex", "antigravity"].includes(x.client)).every((x) => x.upToDate),
      true,
    );
  }

  const allStatus = await getAllSkillsSyncStatus({ homeDir, clients: ["codex"] });
  assert.deepEqual(allStatus.skills.map((s) => s.skillName), BUILTIN_SKILLS);
  assert.equal(allStatus.skills[1].targets[0].upToDate, true);
  assert.equal(allStatus.skills[2].targets[0].upToDate, true);

  // Missing both runtimes -> recommends cua-driver
  const missingRuntime = inspectComputerUseRuntime({
    platform: "darwin",
    homeDir,
    resolveExecutableImpl: () => null,
  });
  assert.equal(missingRuntime.tool, "cua-driver");
  assert.equal(missingRuntime.preferredTool, "cua-driver");
  assert.equal(missingRuntime.installed, false);
  assert.match(missingRuntime.installCommand, /cua\.ai\/driver\/install\.sh/);
  assert.deepEqual(missingRuntime.mcpConfigured, {
    claude: false,
    codex: false,
    antigravity: false,
    gemini: false,
  });

  // Fallback: agent-desktop installed while cua-driver absent
  const fallbackRuntime = inspectComputerUseRuntime({
    platform: "darwin",
    homeDir,
    resolveExecutableImpl: ({ binaryName }) => (binaryName === "agent-desktop" ? "/opt/homebrew/bin/agent-desktop" : null),
  });
  assert.equal(fallbackRuntime.tool, "agent-desktop");
  assert.equal(fallbackRuntime.installed, true);
  assert.equal(fallbackRuntime.executable, "/opt/homebrew/bin/agent-desktop");
  assert.equal(fallbackRuntime.runtimes.cuaDriver.installed, false);
  assert.equal(fallbackRuntime.runtimes.agentDesktop.installed, true);

  // Seed read-only MCP configs across Claude, Codex, Antigravity, Gemini CLI
  await mkdir(join(homeDir, ".codex"), { recursive: true });
  await mkdir(join(homeDir, ".gemini", "antigravity"), { recursive: true });
  await writeFile(join(homeDir, ".claude.json"), JSON.stringify({ mcpServers: { "cua-driver": { command: "/usr/local/bin/cua-driver", args: ["mcp"] } } }));
  await writeFile(join(homeDir, ".codex", "config.toml"), '[mcp_servers."cua-driver"]\ncommand = "cua-driver"\nargs = ["mcp"]\n');
  await writeFile(join(homeDir, ".gemini", "antigravity", "mcp_config.json"), JSON.stringify({ mcpServers: { "cua-driver": { command: "cua-driver" } } }));
  await writeFile(join(homeDir, ".gemini", "settings.json"), JSON.stringify({ mcpServers: {} }));

  const cuaRuntime = inspectComputerUseRuntime({
    platform: "darwin",
    homeDir,
    resolveExecutableImpl: ({ binaryName }) => (binaryName === "cua-driver" ? "/Users/alice/.local/bin/cua-driver" : null),
  });
  assert.equal(cuaRuntime.tool, "cua-driver");
  assert.equal(cuaRuntime.installed, true);
  assert.equal(cuaRuntime.executable, "/Users/alice/.local/bin/cua-driver");
  assert.deepEqual(cuaRuntime.mcpConfigured, {
    claude: true,
    codex: true,
    antigravity: true,
    gemini: false,
  });
  assert.match(cuaRuntime.mcpCommands.claude, /\/Users\/alice\/\.local\/bin\/cua-driver mcp/);
  assert.equal(cuaRuntime.mcpCommands.permissions, "/Users/alice/.local/bin/cua-driver permissions grant");

  await uninstallAllSkills({ homeDir, clients: ["codex", "antigravity"] });
  const afterUninstall = await getAllSkillsSyncStatus({ homeDir, clients: ["codex", "antigravity"] });
  for (const s of afterUninstall.skills) {
    assert.equal(s.targets.every((x) => !x.installed), true);
  }
});

test("installComputerUseRuntime, diagnoseComputerUseRuntime, connectComputerUseMcp, and resolveComputerUseAcpMcpServers", async (t) => {
  const homeDir = await mkdtemp(join(os.tmpdir(), "ac-cu-ops-"));
  t.after(() => rm(homeDir, { recursive: true, force: true }));

  // 1. Install cua-driver on macOS passes --no-connect --no-test and CUA_DRIVER_NO_CONNECT/NO_TEST=1
  let installedOnDisk = false;
  const installCalls = [];
  const resPosix = await installComputerUseRuntime({
    platform: "darwin",
    homeDir,
    resolveExecutableImpl: ({ binaryName }) => (installedOnDisk && binaryName === "cua-driver" ? "/tmp/cua-driver" : null),
    execImpl: async (cmd, args, opts) => {
      installCalls.push({ cmd, args, opts });
      installedOnDisk = true;
      return { stdout: "ok", stderr: "" };
    },
  });
  assert.equal(resPosix.ok, true);
  assert.equal(resPosix.tool, "cua-driver");
  assert.equal(installCalls[0].cmd, "/bin/bash");
  assert.match(installCalls[0].args[1], /--no-connect --no-test/);
  assert.equal(installCalls[0].opts.env.CUA_DRIVER_NO_CONNECT, "1");
  assert.equal(installCalls[0].opts.env.CUA_DRIVER_NO_TEST, "1");
  assert.match(resPosix.nextStep, /permissions grant/);

  // 2. Install cua-driver on Windows runs PowerShell with CUA_DRIVER_NO_CONNECT=1
  let installedWin = false;
  const winCalls = [];
  const resWin = await installComputerUseRuntime({
    platform: "win32",
    homeDir,
    resolveExecutableImpl: ({ binaryName }) => (installedWin && binaryName === "cua-driver" ? "C:\\Users\\alice\\.local\\bin\\cua-driver.exe" : null),
    execImpl: async (cmd, args, opts) => {
      winCalls.push({ cmd, args, opts });
      installedWin = true;
      return { stdout: "ok", stderr: "" };
    },
  });
  assert.equal(resWin.ok, true);
  assert.equal(winCalls[0].cmd, "powershell.exe");
  assert.match(winCalls[0].args[4], /CUA_DRIVER_NO_CONNECT='1'/);
  assert.match(winCalls[0].args[4], /install\.ps1/);

  // 3. Diagnose captures non-zero doctor probe failure & missing macOS TCC permissions cleanly
  const diagFail = await diagnoseComputerUseRuntime({
    platform: "darwin",
    homeDir,
    resolveExecutableImpl: ({ binaryName }) => (binaryName === "cua-driver" ? "/usr/local/bin/cua-driver" : null),
    execImpl: async (_cmd, args) => {
      if (args[0] === "doctor") {
        throw Object.assign(new Error("exit 1"), {
          code: 1,
          stdout: JSON.stringify({
            ok: false,
            probes: [{ label: "accessibility", status: "err", message: "missing TCC grant" }],
          }),
          stderr: "",
        });
      }
      return {
        stdout: JSON.stringify({ accessibility: false, screen_recording: true }),
        stderr: "",
      };
    },
  });
  assert.equal(diagFail.ok, false);
  assert.equal(diagFail.permissionsReady, false);
  assert.match(diagFail.summary, /missing TCC grant/);
  assert.match(diagFail.summary, /cua-driver permissions grant/);

  // 4. Connect MCP executes cua-driver connect --json --client ... and rejects invalid client
  await assert.rejects(
    connectComputerUseMcp({ clients: ["unknown_cli"], homeDir }),
    (err) => err.status === 400,
  );
  const connectCalls = [];
  const connectOk = await connectComputerUseMcp({
    clients: ["claude"],
    platform: "darwin",
    homeDir,
    resolveExecutableImpl: ({ binaryName }) => (binaryName === "cua-driver" ? "/usr/local/bin/cua-driver" : null),
    execImpl: async (cmd, args) => {
      connectCalls.push({ cmd, args });
      return { stdout: JSON.stringify({ ok: true, results: [{ agent: "claude", status: "connected" }] }), stderr: "" };
    },
  });
  assert.equal(connectOk.ok, true);
  assert.deepEqual(connectCalls[0].args, ["connect", "--json", "--client", "claude"]);

  // 5. ACP MCP server injection honors opt-in flag & avoids duplicates if native config already has cua-driver
  const resolveBin = ({ binaryName }) => (binaryName === "cua-driver" ? "/usr/local/bin/cua-driver" : null);
  assert.deepEqual(resolveComputerUseAcpMcpServers({ enabled: false, client: "gemini", homeDir, resolveExecutableImpl: resolveBin }), []);
  assert.deepEqual(resolveComputerUseAcpMcpServers({ enabled: true, client: "gemini", homeDir, resolveExecutableImpl: () => null }), []);
  assert.deepEqual(resolveComputerUseAcpMcpServers({ enabled: true, client: "gemini", homeDir, resolveExecutableImpl: resolveBin }), [
    { name: "cua-driver", command: "/usr/local/bin/cua-driver", args: ["mcp"], env: [] },
  ]);

  await mkdir(join(homeDir, ".gemini", "antigravity"), { recursive: true });
  await writeFile(join(homeDir, ".gemini", "antigravity", "mcp_config.json"), JSON.stringify({ mcpServers: { "cua-driver": { command: "cua-driver" } } }));
  assert.deepEqual(resolveComputerUseAcpMcpServers({ enabled: true, client: "antigravity", homeDir, resolveExecutableImpl: resolveBin }), []);
});

test("enableComputerUse installs, syncs skill, connects MCP, checks unknown/missing macOS permissions, and launches guide cleanly", async (t) => {
  const homeDir = await mkdtemp(join(os.tmpdir(), "ac-cu-enable-"));
  t.after(() => rm(homeDir, { recursive: true, force: true }));

  // 1. Cold start on macOS: missing binary -> install -> sync skill -> connect MCP -> permissions missing -> spawn guide
  let installed = false;
  const execCalls = [];
  const spawnCalls = [];
  const fakeSpawn = (cmd, args, opts) => {
    spawnCalls.push({ cmd, args, opts });
    return { on() {}, unref() {} };
  };
  const resolveBin = ({ binaryName }) => (installed && binaryName === "cua-driver" ? "/tmp/fake-cua-driver" : null);

  const coldRes = await enableComputerUse({
    platform: "darwin",
    homeDir,
    env: {},
    resolveExecutableImpl: resolveBin,
    spawnImpl: fakeSpawn,
    execImpl: async (cmd, args) => {
      execCalls.push({ cmd, args });
      if (cmd === "/bin/bash") {
        installed = true;
        return { stdout: "installed", stderr: "" };
      }
      if (args[0] === "connect") {
        return { stdout: JSON.stringify({ ok: true }), stderr: "" };
      }
      if (args[0] === "doctor") {
        return { stdout: JSON.stringify({ ok: true, probes: [{ label: "binary", status: "ok", message: "ok" }] }), stderr: "" };
      }
      if (args[0] === "permissions" && args[1] === "status") {
        return { stdout: JSON.stringify({ accessibility: false, screen_recording: false }), stderr: "" };
      }
      return { stdout: "", stderr: "" };
    },
  });

  assert.equal(coldRes.ok, true);
  assert.equal(coldRes.enabled, true);
  assert.equal(coldRes.ready, false);
  assert.equal(coldRes.needsPermissions, true);
  assert.deepEqual(coldRes.missingPermissions, ["accessibility", "screen_recording"]);
  assert.equal(coldRes.permissionGuideLaunched, true);
  assert.equal(spawnCalls.length, 1);
  assert.deepEqual(spawnCalls[0].args, ["permissions", "grant"]);
  assert.equal(execCalls.some((c) => c.cmd === "/bin/bash"), true);
  assert.equal(execCalls.some((c) => c.args[0] === "connect"), true);

  const skillStatus = await getSkillSyncStatus({ homeDir, skillName: COMPUTER_USE_SKILL_NAME });
  assert.equal(skillStatus.targets.every((x) => x.upToDate), true);

  // 2. status: "unknown" from macOS permissions probe must still report needsPermissions=true
  const unknownDiag = await diagnoseComputerUseRuntime({
    platform: "darwin",
    homeDir,
    resolveExecutableImpl: () => "/tmp/fake-cua-driver",
    execImpl: async (_cmd, args) => {
      if (args[0] === "doctor") {
        return { stdout: JSON.stringify({ ok: true, probes: [] }), stderr: "" };
      }
      return { stdout: JSON.stringify({ daemon_running: false, status: "unknown" }), stderr: "" };
    },
  });
  assert.equal(unknownDiag.needsPermissions, true);
  assert.equal(unknownDiag.permissionsReady, false);

  // 3. Already installed + all macOS permissions granted -> ready=true and does NOT spawn guide
  const spawnCallsReady = [];
  const readyRes = await enableComputerUse({
    platform: "darwin",
    homeDir,
    env: {},
    resolveExecutableImpl: ({ binaryName }) => (binaryName === "cua-driver" ? "/tmp/fake-cua-driver" : null),
    spawnImpl: (cmd, args) => {
      spawnCallsReady.push({ cmd, args });
      return { on() {}, unref() {} };
    },
    execImpl: async (_cmd, args) => {
      if (args[0] === "connect") return { stdout: JSON.stringify({ ok: true }), stderr: "" };
      if (args[0] === "doctor") return { stdout: JSON.stringify({ ok: true, probes: [] }), stderr: "" };
      if (args[0] === "permissions") return { stdout: JSON.stringify({ accessibility: true, screen_recording: true }), stderr: "" };
      return { stdout: "", stderr: "" };
    },
  });
  assert.equal(readyRes.ok, true);
  assert.equal(readyRes.ready, true);
  assert.equal(readyRes.needsPermissions, false);
  assert.equal(readyRes.permissionGuideLaunched, false);
  assert.equal(spawnCallsReady.length, 0);

  // 4. AGENT_CONTROL_NO_HOST_OPEN=1 suppresses GUI permission window launch
  const skippedGuide = launchComputerUsePermissionsGuide({
    platform: "darwin",
    homeDir,
    env: { AGENT_CONTROL_NO_HOST_OPEN: "1" },
    resolveExecutableImpl: ({ binaryName }) => (binaryName === "cua-driver" ? "/tmp/fake-cua-driver" : null),
    spawnImpl: () => {
      throw new Error("should not spawn when AGENT_CONTROL_NO_HOST_OPEN=1");
    },
  });
  assert.equal(skippedGuide.ok, true);
  assert.equal(skippedGuide.launched, false);
  assert.equal(skippedGuide.skipped, true);
});
