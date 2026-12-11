import assert from "node:assert/strict";
import test from "node:test";
import { readdir, readFile } from "node:fs/promises";
import { TRANSLATIONS, WAVE1_TERMINOLOGY_KEYS, SUPPORTED_LOCALES, translateText } from "../public/i18n.js";

const placeholders = (text) => [...new Set(String(text).match(/\{[\w]+\}/g) || [])].sort();

test("Wave 1 frozen terminology is explicit in all five locales with matching placeholders", () => {
  assert.ok(WAVE1_TERMINOLOGY_KEYS.includes("账号"));
  for (const key of WAVE1_TERMINOLOGY_KEYS) {
    for (const { code } of SUPPORTED_LOCALES) {
      const value = TRANSLATIONS[code][key];
      assert.ok(typeof value === "string" && value.trim(), `${code}: ${key}`);
      assert.deepEqual(placeholders(value), placeholders(key), `${code}: ${key}`);
    }
  }
  assert.equal(translateText("账号", "en"), "Account");
  assert.equal(translateText("中转站", "en"), "Custom endpoint");
  assert.equal(translateText("本机", "en"), "This Mac");
  assert.equal(translateText("实例", "zh-CN"), "账号");
  assert.equal(translateText("远程", "en"), "Remote");
  assert.equal(translateText("工作目录（CWD）", "zh-CN"), "工作目录");
});

test("English and all historical locale key sets have 100% coverage without empty strings", () => {
  const keys = Object.keys(TRANSLATIONS["zh-CN"]).sort();
  for (const { code } of SUPPORTED_LOCALES) {
    assert.deepEqual(Object.keys(TRANSLATIONS[code]).sort(), keys, code);
    for (const key of keys) {
      assert.ok(TRANSLATIONS[code][key]?.trim(), `${code}: ${key}`);
      assert.deepEqual(placeholders(TRANSLATIONS[code][key]), placeholders(key), `${code}: ${key}`);
    }
  }
  for (const key of WAVE1_TERMINOLOGY_KEYS.filter((key) => key.includes("中转站"))) {
    assert.doesNotMatch(TRANSLATIONS.en[key], /relay/i, key);
  }
});

test("every static cache version matches ac-ui-version", async () => {
  const root = new URL("../public/", import.meta.url);
  const html = await readFile(new URL("index.html", root), "utf8");
  const version = html.match(/name="ac-ui-version" content="([^"]+)"/)[1];
  for (const file of await readdir(root)) {
    if (!/\.(?:m?js|html|css)$/.test(file)) continue;
    const text = await readFile(new URL(file, root), "utf8");
    for (const match of text.matchAll(/\.(?:m?js|css)\?v=([\w.-]+)/g)) assert.equal(match[1], version, `${file}: ${match[0]}`);
  }
});
