#!/usr/bin/env node
/**
 * ac-models: inspect live agent/model availability, quotas, and account notes via RemoDeck.
 *
 *   remodeck models [list] [--provider <p>] [--profile <id>] [--available] [--refresh] [--json] [--url <url>]
 *   remodeck models recommend [--provider <p>] [--model <m>] [--refresh] [--json] [--url <url>]
 *   remodeck models note <provider:profileId> [<note...>] [--clear] [--json] [--url <url>]
 */
import { readFile } from "node:fs/promises";
import { defaultDataDir } from "../src/instance-identity.mjs";
import { createThreadMetaStore } from "../src/thread-meta-store.mjs";

const VALUE_FLAGS = new Set(["provider", "profile", "model", "url", "data-dir"]);

function parseArgs(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "-h") {
      flags.help = true;
    } else if (a.startsWith("--")) {
      const k = a.slice(2);
      if (VALUE_FLAGS.has(k)) {
        if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) {
          throw new Error(`参数 --${k} 缺少取值`);
        }
        flags[k] = argv[++i];
      } else {
        flags[k] = true;
      }
    } else {
      pos.push(a);
    }
  }
  return { flags, pos };
}

function baseUrlFrom(flags) {
  const raw = flags.url || process.env.AGENT_CONTROL_URL || `http://127.0.0.1:${process.env.PORT || 43310}`;
  return String(raw).replace(/\/+$/, "");
}

