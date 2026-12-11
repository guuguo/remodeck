import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import test from "node:test";
import { AntigravityAcpClient, parseAgyModelsOutput } from "../src/providers/antigravity-acp-client.mjs";
import { AntigravityProvider } from "../src/providers/antigravity-provider.mjs";
import { resolveAntigravityModelSelection } from "../public/instance-switcher.js";

const MOCK_AGY_BIN = fileURLToPath(new URL("./helpers/mock-agy-cli.mjs", import.meta.url));

async function fixture(t, protocol = "") {
  const dir = await mkdtemp(resolve(os.tmpdir(), "ac-agy-model-config-"));
  const requestLog = resolve(dir, "requests.jsonl");
  const env = {
    ...process.env,
    AGY_BIN: MOCK_AGY_BIN,
    MOCK_AGY_CONFIG_PROTOCOL: protocol,
    MOCK_AGY_REQUEST_LOG: requestLog,
    AGENT_CONTROL_AGY_APP_DATA_DIRS: JSON.stringify([{ id: "cli", home: dir, profileType: "cli" }]),
  };
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, env, requests: async () => (await readFile(requestLog, "utf8")).trim().split("\n").map(JSON.parse) };
}

test("legacy ACP without configOptions keeps model suffix and effort configuration working", async (t) => {
  const f = await fixture(t);
  const client = new AntigravityAcpClient({ env: f.env });
  t.after(() => client.close());
  const { sessionId } = await client.newSession({ cwd: f.dir });
  assert.deepEqual(await client.configureSession(sessionId, { model: "gemini-4-neon-xhigh" }), { reasoningEffort: "xhigh" });
  const settings = (await f.requests()).filter((r) => r.method === "session/set_config_option");
  assert.deepEqual(settings.map((r) => [r.params.configId, r.params.value]), [["model", "gemini-4-neon"], ["thought_level", "xhigh"]]);
});

test("legacy model-ID fallback retains its applied suffix when separate effort setting is unavailable", async (t) => {
  const f = await fixture(t, "legacy-suffix");
  const client = new AntigravityAcpClient({ env: f.env });
  t.after(() => client.close());
  const { sessionId } = await client.newSession({ cwd: f.dir });
  assert.deepEqual(await client.configureSession(sessionId, { model: "gemini-4-neon-high", effort: "low" }), { reasoningEffort: "high" });
  const modelRequests = (await f.requests()).filter((r) => r.params?.configId === "model");
  assert.deepEqual(modelRequests.map((r) => r.params.value), ["gemini-4-neon", "gemini-4-neon-high"]);
});

test("legacy ACP preserves the last applied effort when continuing without an effort override", async (t) => {
  const f = await fixture(t);
  const events = [];
  let complete;
  const completed = new Promise((resolve) => { complete = resolve; });
  const provider = new AntigravityProvider({ env: f.env, onEvent: (event) => {
    events.push(event);
    if (event.type === "turn_completed") complete();
  } });
  t.after(() => provider.close());
  const started = await provider.startThread({ profileId: "cli", cwd: f.dir, model: "gemini-4-neon", effort: "low", text: "first mock turn" });
  await completed;
  await provider.sendTurn({ profileId: "cli", rawId: started.thread.rawId, text: "continue mock turn" });
  assert.deepEqual(events.filter((event) => event.type === "turn_started").map((event) => event.effort), ["low", "low"]);
  assert.equal((await provider.readThread("cli", started.thread.rawId)).thread.reasoningEffort, "low");
});

