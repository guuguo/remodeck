import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { autoPreviewThreadImages } from "../public/image-preview-policy.js";
import { cleanClipboardTextForPastedImages, stripAttachedImagePaths } from "../public/image-attachment.js";
import { CodexProvider } from "../src/providers/codex-provider.mjs";
import { readLargeThreadPreview } from "../src/providers/codex-large-preview.mjs";
import { recoverCodexImagePreview } from "../src/providers/codex-image-preview.mjs";
import { createAgentControlServer } from "../src/server.mjs";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const dataUrl = `data:image/png;base64,${png.toString("base64")}`;
const record = (content) => ({ type: "response_item", payload: { type: "message", role: "user", content } });
const imageParts = (path, url = dataUrl) => [
  { type: "input_text", text: `<image name=[Image #1] path="${path}">` },
  { type: "input_image", image_url: url },
  { type: "input_text", text: "</image>" },
];

test("成功附加的图片路径不占正文，保留说明、其他文件和网络链接", () => {
  const file = { name: "abc.jpg" };
  assert.equal(stripAttachedImagePaths("工单\n/Users/a/abc.jpg 多人反馈工作台无数据", [file]), "工单\n多人反馈工作台无数据");
  assert.equal(stripAttachedImagePaths('看 "/Users/a/My Pictures/abc.jpg" 这张图', [file]), "看 这张图");
  assert.equal(stripAttachedImagePaths("D:\\微信图片\\abc.jpg 多人反馈", [file]), "多人反馈");
  const unchanged = "\n  保留缩进\nhttps://example.com/abc.jpg\n/Users/a/other.jpg 参考图片 abc.jpg\n";
  assert.equal(stripAttachedImagePaths(unchanged, [file]), unchanged);
  assert.equal(stripAttachedImagePaths("/Users/a/abc.jpg 出错", []), "/Users/a/abc.jpg 出错");

  // 含空格目录（如 Application Support、Data SSD）及 shell 转义空格、file:// URI
  const larkName = "img_v3_0217n_48cfee6f-a633-45ad-93fb-23f66296aa7g.jpg";
  const larkPath = `/Users/alice/Library/Application Support/LarkShell/sdk_storage/0123456789abcdef0123456789abcdef/resources/images/${larkName}`;
  assert.equal(stripAttachedImagePaths(larkPath, [{ name: larkName }]), "");
  assert.equal(stripAttachedImagePaths(`看下这个问题 ${larkPath} 怎么回事`, [{ name: larkName }]), "看下这个问题 怎么回事");

  const spaceFile = { name: "测试 截图.png" };
  assert.equal(stripAttachedImagePaths("看 /Volumes/Data SSD/dev/测试 截图.png 这张图", [spaceFile]), "看 这张图");
  assert.equal(stripAttachedImagePaths("看 /Users/alice/Application\\ Support/LarkShell/测试\\ 截图.png 这张图", [spaceFile]), "看 这张图");
  assert.equal(stripAttachedImagePaths("file:///Users/a/My%20Docs/%E6%B5%8B%E8%AF%95%20%E6%88%AA%E5%9B%BE.png 说明", [spaceFile]), "说明");
  assert.equal(stripAttachedImagePaths("file://localhost/Users/a/My Docs/测试 截图.png 说明", [spaceFile]), "说明");

  // 同行多路径/网址不跨路径误吞
  assert.equal(
    stripAttachedImagePaths("请对比 /Users/a/other.jpg 和 /Users/a/My Pictures/abc.jpg 这张图", [file]),
    "请对比 /Users/a/other.jpg 和 这张图",
  );
  const localAndHttps = "/Users/a/other.jpg 线上 https://example.com/abc.jpg";
  assert.equal(stripAttachedImagePaths(localAndHttps, [file]), localAndHttps);

  // 较长非匹配路径无性能退化
  const longNonMatching = `/Users/a/${"sub dir/".repeat(80)}other_file.txt 说明 ${"word ".repeat(80)}abc.jpg`;
  const startedAt = performance.now();
  assert.equal(stripAttachedImagePaths(longNonMatching, [file]), longNonMatching);
  assert.ok(performance.now() - startedAt < 50);
});