async function callApi(url, path, { method = "GET", body = null, timeoutMs = 6000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json", Accept: "application/json" } : { Accept: "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: ctrl.signal,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const err = new Error(data?.error?.message || `HTTP ${res.status}`);
      err.httpStatus = res.status;
      throw err;
    }
    return data;
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new Error(`请求 RemoDeck 超时（${url}${path}）`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function print(value) {
  process.stdout.write(typeof value === "string" ? `${value}\n` : `${JSON.stringify(value, null, 2)}\n`);
}

function formatDispatchText(data) {
  const profiles = Array.isArray(data?.profiles) ? data.profiles : [];
  const lines = [
    `RemoDeck 模型调度概览（可用 ${data?.availableCount ?? 0} / 总计 ${data?.totalCount ?? profiles.length}）`,
  ];
  if (!profiles.length) {
    lines.push("暂无匹配的智能体账号。");
    return lines.join("\n");
  }
  for (const p of profiles) {
    const statusIcon = p.available ? "✅ 可用" : `⛔ ${p.unavailableReason || p.dispatchStatus}`;
    const quotaText = p.quota?.summaryText ? ` · 额度: ${p.quota.summaryText}` : "";
    const remarkText = p.note ? ` · 备注: ${p.note}` : ` · 默认: ${p.defaultInfo || p.label}`;
    const modelIds = (Array.isArray(p.models) ? p.models : []).slice(0, 6).map((m) => (m.isDefault ? `${m.id}(默认)` : m.id));
    lines.push(`- [${p.key}] ${statusIcon}${quotaText}${remarkText}`);
    if (modelIds.length) {
      lines.push(`  模型: ${modelIds.join(", ")}${p.models.length > 6 ? ` ...(+${p.models.length - 6})` : ""}`);
    }
    if (p.dispatchHint?.cliCommand) {
      lines.push(`  调用: ${p.dispatchHint.cliCommand}`);
    }
  }
  return lines.join("\n");
}

function parseProfileKey(rawKey) {
  const raw = String(rawKey || "").trim();
  const idx = raw.indexOf(":");
  if (idx <= 0 || idx >= raw.length - 1) return null;
  return {
    provider: raw.slice(0, idx).trim(),
    profileId: raw.slice(idx + 1).trim(),
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    const src = await readFile(new URL(import.meta.url), "utf8");
    print(src.match(/\/\*\*([\s\S]*?)\*\//)[1].replace(/^ \* ?/gm, "").trim());
    return;
  }
  let cmd = "list";
  let rest = args;
  if (args[0] && !args[0].startsWith("-")) {
    cmd = args[0];
    rest = args.slice(1);
  }
  const { flags, pos } = parseArgs(rest);
  if (cmd === "help" || flags.help) {
    const src = await readFile(new URL(import.meta.url), "utf8");
    print(src.match(/\/\*\*([\s\S]*?)\*\//)[1].replace(/^ \* ?/gm, "").trim());
    return;
  }

  const apiUrl = baseUrlFrom(flags);

  if (cmd === "list" || cmd === "status") {
    const qs = new URLSearchParams();
    if (flags.provider) qs.set("provider", String(flags.provider));
    if (flags.profile) qs.set("profileId", String(flags.profile));
    if (flags.available) qs.set("available", "1");
    if (flags.refresh) qs.set("refresh", "1");
    const query = qs.toString() ? `?${qs.toString()}` : "";
    try {
      const data = await callApi(apiUrl, `/api/models/dispatch${query}`);
      print(flags.json ? data : formatDispatchText(data));
    } catch (err) {
      console.error(`无法读取 RemoDeck 模型调度状态（请确认服务已启动：remodeck start）：${err.message}`);
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === "recommend") {
    const qs = new URLSearchParams({ available: "1" });
    if (flags.provider) qs.set("provider", String(flags.provider));
    if (flags.refresh) qs.set("refresh", "1");
    try {
      const data = await callApi(apiUrl, `/api/models/dispatch?${qs.toString()}`);
      const wantModel = String(flags.model || "").trim().toLowerCase();
      let candidates = Array.isArray(data?.profiles) ? data.profiles : [];
      if (wantModel) {
        candidates = candidates.filter((p) =>
          (p.models || []).some((m) =>
            m.id.toLowerCase() === wantModel
            || m.id.toLowerCase().includes(wantModel)
            || m.displayName.toLowerCase().includes(wantModel),
          ),
        );
      }
      candidates.sort((a, b) => {
        const rankA = a.health?.status === "healthy" ? 0 : 1;
        const rankB = b.health?.status === "healthy" ? 0 : 1;
        if (rankA !== rankB) return rankA - rankB;
        const pctA = a.quota?.remainingPercent ?? 50;
        const pctB = b.quota?.remainingPercent ?? 50;
        if (pctA !== pctB) return pctB - pctA;
        return (a.health?.latencyMs ?? Number.MAX_SAFE_INTEGER) - (b.health?.latencyMs ?? Number.MAX_SAFE_INTEGER);
      });
      const best = candidates[0] || null;
      const result = {
        ok: Boolean(best),
        query: { provider: flags.provider || null, model: flags.model || null },
        recommended: best,
        alternatives: candidates.slice(1, 4),
      };
      if (flags.json) {
        print(result);
      } else if (best) {
        const matchedModel = wantModel
          ? (best.models || []).find((m) =>
              m.id.toLowerCase() === wantModel
              || m.id.toLowerCase().includes(wantModel)
              || String(m.displayName || "").toLowerCase().includes(wantModel),
            )?.id || best.defaultModel
          : best.defaultModel;
        print(`推荐调度: ${best.key} · 模型: ${matchedModel || "(默认)"} · ${best.quota?.summaryText || "可用"}${best.note ? ` · 备注: ${best.note}` : ""}`);
        if (best.dispatchHint?.cliCommand) {
          print(`调用方式: ${best.dispatchHint.cliCommand}`);
        }
      } else {
        print("暂无符合条件的可用模型/账号。");
        process.exitCode = 1;
      }
    } catch (err) {
      console.error(`无法获取推荐模型（请确认服务已启动：remodeck start）：${err.message}`);
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === "note") {
    const key = pos[0] || "";
    const parsed = parseProfileKey(key);
    if (!parsed) {
      console.error('用法: remodeck models note <provider:profileId> "<备注>" (或 --clear)');
      process.exitCode = 1;
      return;
    }
    const noteText = flags.clear ? "" : pos.slice(1).join(" ").trim();
    if (!flags.clear && !noteText) {
      console.error("请提供备注内容，或使用 --clear 清除备注恢复默认信息。");
      process.exitCode = 1;
      return;
    }
    const dataDir = flags["data-dir"] || defaultDataDir();
    if (!flags["data-dir"]) {
      try {
        await callApi(apiUrl, "/api/profile/meta", {
          method: "POST",
          body: { provider: parsed.provider, profileId: parsed.profileId, note: noteText },
        });
        print(flags.json ? { ok: true, key, note: noteText } : (noteText ? `已更新 ${key} 备注：${noteText}` : `已清除 ${key} 备注（恢复默认信息）`));
        return;
      } catch (err) {
        if (err?.httpStatus && err.httpStatus < 500) {
          console.error(err.message || `HTTP ${err.httpStatus}`);
          process.exitCode = 1;
          return;
        }
      }
    }
    const store = createThreadMetaStore({ dataDir });
    const saved = await store.setProfileMeta(key, { note: noteText });
    print(flags.json ? { ok: true, key, note: saved.note || "", offline: true } : (saved.note ? `已离线更新 ${key} 备注：${saved.note}` : `已离线清除 ${key} 备注`));
    return;
  }

  console.error(`未知子命令：${cmd}。使用 remodeck models --help 查看帮助。`);
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err?.message || String(err));
  process.exit(1);
});