test("modern ACP can select Orchestrator Neon without recording an unsupported effort", async (t) => {
  const f = await fixture(t, "modern");
  const events = [];
  const provider = new AntigravityProvider({ env: f.env, onEvent: (event) => events.push(event) });
  t.after(() => provider.close());
  const models = await provider.listModels("cli");
  assert.ok(models.some((model) => model.id === "gemini-pro-orchestrator-neon"));
  assert.deepEqual(models.find((model) => model.id === "gemini-4-neon").supportedReasoningEfforts, ["low", "medium", "high", "xhigh"]);

  const started = await provider.startThread({ profileId: "cli", cwd: f.dir, model: "gemini-pro-orchestrator-neon", effort: "low", text: "mock orchestrator" });
  assert.equal(started.thread.reasoningEffort, "");
  assert.equal(events.find((event) => event.type === "turn_started").effort, "");
  const loaded = await provider.readThread("cli", started.thread.rawId);
  assert.equal(loaded.thread.reasoningEffort, "");
  assert.equal((await f.requests()).some((r) => r.params?.configId === "thought_level"), false);
});

test("modern ACP still applies standalone effort and allows advertised orchestrator effort", async (t) => {
  for (const [protocol, model] of [["modern", "gemini-4-neon"], ["orchestrator-effort", "gemini-pro-orchestrator-neon"]]) {
    const f = await fixture(t, protocol);
    const client = new AntigravityAcpClient({ env: f.env });
    t.after(() => client.close());
    const { sessionId } = await client.newSession({ cwd: f.dir });
    assert.deepEqual(await client.configureSession(sessionId, { model, effort: "low" }), { reasoningEffort: "low" });
    assert.ok((await f.requests()).some((r) => r.params?.configId === "thought_level" && r.params.value === "low"));
  }
});

test("composer and context settings explain fixed orchestrator effort and enable advertised levels", async () => {
  const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const functionSource = (name) => {
    const start = source.indexOf(`function ${name}(`);
    assert.ok(start >= 0, name);
    return source.slice(start, source.indexOf("\n}", start) + 2);
  };
  const models = parseAgyModelsOutput("gemini-pro-orchestrator-neon Orchestrator (Neon)\ngemini-4-neon-low Gemini 4 Neon (Low)\ngemini-4-neon-high Gemini 4 Neon (High)");
  const elements = Object.fromEntries(["effortSelect", "contextEffortSelect", "contextEffortField", "contextAccountSelect", "contextModelSelect"].map((id) => [id, { value: "", hidden: false, disabled: false }]));
  const ui = vm.runInNewContext(`${functionSource("syncEffortSelectForModel")}\n${functionSource("syncContextModalEffortSelect")}\n({syncEffortSelectForModel, syncContextModalEffortSelect})`, {
    $: (id) => elements[id],
    state: {},
    currentComposerProvider: () => "antigravity",
    resolveModelsForProvider: () => models,
    normalizeEffortOptionValue: (value) => String(value || ""),
    escapeHtml: (value) => String(value),
    getLocalThreadPrefs: () => null,
    getNewThreadPrefs: () => ({}),
    resolveAntigravityModelSelection,
    syncCfgFieldVisibility() {},
    renderComposerConfigChip() {},
    syncAllCustomSelects() {},
  });
  const sync = (model) => {
    elements.contextModelSelect.value = model.id;
    ui.syncEffortSelectForModel(model);
    ui.syncContextModalEffortSelect();
  };
  sync(models[0]);
  for (const id of ["effortSelect", "contextEffortSelect"]) {
    assert.equal(elements[id].hidden, false);
    assert.equal(elements[id].disabled, true);
    assert.equal(elements[id].value, "");
    assert.match(elements[id].innerHTML, /强度由 agy 决定/);
    assert.match(elements[id].title, /agy 终端的 \/model/);
  }
  assert.equal(elements.contextEffortField.hidden, false);
  for (const model of [models[1], { ...models[0], supportedReasoningEfforts: ["low", "high"] }]) {
    models[0] = model.id === models[0].id ? model : models[0];
    sync(model);
    for (const id of ["effortSelect", "contextEffortSelect"]) {
      assert.equal(elements[id].disabled, false);
      assert.equal(elements[id].title, "");
      assert.match(elements[id].innerHTML, /value="low"/);
      assert.match(elements[id].innerHTML, /value="high"/);
    }
  }
});
