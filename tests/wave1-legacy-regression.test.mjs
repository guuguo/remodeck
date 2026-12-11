import assert from "node:assert/strict";
import test from "node:test";
import { buildProjectGroups, renderProjectBoardHtml } from "../public/project-board.js";
import { renderInstanceManagerListHtml, resolveModelsForProvider } from "../public/instance-switcher.js";
import { isFirstRunNeedsOnboarding } from "../public/onboarding.js";
import { LAST_AGENT_KEY, migrateWave1Preferences, selectDefaultAgent } from "../public/wave1-ux.js";
import { setLocale } from "../public/i18n.js";

function storageFor(snapshot = {}) {
  const data = new Map(Object.entries(snapshot));
  return { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
}

const profiles = [
  { provider: "codex", id: "default", installed: true, isLocalDefault: true, authenticated: true, keySource: "env:OPENAI_API_KEY", keyLast4: "a3f1", health: { status: "healthy" } },
  { provider: "codex", id: "managed-2", installed: true, managed: true, isolated: true, authenticated: true, account: { signedIn: true, email: "alice@example.com" }, health: { status: "healthy" } },
  { provider: "claude", id: "managed-3", installed: true, managed: true, isolated: true, authenticated: true, account: { signedIn: true }, health: { status: "healthy" } },
];
const threads = Array.from({ length: 40 }, (_, i) => ({ id: `codex:default:legacy-${i}`, provider: i % 2 ? "claude" : "codex", profileId: i % 2 ? "managed-3" : "default", cwd: `/Users/alice/projects/demo-${i % 4}`, title: `Legacy ${i}`, updatedAt: i + 1, permissionMode: "turbo" }));

test("40-session legacy snapshot preserves 3 accounts, inherited key, Turbo, 3D, last agent and groups without onboarding", () => {
  setLocale("zh-CN", null);
  const storage = storageFor({ [LAST_AGENT_KEY]: "claude" });
  const before = buildProjectGroups(threads);
  assert.equal(migrateWave1Preferences({ storage, threads, profiles }), true);
  assert.equal(storage.getItem("ac-board-view-mode-v3"), "tycoon3d");
  assert.equal(storage.getItem("agentControl.permissionMode.v1"), "turbo");
  assert.equal(storage.getItem(LAST_AGENT_KEY), "claude");
  assert.equal(storage.getItem("ac.uxWave1Migrated"), "1");
  assert.equal(migrateWave1Preferences({ storage, threads: [], profiles: [] }), false);
  assert.deepEqual(buildProjectGroups(threads), before);
  assert.equal(selectDefaultAgent(profiles, storage.getItem(LAST_AGENT_KEY)).provider, "claude");
  assert.equal(selectDefaultAgent([profiles[0]], "codex").id, "default");
  assert.equal(Object.hasOwn(profiles[0], "isolated"), false);
  assert.equal(selectDefaultAgent([{ ...profiles[0], health: { status: "unavailable" } }, profiles[2]], "codex").provider, "claude");
  const codex = renderInstanceManagerListHtml(profiles, { provider: "codex" });
  const claude = renderInstanceManagerListHtml(profiles, { provider: "claude" });
  assert.equal((codex.match(/class="instance-mgr-card /g) || []).length + (claude.match(/class="instance-mgr-card /g) || []).length, 3);
  assert.match(codex, /继承系统 Key …a3f1/);
  assert.equal(isFirstRunNeedsOnboarding({ profiles, threads }), false);
});

test("explicit old preferences survive while a fresh install defaults to 2D and ask first", () => {
  const old = storageFor({ "ac-board-view-mode-v3": "overview", "agentControl.permissionMode.v1": "workspace" });
  migrateWave1Preferences({ storage: old, threads, profiles });
  assert.equal(old.getItem("ac-board-view-mode-v3"), "overview");
  assert.equal(old.getItem("agentControl.permissionMode.v1"), "workspace");
  const fresh = storageFor();
  assert.equal(migrateWave1Preferences({ storage: fresh }), false);
  assert.equal(fresh.getItem("ac-board-view-mode-v3"), "folders");
  assert.equal(fresh.getItem("agentControl.permissionMode.v1"), "safe");
  assert.equal(isFirstRunNeedsOnboarding({ profiles: [], threads: [] }), false);
  assert.doesNotMatch(JSON.stringify(resolveModelsForProvider({ codex: [{ provider: "antigravity", id: "Carbon" }] }, [], "codex")), /Carbon/);
});

test("registered empty projects merge with first sessions using server pathKey and normalized paths", () => {
  const registeredProjects = [{ path: "/Users/alice/projects/Demo", pathKey: "/users/alice/projects/demo", registered: true }];
  const empty = buildProjectGroups([], { registeredProjects });
  assert.equal(empty.length, 1);
  assert.equal(empty[0].threads.length, 0);
  const groups = buildProjectGroups([{ id: "new", cwd: "/users/ALICE/projects/demo/", provider: "codex" }], { registeredProjects });
  assert.equal(groups.length, 1);
  assert.equal(groups[0].cwd, registeredProjects[0].path);
  assert.equal(groups[0].threads.length, 1);
  const alias = buildProjectGroups([{ id: "alias", cwd: "/alias", pathKey: registeredProjects[0].pathKey }], { registeredProjects });
  assert.equal(alias.length, 1);
  const volume = buildProjectGroups([{ id: "volume", cwd: "/volumes/projects/demo/" }], { registeredProjects: [{ path: "/Volumes/Projects/Demo", pathKey: "/volumes/projects/demo" }] });
  assert.equal(volume.length, 1);
  assert.equal(volume[0].threads.length, 1);
  assert.equal(buildProjectGroups([{ id: "mac-a", cwd: "/Volumes/Projects/Demo" }, { id: "mac-b", cwd: "/volumes/projects/demo/" }]).length, 1);
  assert.equal(buildProjectGroups([{ id: "win-a", cwd: "C:\\Projects\\Demo" }, { id: "win-b", cwd: "c:/projects/demo/" }]).length, 1);
  const filtered = buildProjectGroups([], { registeredProjects, searchText: "missing" });
  assert.equal(filtered.length, 0);
  assert.match(renderProjectBoardHtml({ groups: [], allGroups: [] }), /还没有项目/);
  assert.match(renderProjectBoardHtml({ groups: [], allGroups: groups }), /清除筛选/);
});
