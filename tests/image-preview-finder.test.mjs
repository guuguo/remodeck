import assert from "node:assert/strict";
import { mkdtemp, mkdir, open, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import vm from "node:vm";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isLoopbackHostname } from "../public/image-preview-policy.js";
import { CodexProvider } from "../src/providers/codex-provider.mjs";
import { createAgentControlServer } from "../src/server.mjs";
const app = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
const swift = await readFile(new URL("../desktop/macos/AgentControl.swift", import.meta.url), "utf8");
function fn(name) {
  const start = app.indexOf(`function ${name}(`);
  assert.ok(start >= 0);
  return app.slice(start, app.indexOf("\n}", start) + 2);
}
function preview(href = "http://127.0.0.1:43310/") {
  const nodes = new Map();
  const $ = (id) => {
    if (!nodes.has(id)) nodes.set(id, { dataset: {}, style: {}, classList: { remove() {} }, setAttribute() {}, showModal() { this.open = true; } });
    return nodes.get(id);
  };
  const parsedHref = new URL(href);
  const ctx = vm.createContext({ URL, isLoopbackHostname, location: { href, hostname: parsedHref.hostname }, state: { activeThread: { id: "codex:work:one", cwd: "/项目 with spaces" }, threads: [] }, $ });
  vm.runInContext(fn("resolveImagePreviewLocalPath") + "\n" + fn("openImagePreviewModal"), ctx);
  return { ctx, $ };
}

