import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { MemoryVault } from "../src/memory-vault.mjs";
import { middleTruncate, redactDynamicSecrets } from "../src/secret-redactor.mjs";

test("redactDynamicSecrets catches dynamic credentials without false positives on personal notes", () => {
  const sk = "sk-" + "demo1234567890abcdefghij";
  const aiza = "AIza" + "1234567890abcdefghijklmnopqrstuvwxy";
  const ghp = "ghp_" + "a".repeat(36);
  const pat = "github_pat_" + "b".repeat(42);
  const jwt = "eyJ" + "hbGciOiJIUzI1NiJ9" + ".eyJzdWIiOiIxMjMifQ" + ".signature_part_xyz";
  const aws = "AKIA" + "1234567890ABCDEF";
  const pemHeader = "-----BEGIN " + "PRIVATE KEY-----";
  const pem = `${pemHeader}\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----`;
  const bearer = "Bearer " + "tok_1234567890abcdefghijklmno";

  const sample = [
    `openai=${sk}`,
    `google=${aiza}`,
    `gh=${ghp}`,
    `pat=${pat}`,
    `jwt=${jwt}`,
    `aws=${aws}`,
    `auth=${bearer}`,
    `MY_API_KEY=secret_value_12345`,
    `email=alice@example.com`,
    `phone=13800001234`,
    `password: plain_memo_value`,
    pem,
  ].join("\n");

  const res = redactDynamicSecrets(sample, { redactPasswords: false });
  assert.equal(res.redacted, true);
  assert.ok(res.redactedCount >= 9);
  assert.doesNotMatch(res.sanitized, new RegExp(sk));
  assert.doesNotMatch(res.sanitized, new RegExp(aiza));
  assert.doesNotMatch(res.sanitized, new RegExp(ghp));
  assert.doesNotMatch(res.sanitized, new RegExp(pat));
  assert.doesNotMatch(res.sanitized, /signature_part_xyz/);
  assert.doesNotMatch(res.sanitized, new RegExp(aws));
  assert.doesNotMatch(res.sanitized, /tok_1234567890/);
  assert.doesNotMatch(res.sanitized, /secret_value_12345/);
  assert.doesNotMatch(res.sanitized, /MIIEvQIBADANBg/);
  // Default vault mode preserves emails, phone numbers, and plain password memos.
  assert.match(res.sanitized, /alice@example\.com/);
  assert.match(res.sanitized, /13800001234/);
  assert.match(res.sanitized, /password: plain_memo_value/);

  // Strict outbound mode also redacts passwords and DB URI passwords.
  const strict = redactDynamicSecrets(
    "db=postgres://alice:hunter2pass@db.example.com:5432/app\npassword: plain_memo_value",
    { redactPasswords: true },
  );
  assert.equal(strict.redacted, true);
  assert.doesNotMatch(strict.sanitized, /hunter2pass/);
  assert.doesNotMatch(strict.sanitized, /plain_memo_value/);
  assert.match(strict.sanitized, /\[REDACTED_PASSWORD\]/);
});

test("middleTruncate preserves both head and tail when text exceeds maxChars", () => {
  const head = "HEAD_MARKER_START_";
  const tail = "_TAIL_MARKER_END";
  const huge = `${head}${"x".repeat(4000)}${tail}`;
  const out = middleTruncate(huge, 400);
  assert.ok(out.length <= 420);
  assert.ok(out.startsWith(head));
  assert.ok(out.endsWith(tail));
  assert.match(out, /已省略/);
});