test("粘贴图片时同步清理剪贴板附带的本地路径与裸文件名，同时保留混合正文与无关链接", async () => {
  const larkPath = "/Users/alice/Library/Application Support/LarkShell/sdk_storage/0123456789abcdef0123456789abcdef/resources/images/img_v3_0217n_48cfee6f-a633-45ad-93fb-23f66296aa7g.jpg";

  // 飞书单图复制：真实文件名匹配 & 浏览器合成名 image.png
  assert.equal(cleanClipboardTextForPastedImages({
    plainText: larkPath,
    imageFiles: [{ name: "img_v3_0217n_48cfee6f-a633-45ad-93fb-23f66296aa7g.jpg" }],
  }), "");
  assert.equal(cleanClipboardTextForPastedImages({
    plainText: larkPath,
    imageFiles: [{ name: "image.png" }],
  }), "");

  // Finder 单图/多图复制：text/plain 为裸文件名
  assert.equal(cleanClipboardTextForPastedImages({
    plainText: "Screenshot 2026-11-23.png",
    imageFiles: [{ name: "Screenshot 2026-11-23.png" }],
  }), "");
  assert.equal(cleanClipboardTextForPastedImages({
    plainText: "a.png\nb.jpg",
    imageFiles: [{ name: "a.png" }, { name: "b.jpg" }],
  }), "");

  // 飞书混合消息：真实文件名、HTML <img> + 合成名、仅合成名三种情况
  const mixedText = `接口报错如下\n${larkPath}\n请帮忙排查`;
  assert.equal(cleanClipboardTextForPastedImages({
    plainText: mixedText,
    imageFiles: [{ name: "img_v3_0217n_48cfee6f-a633-45ad-93fb-23f66296aa7g.jpg" }],
  }), "接口报错如下\n请帮忙排查");
  assert.equal(cleanClipboardTextForPastedImages({
    plainText: mixedText,
    html: `<meta charset='utf-8'><span>接口报错如下</span><img src="file://${encodeURI(larkPath)}"><span>请帮忙排查</span>`,
    imageFiles: [{ name: "image.png" }],
  }), "接口报错如下\n请帮忙排查");
  assert.equal(cleanClipboardTextForPastedImages({
    plainText: mixedText,
    imageFiles: [{ name: "image.png" }],
  }), "接口报错如下\n请帮忙排查");

  // 独立路径行位于首行、中间行、末行时移除空行，但保留原有的空行结构
  assert.equal(cleanClipboardTextForPastedImages({
    plainText: `${larkPath}\n第一段\n\n第二段`,
    imageFiles: [{ name: "image.png" }],
  }), "第一段\n\n第二段");
  assert.equal(cleanClipboardTextForPastedImages({
    plainText: `第一段\n\n第二段\n${larkPath}`,
    imageFiles: [{ name: "image.png" }],
  }), "第一段\n\n第二段");

  // 不误删网络链接、非图片文件、普通文本里的图片名
  const safeMixed = "参考 https://example.com/abc.jpg 与 /Users/a/report.pdf 和 /Users/a/foo.txt 说明 abc.jpg";
  assert.equal(cleanClipboardTextForPastedImages({
    plainText: safeMixed,
    imageFiles: [{ name: "image.png" }],
  }), safeMixed);

  // 纯正常正文 + 粘贴图片时返回完全相等的原文
  const pureBody = "第一行说明\r\n\r\n  保持缩进与换行";
  assert.equal(cleanClipboardTextForPastedImages({
    plainText: pureBody,
    imageFiles: [{ name: "image.png" }],
  }), pureBody);

  // 验证 app.js paste 监听已接入同步清理并在变更或清空时阻止默认粘贴
  const appSource = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const pasteIdx = appSource.indexOf('$("promptInput").addEventListener("paste"');
  assert.ok(pasteIdx >= 0);
  const pasteBlock = appSource.slice(pasteIdx, pasteIdx + 1400);
  assert.match(pasteBlock, /cleanClipboardTextForPastedImages\(/);
  assert.match(pasteBlock, /if\s*\(!cleanedText\s*\|\|\s*cleanedText\s*!==\s*plainText\b[^)]*\)\s*\{\s*e\.preventDefault\(\);/);
});

test("自动预览观察可见附件卡，隐藏的图片节点不会阻断加载", async () => {
  const source = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const code = source.slice(source.indexOf("function deferredImageObservationTarget("), source.indexOf("function captureViewportAnchor("));
  const observed = [], loaded = [];
  let callback;
  const img = { dataset: { lazySrc: "./api/thread/image?test" }, closest: () => card };
  const card = { querySelector: () => img };
  const root = { querySelectorAll: () => [img] };
  vm.runInNewContext(`let deferredImageObserver = null, deferredObserveRafId = 0; ${code}\nscheduleDeferredImagesObservation(root);`, {
    root, $: () => root,
    syncThreadImagesUnlockedClass() {}, hydrateRevealedDeferredImages() {},
    isThreadImagesUnlocked: () => true,
    requestAnimationFrame: (fn) => { fn(); return 1; },
    revealedDeferredImageSrcs: new Set(),
    activateDeferredImage: (target) => loaded.push(target),
    IntersectionObserver: class { constructor(fn) { callback = fn; } observe(target) { observed.push(target); } },
  });
  assert.deepEqual(observed, [card]);
  callback([{ target: card, isIntersecting: false, intersectionRatio: 0 }]);
  assert.deepEqual(loaded, []);
  callback([{ target: card, isIntersecting: true, intersectionRatio: 1 }]);
  assert.deepEqual(loaded, [img]);
});

test("电脑本机及手机局域网默认预览；公网中继保留按需加载", () => {
  for (const hostname of ["localhost", "127.0.0.1", "[::1]", "192.168.1.8", "10.1.2.3", "172.16.0.1", "172.31.255.254", "macbook.local"]) {
    assert.equal(autoPreviewThreadImages({ hostname, finePointer: true }), true, hostname);
    assert.equal(autoPreviewThreadImages({ hostname, finePointer: false }), true, `触屏 ${hostname}`);
  }
  for (const hostname of ["relay.example.com", "8.8.8.8", "172.15.0.1", "172.32.0.1", "192.169.1.8", "192.168.300.1"]) {
    assert.equal(autoPreviewThreadImages({ hostname, finePointer: true }), false, hostname);
    assert.equal(autoPreviewThreadImages({ hostname, finePointer: false }), false, `触屏 ${hostname}`);
  }
});

test("Codex 临时图片丢失后通过原图片 API 恢复，保留历史体积、权限和现存文件优先级", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-img-recovery-"));
  const home = resolve(root, "codex"), workspace = resolve(root, "project"), dataDir = resolve(root, "data");
  await Promise.all([home, workspace].map((dir) => mkdir(dir, { recursive: true })));
  const rolloutPath = resolve(home, "rollout.jsonl");
  const missingPath = resolve(os.tmpdir(), `codex-clipboard-${root.split("/").at(-1)}.png`);
  const currentPath = resolve(workspace, "current.png");
  await writeFile(currentPath, png);
  const records = [
    { timestamp: "2026-11-18T01:00:00Z", type: "event_msg", payload: { type: "task_started", turn_id: "turn-image" } },
    { ...record([...imageParts("other.png", "data:image/png;base64,aW52YWxpZA=="), ...imageParts(missingPath), { type: "input_text", text: "看图" }]), timestamp: "2026-11-18T01:00:01Z" },
    { timestamp: "2026-11-18T01:00:01Z", type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "local_image", path: missingPath }, { type: "text", text: "看图" }] } } },
    record(imageParts("current.png", "data:image/png;base64,aW52YWxpZA==")),
    { timestamp: "2026-11-18T01:00:02Z", type: "event_msg", payload: { type: "task_complete", turn_id: "turn-image" } },
  ];
  const originalRollout = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
  await writeFile(rolloutPath, originalRollout);
  const db = new DatabaseSync(resolve(home, "state_5.sqlite"));
  db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, source TEXT, model_provider TEXT, cwd TEXT, title TEXT, archived INTEGER, first_user_message TEXT, model TEXT, reasoning_effort TEXT, thread_source TEXT, preview TEXT, name TEXT, git_sha TEXT, git_branch TEXT, git_origin_url TEXT)`);
  db.prepare("INSERT INTO threads (id,rollout_path,created_at,updated_at,source,model_provider,cwd,title,archived,first_user_message,model,reasoning_effort,thread_source,preview,name) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run("image-thread", rolloutPath, 1700000000, 1700000001, "vscode", "openai", workspace, "图片预览", 0, "看图", "gpt-6.1-sol", "medium", "user", "看图", "");
  db.close();
  const provider = new CodexProvider({ env: { ...process.env, HOME: root, USERPROFILE: root, CODEX_BIN: fileURLToPath(new URL("./helpers/mock-codex-cli.mjs", import.meta.url)), AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", home }]) } });
  const server = await createAgentControlServer({ port: 0, dataDir, providers: [provider], disableRelay: true, disableTunnel: true, disableUpdateCheck: true, env: { ...process.env, HOME: root, AGENT_CONTROL_DISABLE_AUTOMATIONS: "1" } });
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  await server.start();
  const urlFor = (path, extra = {}) => `${server.url}/api/thread/image?${new URLSearchParams({ threadId: "codex:default:image-thread", path, ...extra })}`;
  const recovered = await fetch(urlFor(missingPath));
  assert.equal(recovered.status, 200);
  assert.match(recovered.headers.get("content-type"), /image\/png/);
  assert.deepEqual(Buffer.from(await recovered.arrayBuffer()), png);
  const head = await fetch(urlFor(missingPath, { raw: "1" }), { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(Number(head.headers.get("content-length")), png.length);
  assert.equal(await head.text(), "");
  const cached = await fetch(urlFor(missingPath), { headers: { "If-None-Match": recovered.headers.get("etag") } });
  assert.equal(cached.status, 304);
  assert.equal((await fetch(urlFor(currentPath))).status, 200);
  assert.equal((await fetch(urlFor("other.png"))).status, 404, "无效内嵌图不得作为图片返回");
  assert.equal((await fetch(urlFor("unknown.png"))).status, 404, "没有对应转录的图片仍返回不存在");
  assert.equal((await fetch(urlFor("../outside.png"))).status, 403);
  assert.equal((await fetch(urlFor(resolve(root, "outside.png")))).status, 403);
  assert.equal((await fetch(urlFor(resolve(workspace, ".env.png")))).status, 403);
  const preview = await readLargeThreadPreview(rolloutPath, { limit: 10 });
  assert.doesNotMatch(JSON.stringify(preview), /data:image/);
  assert.equal(await readFile(rolloutPath, "utf8"), originalRollout);
  await assert.rejects(stat(missingPath), { code: "ENOENT" });
  // 恢复结果只写控制台缓存；不改 Codex 转录，也不重建系统临时附件。
});

test("恢复图片按同一 wrapper 配对，不借用助手图、其他附件或超限数据", async (t) => {
  const root = await mkdtemp(resolve(os.tmpdir(), "ac-img-pair-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rolloutPath = resolve(root, "rollout.jsonl");
  const args = { rolloutPath, cwd: root, cacheDir: resolve(root, "cache"), maxBytes: 1024 };
  await writeFile(rolloutPath, [
    record(imageParts("a.png", "data:image/png;base64,aW52YWxpZA==")),
    record(imageParts("b.png")),
    { type: "response_item", payload: { type: "message", role: "assistant", content: imageParts("assistant.png") } },
  ].map(JSON.stringify).join("\n"));
  assert.equal(await recoverCodexImagePreview({ ...args, targetPath: resolve(root, "a.png") }), null);
  assert.equal(await recoverCodexImagePreview({ ...args, targetPath: resolve(root, "assistant.png") }), null);
  assert.equal(await recoverCodexImagePreview({ ...args, targetPath: resolve(root, "b.png"), maxBytes: 8 }), null);
  const recovered = await recoverCodexImagePreview({ ...args, targetPath: resolve(root, "b.png") });
  assert.deepEqual(await readFile(recovered.filePath), png);
});

test("SVG 图片预览打通服务端 CSP、Markdown 内联与附图卡、大图缩放弹窗及大图落盘转存", async (t) => {
  const { renderMarkdown, renderTurnHtml } = await import("../public/markdown.js");
  const { isComposerImageFile } = await import("../public/image-attachment.js");
  const { capOversizedThreadInlineImages, offloadOversizedThreadInlineImages } = await import("../src/provider-hub.mjs");

  assert.equal(isComposerImageFile({ name: "diagram.svg", type: "" }), true);

  const root = await mkdtemp(resolve(os.tmpdir(), "ac-svg-preview-"));
  const home = resolve(root, "codex");
  const workspace = resolve(root, "project");
  const dataDir = resolve(root, "data");
  await Promise.all([home, workspace].map((dir) => mkdir(dir, { recursive: true })));

  const validSvg = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<!-- Generated diagram -->",
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120">',
    "  <style>.box { fill: #2563eb; }</style>",
    '  <rect class="box" x="10" y="10" width="220" height="100" rx="12" />',
    "</svg>",
  ].join("\n");
  await writeFile(resolve(workspace, "arch.svg"), validSvg, "utf8");
  await writeFile(resolve(workspace, "spoof.svg"), "<!DOCTYPE html><html><body><script>alert(1)</script></body></html>", "utf8");
  await writeFile(resolve(workspace, "binary.svg"), Buffer.from([0x00, 0x3c, 0x73, 0x76, 0x67, 0x3e]));

  const rolloutPath = resolve(home, "rollout.jsonl");
  await writeFile(rolloutPath, `${JSON.stringify({ timestamp: "2026-12-11T01:00:00Z", type: "event_msg", payload: { type: "task_started", turn_id: "t-svg" } })}\n`);
  const db = new DatabaseSync(resolve(home, "state_5.sqlite"));
  db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, source TEXT, model_provider TEXT, cwd TEXT, title TEXT, archived INTEGER, first_user_message TEXT, model TEXT, reasoning_effort TEXT, thread_source TEXT, preview TEXT, name TEXT, git_sha TEXT, git_branch TEXT, git_origin_url TEXT)");
  db.prepare("INSERT INTO threads (id,rollout_path,created_at,updated_at,source,model_provider,cwd,title,archived,first_user_message,model,reasoning_effort,thread_source,preview,name) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("svg-thread", rolloutPath, 1700000000, 1700000001, "vscode", "openai", workspace, "SVG 预览", 0, "看图", "gpt-5.4", "medium", "user", "看图", "");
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

  const threadId = "codex:default:svg-thread";
  const urlFor = (p) => `${server.url}/api/thread/image?${new URLSearchParams({ threadId, path: p, raw: "1" })}`;

  const svgRes = await fetch(urlFor("arch.svg"));
  assert.equal(svgRes.status, 200);
  assert.match(svgRes.headers.get("content-type") || "", /image\/svg\+xml/);
  const csp = svgRes.headers.get("content-security-policy") || "";
  assert.match(csp, /sandbox;/);
  assert.match(csp, /style-src 'unsafe-inline'/);
  assert.equal(await svgRes.text(), validSvg);

  assert.equal((await fetch(urlFor("spoof.svg"))).status, 403);
  assert.equal((await fetch(urlFor("binary.svg"))).status, 403);

  const mdHtml = renderMarkdown("![架构图](arch.svg)", { threadId });
  assert.match(mdHtml, /class="md-inline-img"/);
  assert.match(mdHtml, /path=arch\.svg&amp;raw=1/);

  const turnHtml = renderTurnHtml({
    id: "turn-svg-1",
    status: "completed",
    items: [{ id: "m1", type: "agentMessage", text: "已输出矢量图 `arch.svg`" }],
  }, { threadId });
  assert.match(turnHtml, /agent-output-images/);
  assert.match(turnHtml, /data-preview-caption="arch\.svg"/);
  assert.doesNotMatch(turnHtml, /w=1280/);

  // openFilePreviewModal routes .svg directly into openImagePreviewModal with vector zoom controls enabled
  const appSource = await readFile(new URL("../public/app.js", import.meta.url), "utf8");
  const extract = (marker) => {
    const start = appSource.indexOf(marker);
    assert.ok(start >= 0, `missing ${marker}`);
    const endIdx = appSource.indexOf("\n}", start);
    return appSource.slice(start, endIdx + 2);
  };
  const preStart = appSource.indexOf("const PREVIEW_RASTER_RE");
  const preLine = appSource.slice(preStart, appSource.indexOf("\n", preStart));
  const nodes = new Map();
  const addedClasses = new Set();
  const $ = (id) => {
    if (!nodes.has(id)) {
      nodes.set(id, {
        hidden: true,
        dataset: {},
        style: {},
        classList: {
          add: (...c) => c.forEach((x) => addedClasses.add(x)),
          remove: (...c) => c.forEach((x) => addedClasses.delete(x)),
        },
        setAttribute() {},
        showModal() { this.open = true; },
      });
    }
    return nodes.get(id);
  };
  const ctx = vm.createContext({
    URL,
    encodeURIComponent,
    location: { href: "http://127.0.0.1:43310/", hostname: "127.0.0.1" },
    isLoopbackHostname: () => true,
    state: { activeThread: { id: threadId, cwd: workspace }, threads: [] },
    $,
  });
  vm.runInContext(
    [preLine, extract("function resolveImagePreviewLocalPath("), extract("function openImagePreviewModal("), extract("async function openFilePreviewModal(")].join("\n"),
    ctx,
  );
  await ctx.openFilePreviewModal(threadId, "arch.svg");
  assert.equal($("imagePreviewModal").open, true);
  assert.equal(ctx.state.imagePreview.vectorImg, true);
  assert.equal($("imagePreviewZoomInBtn").hidden, false);
  assert.equal($("imagePreviewZoomOutBtn").hidden, false);
  assert.equal($("imagePreviewLoadRawBtn").hidden, true);
  assert.ok(addedClasses.has("is-svg-asset"));

  // >1.6MB uncompressed local PNG and inline SVG offload to localImage instead of being stripped by capOversizedThreadInlineImages
  const largePngBuf = Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024, 0)]);
  const largePngDataUrl = `data:image/png;base64,${largePngBuf.toString("base64")}`;
  const svgDataUrl = `data:image/svg+xml;base64,${Buffer.from(validSvg + " ".repeat(20 * 1024)).toString("base64")}`;
  const threadWithLargeInline = {
    id: threadId,
    turns: [{
      id: "t1",
      items: [{
        type: "userMessage",
        content: [
          { type: "image", url: largePngDataUrl, name: "4k.png" },
          { type: "image", url: svgDataUrl, name: "arch.svg" },
        ],
      }],
    }],
  };
  const offloaded = await offloadOversizedThreadInlineImages(threadWithLargeInline, {
    cacheDir: resolve(dataDir, "image-previews"),
    threadKey: threadId,
  });
  const capped = capOversizedThreadInlineImages(offloaded);
  const parts = capped.turns[0].items[0].content;
  assert.equal(parts[0].type, "localImage");
  assert.match(parts[0].path, /\.png$/);
  assert.equal(parts[1].type, "localImage");
  assert.match(parts[1].path, /\.svg$/);
});

test("SVG 双重防御：拦截 XXE 实体，并在服务端与内联 Markdown 中剥离脚本、事件属性及危险协议", async (t) => {
  const { hasValidImageMagic, sanitizeSvgTextForPreview } = await import("../src/file-preview.mjs");
  const { renderMarkdown } = await import("../public/markdown.js");

  const xxeSvg = '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg"><text>&xxe;</text></svg>';
  assert.equal(hasValidImageMagic(Buffer.from(xxeSvg, "utf8"), ".svg"), false);

  const dirtySvg = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60" onload="alert(1)">',
    '  <style>.ok { fill: #16a34a; }</style>',
    '  <script>window.top.fetch("/api/mcp/config")</script>',
    '  <iframe src="https://example.com/evil"></iframe>',
    '  <set attributeName="onload" to="alert(2)" />',
    '  <a href="javascript:alert(3)" xlink:href="data:text/html,<script>alert(4)</script>">',
    '    <rect class="ok" x="4" y="4" width="112" height="52" onclick="evil()" />',
    '  </a>',
    '  <foreignObject x="10" y="10" width="80" height="30"><div xmlns="http://www.w3.org/1999/xhtml">Mermaid 节点</div></foreignObject>',
    '</svg>',
  ].join("\n");

  const cleaned = sanitizeSvgTextForPreview(dirtySvg);
  assert.doesNotMatch(cleaned, /<script\b/i);
  assert.doesNotMatch(cleaned, /<iframe\b/i);
  assert.doesNotMatch(cleaned, /\bonload\s*=/i);
  assert.doesNotMatch(cleaned, /\bonclick\s*=/i);
  assert.doesNotMatch(cleaned, /attributeName\s*=\s*"onload"/i);
  assert.doesNotMatch(cleaned, /javascript:|data:text\/html/i);
  assert.match(cleaned, /<style>\.ok \{ fill: #16a34a; \}<\/style>/);
  assert.match(cleaned, /Mermaid 节点/);

  const root = await mkdtemp(resolve(os.tmpdir(), "ac-svg-defense-"));
  const home = resolve(root, "codex");
  const workspace = resolve(root, "project");
  const dataDir = resolve(root, "data");
  await Promise.all([home, workspace].map((dir) => mkdir(dir, { recursive: true })));
  await writeFile(resolve(workspace, "dirty.svg"), dirtySvg, "utf8");
  await writeFile(resolve(workspace, "xxe.svg"), xxeSvg, "utf8");

  const rolloutPath = resolve(home, "rollout.jsonl");
  await writeFile(rolloutPath, `${JSON.stringify({ timestamp: "2026-12-11T01:00:00Z", type: "event_msg", payload: { type: "task_started", turn_id: "t-svg-def" } })}\n`);
  const db = new DatabaseSync(resolve(home, "state_5.sqlite"));
  db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, source TEXT, model_provider TEXT, cwd TEXT, title TEXT, archived INTEGER, first_user_message TEXT, model TEXT, reasoning_effort TEXT, thread_source TEXT, preview TEXT, name TEXT, git_sha TEXT, git_branch TEXT, git_origin_url TEXT)");
  db.prepare("INSERT INTO threads (id,rollout_path,created_at,updated_at,source,model_provider,cwd,title,archived,first_user_message,model,reasoning_effort,thread_source,preview,name) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("svg-def-thread", rolloutPath, 1700000000, 1700000001, "vscode", "openai", workspace, "SVG 防御", 0, "看图", "gpt-5.4", "medium", "user", "看图", "");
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

  const threadId = "codex:default:svg-def-thread";
  const dirtyRes = await fetch(`${server.url}/api/thread/image?${new URLSearchParams({ threadId, path: "dirty.svg", raw: "1" })}`);
  assert.equal(dirtyRes.status, 200);
  const csp = dirtyRes.headers.get("content-security-policy") || "";
  assert.match(csp, /sandbox;/);
  assert.match(csp, /form-action 'none'/);
  assert.match(csp, /frame-ancestors 'self'/);
  assert.match(csp, /base-uri 'none'/);
  assert.equal(dirtyRes.headers.get("referrer-policy"), "no-referrer");
  const bodyText = await dirtyRes.text();
  assert.doesNotMatch(bodyText, /<script\b|onload=|onclick=|javascript:/i);
  assert.match(bodyText, /Mermaid 节点/);

  const xxeRes = await fetch(`${server.url}/api/thread/image?${new URLSearchParams({ threadId, path: "xxe.svg", raw: "1" })}`);
  assert.equal(xxeRes.status, 403);

  // Markdown data:image/svg+xml;base64 inline sanitization
  const dirtyB64 = Buffer.from(dirtySvg, "utf8").toString("base64");
  const mdOut = renderMarkdown(`![内联图](data:image/svg+xml;base64,${dirtyB64})`);
  const srcMatch = mdOut.match(/src="data:image\/svg\+xml;base64,([^"]+)"/);
  assert.ok(srcMatch, "合法 SVG data URL 净化后仍可渲染");
  const decodedMdSvg = Buffer.from(srcMatch[1], "base64").toString("utf8");
  assert.doesNotMatch(decodedMdSvg, /<script\b|onload=|onclick=|javascript:/i);
  assert.match(decodedMdSvg, /Mermaid 节点/);

  const xxeB64 = Buffer.from(xxeSvg, "utf8").toString("base64");
  const xxeMdOut = renderMarkdown(`![恶意图](data:image/svg+xml;base64,${xxeB64})`);
  assert.doesNotMatch(xxeMdOut, /data:image\/svg\+xml/);
});

test("超大视频远程压缩预览：突破远程 80MB 直传限制，按需转码至临时文件并支持 Range 播放与 7 天过期清理", async (t) => {
  const { chmod, truncate, utimes } = await import("node:fs/promises");
  const { pruneVideoCacheDir, VIDEO_CACHE_TTL_MS } = await import("../src/file-preview.mjs");

  const root = await mkdtemp(resolve(os.tmpdir(), "ac-video-compress-"));
  const home = resolve(root, "codex");
  const workspace = resolve(root, "project");
  const dataDir = resolve(root, "data");
  const videoCacheDir = resolve(root, "video-cache");
  await Promise.all([home, workspace, videoCacheDir].map((dir) => mkdir(dir, { recursive: true })));

  // Create a fast mock ffmpeg binary that writes a small synthetic MP4 output without real CPU encoding
  const mockFfmpeg = resolve(root, "mock-ffmpeg.mjs");
  const fakeMp4Payload = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");
  await writeFile(
    mockFfmpeg,
    `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const outPath = process.argv.at(-1);