test("image preview and caption preserve original path for the existing native Finder menu, including raw upgrade", () => {
  const { ctx, $ } = preview();
  const path = "/Volumes/External SSD/图片 & 测试.png";
  const base = `./api/thread/image?threadId=codex:work:one&path=${encodeURIComponent(path)}`;
  ctx.openImagePreviewModal(`${base}&w=1280`, "图片", `${base}&raw=1`);
  assert.equal($("imagePreviewImg").dataset.localFilePath, path);
  assert.equal($("imagePreviewCaption").dataset.localFilePath, path);
  assert.equal($("imagePreviewImg").src, `${base}&w=1280`);
  // Exercise the actual desktop bridge script against the preview element.
  const bridge = swift.match(/private let localFileContextMenuScript = #"""([\s\S]*?)"""#/)[1];
  let handler;
  const messages = [];
  vm.runInNewContext(bridge, {
    location: { hostname: "127.0.0.1" },
    document: { addEventListener: (_, fn) => { handler = fn; } },
    window: { webkit: { messageHandlers: { localFileContextMenu: { postMessage: (p) => messages.push(p) } } } },
  });
  let prevented = false;
  handler({ target: { closest: () => $("imagePreviewImg") }, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.deepEqual(messages, [path]);
  ctx.openImagePreviewModal("data:image/png;base64,AA==", "上传图片");
  assert.equal($("imagePreviewImg").dataset.localFilePath, undefined);
  assert.equal($("imagePreviewCaption").dataset.localFilePath, undefined);
});

test("relative image paths resolve against their own thread, and relay prefixes remain compatible", () => {
  const { ctx } = preview("https://relay.example/i/mac/");
  const src = "./api/thread/image?threadId=codex:work:one&path=out%2F图片.png";
  assert.equal(ctx.resolveImagePreviewLocalPath(src), "/项目 with spaces/out/图片.png");
  ctx.state.threads = [{ id: "other", cwd: "/other-project" }];
  assert.equal(ctx.resolveImagePreviewLocalPath(src.replace("codex:work:one", "other")), "/other-project/out/图片.png");
  assert.equal(ctx.resolveImagePreviewLocalPath(src.replace("codex:work:one", "unknown")), "");
});

test("external image URLs and non-file image sources cannot inherit a local Finder path", () => {
  const { ctx } = preview();
  for (const src of ["https://example.com/api/thread/image?path=/tmp/fake.png", "./other?path=/tmp/fake.png", "data:image/png;base64,AA==", "./api/thread/image?path=%2F%2Fserver%2Fshare.png", "./api/thread/image?path=C%3A%5Cimage.png", "./api/thread/image?path=~%2Fimage.png"]) {
    assert.equal(ctx.resolveImagePreviewLocalPath(src), "", src);
  }
});

test("imagePreviewRevealBtn is shown only for loopback local images and hidden for data URLs or relay pages", () => {
  const local = preview("http://127.0.0.1:43310/");
  const base = "./api/thread/image?threadId=codex:work:one&path=out%2Fbanner.png";
  local.ctx.openImagePreviewModal(`${base}&w=1280`, "banner.png", `${base}&raw=1`);
  assert.equal(local.$("imagePreviewRevealBtn").hidden, false);
  assert.equal(local.ctx.state.imagePreview.revealPath, "out/banner.png");
  assert.equal(local.ctx.state.imagePreview.revealThreadId, "codex:work:one");

  const bareBase = "./api/thread/image?threadId=codex:work:one&path=banner.png";
  local.ctx.openImagePreviewModal(`${bareBase}&w=1280`, "banner.png", `${bareBase}&raw=1`);
  assert.equal(local.ctx.state.imagePreview.revealPath, "banner.png");

  local.ctx.openImagePreviewModal("data:image/png;base64,AA==", "上传图片");
  assert.equal(local.$("imagePreviewRevealBtn").hidden, true);

  const remote = preview("https://relay.example/i/mac/");
  remote.ctx.openImagePreviewModal(`${base}&w=1280`, "banner.png", `${base}&raw=1`);
  assert.equal(remote.$("imagePreviewRevealBtn").hidden, true);
});

test("POST /api/thread/reveal invokes local reveal for direct loopback requests and blocks proxied requests", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-reveal-"));
  const home = resolve(root, "codex");
  const workspace = resolve(root, "project");
  const dataDir = resolve(root, "data");
  await Promise.all([home, workspace].map((dir) => mkdir(dir, { recursive: true })));
  const imagePath = resolve(workspace, "banner.png");
  await writeFile(imagePath, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
  const rolloutPath = resolve(home, "rollout.jsonl");
  await writeFile(rolloutPath, `${JSON.stringify({ timestamp: "2026-11-20T01:00:00Z", type: "event_msg", payload: { type: "task_started", turn_id: "t1" } })}\n`);
  const db = new DatabaseSync(resolve(home, "state_5.sqlite"));
  db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, source TEXT, model_provider TEXT, cwd TEXT, title TEXT, archived INTEGER, first_user_message TEXT, model TEXT, reasoning_effort TEXT, thread_source TEXT, preview TEXT, name TEXT, git_sha TEXT, git_branch TEXT, git_origin_url TEXT)`);
  db.prepare("INSERT INTO threads (id,rollout_path,created_at,updated_at,source,model_provider,cwd,title,archived,first_user_message,model,reasoning_effort,thread_source,preview,name) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run("reveal-thread", rolloutPath, 1700000000, 1700000001, "vscode", "openai", workspace, "访达定位", 0, "hi", "gpt-6.1-sol", "medium", "user", "hi", "");
  db.close();

  const revealed = [];
  const provider = new CodexProvider({ env: { ...process.env, HOME: root, USERPROFILE: root, CODEX_BIN: fileURLToPath(new URL("./helpers/mock-codex-cli.mjs", import.meta.url)), AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", home }]) } });
  const server = await createAgentControlServer({
    port: 0,
    dataDir,
    providers: [provider],
    disableRelay: true,
    disableTunnel: true,
    disableUpdateCheck: true,
    revealFileImpl: async (filePath) => { revealed.push(filePath); },
    env: { ...process.env, HOME: root, AGENT_CONTROL_DISABLE_AUTOMATIONS: "1" },
  });
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  await server.start();

  const openProfile = (profileId, headers = {}) => fetch(`${server.url}/api/profiles/reveal`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ provider: "codex", profileId, path: workspace }),
  });
  assert.equal((await openProfile("default", { Origin: "https://example.com" })).status, 403);
  assert.equal((await openProfile("unknown")).status, 404);
  assert.equal((await openProfile("default")).status, 200);
  assert.deepEqual(revealed.splice(0), [home]);

  const nestedDir = resolve(workspace, "public", "assets", "brand");
  await mkdir(nestedDir, { recursive: true });
  const nestedImagePath = resolve(nestedDir, "nested-banner.png");
  await writeFile(nestedImagePath, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));

  const okRes = await fetch(`${server.url}/api/thread/reveal`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId: "codex:default:reveal-thread", path: imagePath }),
  });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(okBody.ok, true);
  assert.equal(revealed.length, 1);

  const bareRes = await fetch(`${server.url}/api/thread/reveal`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId: "codex:default:reveal-thread", path: "nested-banner.png" }),
  });
  assert.equal(bareRes.status, 200);
  const bareBody = await bareRes.json();
  assert.equal(bareBody.ok, true);
  assert.equal(revealed.length, 2);

  const blockedRes = await fetch(`${server.url}/api/thread/reveal`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": "203.0.113.9" },
    body: JSON.stringify({ threadId: "codex:default:reveal-thread", path: imagePath }),
  });
  assert.ok([401, 403].includes(blockedRes.status), `expected 401 or 403, got ${blockedRes.status}`);
  assert.equal(revealed.length, 2);
});

test("POST /api/thread/reveal and GET /api/thread/file support workspace and explicit external directories while blocking unreferenced/sensitive paths", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-reveal-dir-"));
  const home = resolve(root, "codex");
  const workspace = resolve(root, "project");
  const dataDir = resolve(root, "data");
  const externalSharedDir = resolve(root, "shared-assets");
  const externalNestedDir = resolve(externalSharedDir, "01-pack");
  const unreferencedExternalDir = resolve(root, "unreferenced-dir");
  const sshDir = resolve(root, ".ssh");
  await Promise.all([
    home,
    resolve(workspace, "docs"),
    externalNestedDir,
    unreferencedExternalDir,
    sshDir,
  ].map((dir) => mkdir(dir, { recursive: true })));

  await writeFile(resolve(workspace, "docs", "notes.md"), "# Notes\n", "utf8");
  await writeFile(resolve(externalSharedDir, "readme.txt"), "hello shared\n", "utf8");
  await writeFile(resolve(externalSharedDir, ".env"), "SECRET=123\n", "utf8");
  await writeFile(resolve(externalNestedDir, "guide.txt"), "nested guide\n", "utf8");
  await writeFile(resolve(root, "outside.txt"), "outside secret\n", "utf8");
  await symlink(resolve(root, "outside.txt"), resolve(externalSharedDir, "escape.txt"));

  const rolloutPath = resolve(home, "rollout.jsonl");
  const assistantMsg = [
    `已整理资源目录：[共享合集](<file://${encodeURI(externalSharedDir)}>)`,
    `以及工作区文档目录：[文档目录](docs)`,
  ].join("\n");
  await writeFile(rolloutPath, [
    { timestamp: "2026-11-20T01:00:00Z", type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
    { timestamp: "2026-11-20T01:00:01Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: assistantMsg }] } },
    { timestamp: "2026-11-20T01:00:02Z", type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  await writeFile(
    resolve(home, ".mock-exec-turns.jsonl"),
    `${JSON.stringify({ threadId: "reveal-dir-thread", prompt: "hi", reply: assistantMsg })}\n`,
    "utf8",
  );

  const db = new DatabaseSync(resolve(home, "state_5.sqlite"));
  db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, source TEXT, model_provider TEXT, cwd TEXT, title TEXT, archived INTEGER, first_user_message TEXT, model TEXT, reasoning_effort TEXT, thread_source TEXT, preview TEXT, name TEXT, git_sha TEXT, git_branch TEXT, git_origin_url TEXT)`);
  db.prepare("INSERT INTO threads (id,rollout_path,created_at,updated_at,source,model_provider,cwd,title,archived,first_user_message,model,reasoning_effort,thread_source,preview,name) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("reveal-dir-thread", rolloutPath, 1700000000, 1700000001, "vscode", "openai", workspace, "文件夹打开测试", 0, "hi", "gpt-6.1-sol", "medium", "user", "hi", "");
  db.close();

  const revealed = [];
  const provider = new CodexProvider({
    env: {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      CODEX_BIN: fileURLToPath(new URL("./helpers/mock-codex-cli.mjs", import.meta.url)),
      AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", home }]),
    },
  });
  const server = await createAgentControlServer({
    port: 0,
    dataDir,
    providers: [provider],
    disableRelay: true,
    disableTunnel: true,
    disableUpdateCheck: true,
    revealFileImpl: async (targetPath, opts) => { revealed.push({ targetPath, opts }); },
    env: { ...process.env, HOME: root, AGENT_CONTROL_DISABLE_AUTOMATIONS: "1" },
  });
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  await server.start();

  const threadId = "codex:default:reveal-dir-thread";

  // 1. Workspace directory reveal
  const wsRevealRes = await fetch(`${server.url}/api/thread/reveal`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId, path: "docs" }),
  });
  assert.equal(wsRevealRes.status, 200);
  const wsRevealBody = await wsRevealRes.json();
  assert.equal(wsRevealBody.ok, true);
  assert.equal(wsRevealBody.isDirectory, true);
  assert.equal(revealed.at(-1).opts?.isDirectory, true);

  // 2. Explicit external directory reveal (cited in assistant markdown message)
  const extRevealRes = await fetch(`${server.url}/api/thread/reveal`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId, path: externalSharedDir }),
  });
  assert.equal(extRevealRes.status, 200);
  const extRevealBody = await extRevealRes.json();
  assert.equal(extRevealBody.ok, true);
  assert.equal(extRevealBody.isDirectory, true);
  assert.equal(revealed.at(-1).opts?.isDirectory, true);

  // 3. Unreferenced external directory & sensitive .ssh directory must be blocked
  const unrefRes = await fetch(`${server.url}/api/thread/reveal`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId, path: unreferencedExternalDir }),
  });
  assert.equal(unrefRes.status, 403);

  const sshRes = await fetch(`${server.url}/api/thread/reveal`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ threadId, path: sshDir }),
  });
  assert.equal(sshRes.status, 403);

  // 4. GET /api/thread/file?mode=meta on explicit external directory returns directory listing without sensitive .env
  const dirMetaRes = await fetch(`${server.url}/api/thread/file?${new URLSearchParams({ threadId, path: externalSharedDir })}`);
  assert.equal(dirMetaRes.status, 200);
  const dirMeta = await dirMetaRes.json();
  assert.equal(dirMeta.kind, "directory");
  assert.equal(dirMeta.isDirectory, true);
  assert.equal(dirMeta.entries[0].kind, "directory");
  assert.equal(dirMeta.entries[0].name, "01-pack");
  assert.equal(dirMeta.entries.some((e) => e.name === "readme.txt"), true);
  assert.equal(dirMeta.entries.some((e) => e.name === ".env"), false);

  // 5. Nested file inside explicitly referenced external directory can be previewed
  const nestedFileRes = await fetch(`${server.url}/api/thread/file?${new URLSearchParams({ threadId, path: resolve(externalNestedDir, "guide.txt") })}`);
  assert.equal(nestedFileRes.status, 200);
  const nestedMeta = await nestedFileRes.json();
  assert.equal(nestedMeta.content, "nested guide\n");

  // 6. Symlink escaping outside explicitly referenced external directory is blocked
  const escapeRes = await fetch(`${server.url}/api/thread/file?${new URLSearchParams({ threadId, path: resolve(externalSharedDir, "escape.txt") })}`);
  assert.equal(escapeRes.status, 403);

  // 7. GET /api/thread/file?mode=raw on a directory returns 400 rather than 404
  const dirRawRes = await fetch(`${server.url}/api/thread/file?${new URLSearchParams({ threadId, path: externalSharedDir, mode: "raw" })}`);
  assert.equal(dirRawRes.status, 400);
});

async function createSparseMarkedFile(filePath, totalBytes, headBytes, tailBytes) {
  const fh = await open(filePath, "w");
  try {
    if (headBytes?.length) {
      await fh.write(headBytes, 0, headBytes.length, 0);
    }
    if (tailBytes?.length) {
      await fh.write(tailBytes, 0, tailBytes.length, totalBytes - tailBytes.length);
    }
  } finally {
    await fh.close();
  }
}

test("GET /api/thread/file allows >80MB non-raster files on direct local/LAN requests while preserving remote 80MB and raster 32MB limits", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-lan-large-preview-"));
  const home = resolve(root, "codex");
  const workspace = resolve(root, "project");
  const dataDir = resolve(root, "data");
  await Promise.all([home, workspace, dataDir].map((dir) => mkdir(dir, { recursive: true })));

  const largeVideoBytes = 85 * 1024 * 1024;
  const largeHead = Buffer.from("0123456789abcdef");
  const largeTail = Buffer.from("TAIL");
  await createSparseMarkedFile(resolve(workspace, "sample-large.mp4"), largeVideoBytes, largeHead, largeTail);
  await createSparseMarkedFile(resolve(workspace, "sample-large.bin"), largeVideoBytes, largeHead, largeTail);
  await writeFile(resolve(workspace, "sample-small.mp4"), Buffer.alloc(32, 0x41));
  await createSparseMarkedFile(
    resolve(workspace, "huge-raster.png"),
    33 * 1024 * 1024,
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from([0x00]),
  );

  const rolloutPath = resolve(home, "rollout.jsonl");
  await writeFile(rolloutPath, [
    { timestamp: "2026-12-06T01:00:00Z", type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
    { timestamp: "2026-12-06T01:00:01Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] } },
    { timestamp: "2026-12-06T01:00:02Z", type: "event_msg", payload: { type: "task_complete", turn_id: "t1" } },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");

  const db = new DatabaseSync(resolve(home, "state_5.sqlite"));
  db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, source TEXT, model_provider TEXT, cwd TEXT, title TEXT, archived INTEGER, first_user_message TEXT, model TEXT, reasoning_effort TEXT, thread_source TEXT, preview TEXT, name TEXT, git_sha TEXT, git_branch TEXT, git_origin_url TEXT)`);
  db.prepare("INSERT INTO threads (id,rollout_path,created_at,updated_at,source,model_provider,cwd,title,archived,first_user_message,model,reasoning_effort,thread_source,preview,name) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("lan-large-thread", rolloutPath, 1700000000, 1700000001, "vscode", "openai", workspace, "大视频预览测试", 0, "hi", "gpt-6.1-sol", "medium", "user", "hi", "");
  db.close();

  const provider = new CodexProvider({
    env: {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      CODEX_BIN: fileURLToPath(new URL("./helpers/mock-codex-cli.mjs", import.meta.url)),
      AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", home }]),
    },
  });
  const server = await createAgentControlServer({
    port: 0,
    dataDir,
    providers: [provider],
    disableRelay: true,
    disableTunnel: true,
    disableUpdateCheck: true,
    env: { ...process.env, HOME: root, AGENT_CONTROL_DISABLE_AUTOMATIONS: "1" },
  });
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  await server.start();

  const threadId = "codex:default:lan-large-thread";
  const largeMetaUrl = `${server.url}/api/thread/file?${new URLSearchParams({ threadId, path: "sample-large.mp4" })}`;
  const largeBinMetaUrl = `${server.url}/api/thread/file?${new URLSearchParams({ threadId, path: "sample-large.bin" })}`;
  const largeRawUrl = `${server.url}/api/thread/file?${new URLSearchParams({ threadId, path: "sample-large.mp4", mode: "raw" })}`;
  const smallMetaUrl = `${server.url}/api/thread/file?${new URLSearchParams({ threadId, path: "sample-small.mp4" })}`;
  const hugePngUrl = `${server.url}/api/thread/file?${new URLSearchParams({ threadId, path: "huge-raster.png" })}`;

  // 1. Direct local/LAN meta for >80MB video succeeds
  const metaRes = await fetch(largeMetaUrl);
  assert.equal(metaRes.status, 200);
  const metaBody = await metaRes.json();
  assert.equal(metaBody.kind, "video");
  assert.equal(metaBody.size, largeVideoBytes);

  // 2. Direct local/LAN Range head request returns exact 16-byte marker
  const headRangeRes = await fetch(largeRawUrl, { headers: { Range: "bytes=0-15" } });
  assert.equal(headRangeRes.status, 206);
  assert.equal(headRangeRes.headers.get("content-range"), `bytes 0-15/${largeVideoBytes}`);
  assert.deepEqual(Buffer.from(await headRangeRes.arrayBuffer()), largeHead);

  // 3. Direct local/LAN Range tail request returns exact TAIL marker
  const tailStart = largeVideoBytes - 4;
  const tailEnd = largeVideoBytes - 1;
  const tailRangeRes = await fetch(largeRawUrl, { headers: { Range: `bytes=${tailStart}-${tailEnd}` } });
  assert.equal(tailRangeRes.status, 206);
  assert.equal(tailRangeRes.headers.get("content-range"), `bytes ${tailStart}-${tailEnd}/${largeVideoBytes}`);
  assert.deepEqual(Buffer.from(await tailRangeRes.arrayBuffer()), largeTail);

  // 4. Raster image cap remains 32MB even on direct local/LAN requests
  const hugePngRes = await fetch(hugePngUrl);
  assert.equal(hugePngRes.status, 403);

  // 5. Obtain a valid tunnel session cookie
  assert.ok(server.tunnelAuth.browserToken);
  const connectRes = await fetch(`${server.url}/connect/${encodeURIComponent(server.tunnelAuth.browserToken)}`, {
    redirect: "manual",
  });
  assert.equal(connectRes.status, 302);
  const sessionCookie = String(connectRes.headers.get("set-cookie") || "").split(";")[0];
  assert.match(sessionCookie, /^ac_tunnel_/);

  // 6. Proxied request keeps 80MB limit for non-video meta and raw video streaming, while allowing video meta with rawPreviewExceeded=true for compressed preview
  const proxiedHeaders = { Cookie: sessionCookie, "X-Forwarded-For": "203.0.113.10" };
  const proxiedBinMetaRes = await fetch(largeBinMetaUrl, { headers: proxiedHeaders });
  assert.equal(proxiedBinMetaRes.status, 403);
  assert.match((await proxiedBinMetaRes.json())?.error?.message || "", /文件大小超出预览限制/);

  const proxiedMetaRes = await fetch(largeMetaUrl, { headers: proxiedHeaders });
  assert.equal(proxiedMetaRes.status, 200);
  const proxiedMetaBody = await proxiedMetaRes.json();
  assert.equal(proxiedMetaBody.kind, "video");
  assert.equal(proxiedMetaBody.rawPreviewExceeded, true);

  const proxiedRawRes = await fetch(largeRawUrl, { headers: { ...proxiedHeaders, Range: "bytes=0-15" } });
  assert.equal(proxiedRawRes.status, 403);
  assert.match((await proxiedRawRes.json())?.error?.message || "", /文件大小超出预览限制/);

  // 7. Relay-header request keeps 80MB limit for raw video & non-video meta
  const relayBinRes = await fetch(largeBinMetaUrl, { headers: { Cookie: sessionCookie, "X-Ac-Via-Relay": "1" } });
  assert.equal(relayBinRes.status, 403);
  assert.match((await relayBinRes.json())?.error?.message || "", /文件大小超出预览限制/);
  const relayRawRes = await fetch(largeRawUrl, { headers: { Cookie: sessionCookie, "X-Ac-Via-Relay": "1" } });
  assert.equal(relayRawRes.status, 403);
  assert.match((await relayRawRes.json())?.error?.message || "", /文件大小超出预览限制/);

  // 8. Proxied request succeeds for small video (confirming 403 above is size limit, not auth)
  const proxiedSmallRes = await fetch(smallMetaUrl, { headers: proxiedHeaders });
  assert.equal(proxiedSmallRes.status, 200);
  const proxiedSmallBody = await proxiedSmallRes.json();
  assert.equal(proxiedSmallBody.kind, "video");
});
