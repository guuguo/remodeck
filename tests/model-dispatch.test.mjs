import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { normalizeProfileHealth } from "../src/profile-health.mjs";
import { ProviderHub } from "../src/provider-hub.mjs";
import { BUILTIN_SKILLS, installSkill } from "../src/skill-sync.mjs";
import { createThreadMetaStore } from "../src/thread-meta-store.mjs";

test("profile note persists in ThreadMetaStore and normalizes in profile health", async () => {
  const dir = await mkdtemp(join(os.tmpdir(), "ac-model-note-"));
  try {
    const store = createThreadMetaStore({ filePath: join(dir, "thread-meta.json") });
    const saved = await store.setProfileMeta("codex:main", {
      note: "主力写代码\n优先调度",
    });
    assert.equal(saved.note, "主力写代码 优先调度");

    const health = normalizeProfileHealth(saved, { installed: true });
    assert.equal(health.note, "主力写代码 优先调度");

    const cleared = await store.setProfileMeta("codex:main", { note: "" });
    assert.equal(cleared.note, "");
    assert.equal(normalizeProfileHealth(cleared, { installed: true }).note, "");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ProviderHub.listDispatchModels reports availability, notes, defaultInfo, and recommendations", async () => {
  const dir = await mkdtemp(join(os.tmpdir(), "ac-dispatch-hub-"));
  let hub = null;
  try {
    const store = createThreadMetaStore({ filePath: join(dir, "thread-meta.json") });
    await store.setProfileMeta("codex:primary", {
      status: "healthy",
      note: "主力账号，优先写代码",
    });
    await store.setProfileMeta("codex:backup", {
      status: "cooldown",
      reasonCode: "rate_limit",
      shortReason: "限额冷却",
      cooldownUntil: Math.floor(Date.now() / 1000) + 600,
    });
    await store.setProfileMeta("claude:alt", {
      status: "healthy",
    });

    const primaryHome = join(dir, "codex-primary");
    const backupHome = join(dir, "codex-backup");
    for (const home of [primaryHome, backupHome]) {
      await mkdir(home);
      await writeFile(join(home, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "dispatch-test-key" }));
    }
    const mockCodex = {
      id: "codex",
      label: "Codex",
      short: "Codex",
      installed: true,
      async listProfiles() {
        return [
          {
            id: "primary",
            provider: "codex",
            label: "Codex 主号",
            home: primaryHome,
            installed: true,
            account: { signedIn: true, email: "alice@example.com" },
            endpointLabel: "官方",
          },
          {
            id: "backup",
            provider: "codex",
            label: "Codex 备用",
            home: backupHome,
            installed: true,
            account: { signedIn: true, email: "bob@example.com" },
            endpointLabel: "官方",
          },
        ];
      },
      async listModels() {
        return [
          { id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", isDefault: true },
          { id: "gpt-6.2-astra", displayName: "GPT-6.2-Astra", isDefault: false },
        ];
      },
    };

    const mockClaude = {
      id: "claude",
      label: "Claude Code",
      short: "Claude",
      installed: true,
      async listProfiles() {
        return [
          {
            id: "alt",
            provider: "claude",
            label: "Claude 默认",
            cliConfigDir: "/tmp/claude-alt",
            installed: true,
            account: { signedIn: true, email: "claire@example.com" },
            endpointLabel: "Anthropic API",
          },
        ];
      },
      async listModels() {
        return [{ id: "claude-sonnet-4-6", displayName: "Claude Sonnet 4.6", isDefault: true }];
      },
    };

    hub = new ProviderHub({
      providers: [mockCodex, mockClaude],
      metaStore: store,
      dataDir: dir,
      autoMaintainClis: false,
    });

    const all = await hub.listDispatchModels();
    assert.equal(all.totalCount, 3);
    assert.equal(all.availableCount, 2);

    const primary = all.profiles.find((p) => p.key === "codex:primary");
    assert.equal(primary.available, true);
    assert.equal(primary.note, "主力账号，优先写代码");
    assert.equal(primary.noteSource, "custom");
    assert.equal(primary.defaultModel, "gpt-6.2-sol");
    assert.equal(primary.dispatchHint.cliCommand, `CODEX_HOME='${primaryHome}' codex exec`);

    const backup = all.profiles.find((p) => p.key === "codex:backup");
    assert.equal(backup.available, false);
    assert.equal(backup.dispatchStatus, "cooldown");

    const claudeAlt = all.profiles.find((p) => p.key === "claude:alt");
    assert.equal(claudeAlt.available, true);
    assert.equal(claudeAlt.note, "");
    assert.equal(claudeAlt.noteSource, "default");
    assert.match(claudeAlt.defaultInfo, /Claude 默认/);

    const onlyAvail = await hub.listDispatchModels({ availableOnly: true });
    assert.equal(onlyAvail.profiles.length, 2);
    assert.ok(onlyAvail.profiles.every((p) => p.available));
  } finally {
    await hub?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("remodeck-model-dispatch is registered in BUILTIN_SKILLS and installs cleanly", async () => {
  assert.ok(BUILTIN_SKILLS.includes("remodeck-model-dispatch"));
  const home = await mkdtemp(join(os.tmpdir(), "ac-skill-dispatch-"));
  try {
    const res = await installSkill({
      homeDir: home,
      skillName: "remodeck-model-dispatch",
      clients: ["codex", "claude", "antigravity"],
    });
    assert.equal(res.results.length, 3);
    assert.ok(res.results.every((r) => r.action === "installed"));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("Codex dispatch excludes missing/corrupt/explicitly unready API accounts and preserves isolated execution hints", async (t) => {
  const dir = await mkdtemp(join(os.tmpdir(), "ac-dispatch-env-"));
  const home = join(dir, "codex");
  await mkdir(home);
  await writeFile(join(home, "config.toml"), 'env_key = "TOP_LEVEL_KEY"\nmodel_provider = "custom"\n[model_providers.custom]\nenv_key = "SERVICE_API_KEY"\n');
  const modelProvider = { id: "codex", listModels: async () => [{ id: "demo-model", isDefault: true }] };
  const hub = new ProviderHub({ providers: [modelProvider], dataDir: dir, autoMaintainClis: false });
  t.after(async () => { await hub.close(); await rm(dir, { recursive: true, force: true }); });
  const base = { provider: "codex", installed: true, home, account: { signedIn: true }, authenticated: true, ready: true, isolated: true, apiConfig: { configured: true }, health: { status: "healthy" } };
  const invalid = [
    { id: "missing-state", localDetectionState: "api_missing_key" },
    { id: "missing-source", keySource: "missing" },
    { id: "corrupted", localDetectionState: "corrupted" },
    { id: "unauthenticated", authenticated: false },
    { id: "unready", ready: false },
  ];
  const profiles = [...invalid, { id: "working" }, { id: "override", hasEnvOverrides: true }].map((p) => ({ ...base, ...p }));
  hub.listProvidersAndProfiles = async () => ({ profiles });
  const all = await hub.listDispatchModels();
  assert.equal(all.availableCount, 2);
  for (const profile of all.profiles.filter((p) => invalid.some((item) => item.id === p.profileId))) {
    assert.equal(profile.available, false);
    assert.equal(profile.dispatchStatus, "needs_login");
  }
  assert.deepEqual(all.recommended.map((p) => p.profileId).sort(), ["override", "working"]);
  const available = await hub.listDispatchModels({ availableOnly: true });
  assert.deepEqual(available.profiles.map((p) => p.profileId).sort(), ["override", "working"]);
  const command = all.profiles.find((p) => p.profileId === "working").dispatchHint.cliCommand;
  assert.match(command, /^env -u OPENAI_API_KEY -u OPENAI_BASE_URL -u CODEX_HOME /);
  assert.match(command, /-u TOP_LEVEL_KEY/);
  assert.match(command, /-u SERVICE_API_KEY/);
  assert.ok(command.endsWith(`CODEX_HOME='${home}' codex exec`));
  const managed = all.profiles.find((p) => p.profileId === "override");
  assert.equal(managed.dispatchHint.requiresManagedEnv, true);
  assert.equal(managed.dispatchHint.cliCommand, "");
  assert.equal(all.recommended.find((p) => p.profileId === "override").requiresManagedEnv, true);
  // A private override file is never read into the exported command or dispatch JSON.
  await writeFile(join(dir, "profile-env-overrides.json"), JSON.stringify({ override: { OPENAI_API_KEY: "private-override-key" } }));
  assert.doesNotMatch(JSON.stringify(await hub.listDispatchModels()), /private-override-key/);
});