test("MemoryVault redacts dynamic secrets across write methods and returns clean shapes for normal writes", async (t) => {
  const dir = await mkdtemp(resolve(os.tmpdir(), "ac-vault-redact-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const vault = new MemoryVault(dir);
  const fakeKey = "sk-" + "vaulttest1234567890abcdef";
  const fakeBearer = "Bearer " + "vault_bearer_secret_1234567890";

  // Clean write keeps original shape (no extra redacted field)
  const cleanFact = await vault.upsertFact("demo-app", "框架", "Node.js 22", { source: "code" });
  assert.equal(cleanFact.action, "inserted");
  assert.equal(cleanFact.redacted, undefined);
  assert.equal(cleanFact.redactedCount, undefined);

  // Secret-bearing fact
  const dirtyFact = await vault.upsertFact("demo-app", "测试键", `token is ${fakeKey}`, { source: "user" });
  assert.equal(dirtyFact.redacted, true);
  assert.equal(dirtyFact.redactedCount, 1);
  assert.doesNotMatch(dirtyFact.value, new RegExp(fakeKey));
  assert.match(dirtyFact.value, /\[REDACTED_API_KEY\]/);
  assert.ok(dirtyFact.warnings?.some((w) => w.includes("自动脱敏")));

  // Decision
  const dirtyDecision = await vault.addDecision("demo-app", `使用 ${fakeBearer} 鉴权`, { source: "agent" });
  assert.equal(dirtyDecision.redacted, true);
  assert.equal(dirtyDecision.redactedCount, 1);

  // Ledger
  const dirtyLedger = await vault.upsertLedger(
    "demo-app",
    "发布",
    { 版本: "v1", 密钥: `ghp_${"z".repeat(36)}` },
    { keys: ["版本"] },
  );
  assert.equal(dirtyLedger.redacted, true);
  assert.equal(dirtyLedger.redactedCount, 1);

  // WIP
  const dirtyWip = await vault.updateWip("demo-app", "task1", {
    title: "测试",
    goal: `接入 ${fakeKey}`,
    log: `拿到 ${fakeBearer}`,
  });
  assert.equal(dirtyWip.redacted, true);
  assert.equal(dirtyWip.redactedCount, 2);

  // Note
  const dirtyNote = await vault.addNote({
    scope: "demo-app",
    title: "调试记录",
    body: `记录 JWT=${"eyJ" + "abc1234567890" + ".def1234567890" + ".ghi1234567890"}`,
  });
  assert.equal(dirtyNote.redacted, true);
  assert.equal(dirtyNote.redactedCount, 1);

  const cardText = await readFile(resolve(dir, dirtyFact.file), "utf8");
  assert.doesNotMatch(cardText, new RegExp(fakeKey));
  assert.doesNotMatch(cardText, /vault_bearer_secret/);
});

test("redactDynamicSecretsText catches Cookie, Basic/Base64 Bearer, truncated PEM, RemoDeck keys, preserves code expressions, and resists ReDoS", async () => {
  const { redactDynamicSecretsText } = await import("../src/secret-redactor.mjs");
  const sample = [
    "Cookie: session_id=fake-session-123456; csrf_token=fake-csrf-999",
    "Authorization: Basic ZGVtbzpwYXNzMTIzNA==",
    "Authorization: Bearer AbCd+EfGh/IjKl=MnOp~QrStUvWx",
    "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBK\nMIIEvwIBADAN",
    "RELAY_KEY=rk_test_1234567890abcdef",
    "BRIDGE_TOKEN=rdwb_test_abcdef1234567890",
  ].join("\n");

  const redacted = redactDynamicSecretsText(sample, { redactPasswords: true });
  assert.doesNotMatch(redacted, /fake-session-123456/);
  assert.doesNotMatch(redacted, /ZGVtbzpwYXNzMTIzNA==/);
  assert.doesNotMatch(redacted, /AbCd\+EfGh\/IjKl=MnOp~QrStUvWx/);
  assert.doesNotMatch(redacted, /MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBK/);
  assert.doesNotMatch(redacted, /rk_test_1234567890abcdef/);
  assert.doesNotMatch(redacted, /rdwb_test_abcdef1234567890/);

  const codeSnippet = "const p = user?.pass();\nconst ok = checkPassword(input);";
  const preserved = redactDynamicSecretsText(codeSnippet, { redactPasswords: true });
  assert.equal(preserved, codeSnippet);

  const stress = "a.".repeat(15000);
  const t0 = performance.now();
  const stressOut = redactDynamicSecretsText(stress, { redactPasswords: true });
  assert.ok(performance.now() - t0 < 200, "redactor ReDoS stress input must finish under 200ms");
  assert.equal(stressOut.length, stress.length);
});