writeFileSync(outPath, Buffer.concat([Buffer.from(${JSON.stringify(fakeMp4Payload.toString("hex"))}, "hex"), Buffer.alloc(4096, 0x61)]));
`,
    "utf8",
  );
  await chmod(mockFfmpeg, 0o755);

  // Create a 90 MB sparse video file (> 80 MB remote raw limit) instantaneously
  const bigVideoPath = resolve(workspace, "demo-recording.mp4");
  await writeFile(bigVideoPath, fakeMp4Payload);
  await truncate(bigVideoPath, 90 * 1024 * 1024);

  const rolloutPath = resolve(home, "rollout.jsonl");
  await writeFile(rolloutPath, `${JSON.stringify({ timestamp: "2026-12-11T01:00:00Z", type: "event_msg", payload: { type: "task_started", turn_id: "t-vid" } })}\n`);
  const db = new DatabaseSync(resolve(home, "state_5.sqlite"));
  db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, source TEXT, model_provider TEXT, cwd TEXT, title TEXT, archived INTEGER, first_user_message TEXT, model TEXT, reasoning_effort TEXT, thread_source TEXT, preview TEXT, name TEXT, git_sha TEXT, git_branch TEXT, git_origin_url TEXT)");
  db.prepare("INSERT INTO threads (id,rollout_path,created_at,updated_at,source,model_provider,cwd,title,archived,first_user_message,model,reasoning_effort,thread_source,preview,name) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("vid-thread", rolloutPath, 1700000000, 1700000001, "vscode", "openai", workspace, "大视频预览", 0, "看视频", "gpt-5.4", "medium", "user", "看视频", "");
  db.close();

  const testEnv = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    AGENT_CONTROL_DISABLE_AUTOMATIONS: "1",
    AGENT_CONTROL_FFMPEG_BIN: mockFfmpeg,
    CODEX_BIN: fileURLToPath(new URL("./helpers/mock-codex-cli.mjs", import.meta.url)),
    AGENT_CONTROL_CODEX_HOMES: JSON.stringify([{ id: "default", home }]),
  };
  const provider = new CodexProvider({ env: testEnv });
  const server = await createAgentControlServer({
    port: 0,
    dataDir,
    videoCacheDir,
    providers: [provider],
    disableRelay: true,
    disableTunnel: true,
    disableUpdateCheck: true,
    env: testEnv,
  });
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  await server.start();

  const threadId = "codex:default:vid-thread";
  const remoteHeaders = { "x-ac-via-relay": "1" };

  // 1. Over remote relay, mode=meta succeeds on 90 MB video while mode=raw is blocked with 403
  const metaBeforeRes = await fetch(
    `${server.url}/api/thread/file?${new URLSearchParams({ threadId, path: "demo-recording.mp4" })}`,
    { headers: remoteHeaders },
  );
  assert.equal(metaBeforeRes.status, 200);
  const metaBefore = await metaBeforeRes.json();
  assert.equal(metaBefore.kind, "video");
  assert.equal(metaBefore.rawPreviewExceeded, true);
  assert.equal(metaBefore.canCompressPreview, true);
  assert.equal(metaBefore.compressedPreview?.ready, false);

  const rawBlockedRes = await fetch(
    `${server.url}/api/thread/file?${new URLSearchParams({ threadId, path: "demo-recording.mp4", mode: "raw" })}`,
    { headers: remoteHeaders },
  );
  assert.equal(rawBlockedRes.status, 403);

  // 2. Click "压缩预览" -> POST /api/thread/video-compress generates cached lightweight MP4
  const compRes = await fetch(`${server.url}/api/thread/video-compress`, {
    method: "POST",
    headers: { ...remoteHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ threadId, path: "demo-recording.mp4" }),
  });
  assert.equal(compRes.status, 200);
  const compJson = await compRes.json();
  assert.equal(compJson.status, "ready");
  assert.equal(compJson.compressedSize, fakeMp4Payload.length + 4096);
  assert.equal(compJson.cacheTtlDays, 7);

  // 3. Subsequent mode=meta reports compressedPreview.ready = true, and mode=compressed supports HTTP Range 206
  const metaAfter = await (await fetch(
    `${server.url}/api/thread/file?${new URLSearchParams({ threadId, path: "demo-recording.mp4" })}`,
    { headers: remoteHeaders },
  )).json();
  assert.equal(metaAfter.compressedPreview?.ready, true);
  assert.equal(metaAfter.compressedPreview?.size, fakeMp4Payload.length + 4096);

  const rangeRes = await fetch(
    `${server.url}/api/thread/file?${new URLSearchParams({ threadId, path: "demo-recording.mp4", mode: "compressed" })}`,
    { headers: { ...remoteHeaders, Range: "bytes=0-11" } },
  );
  assert.equal(rangeRes.status, 206);
  assert.match(rangeRes.headers.get("content-type") || "", /video\/mp4/);
  assert.equal(Buffer.from(await rangeRes.arrayBuffer()).length, 12);

  // 4. 7-day TTL cleanup removes expired cached MP4 & stale .tmp-* while retaining fresh cache
  const expiredMp4 = resolve(videoCacheDir, "expired-old.mp4");
  const staleTmp = resolve(videoCacheDir, "abandoned.tmp-999.mp4");
  await writeFile(expiredMp4, "old");
  await writeFile(staleTmp, "tmp");
  const eightDaysAgo = new Date(Date.now() - VIDEO_CACHE_TTL_MS - 24 * 3600 * 1000);
  await utimes(expiredMp4, eightDaysAgo, eightDaysAgo);
  await utimes(staleTmp, eightDaysAgo, eightDaysAgo);

  const pruned = await pruneVideoCacheDir(videoCacheDir);
  assert.equal(pruned.deletedCount, 2);
  assert.equal(pruned.remainingCount, 1);
  await assert.rejects(stat(expiredMp4), { code: "ENOENT" });
  await assert.rejects(stat(staleTmp), { code: "ENOENT" });
});
