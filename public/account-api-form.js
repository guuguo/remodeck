import { apiGet, apiPost } from "./api-client.js?v=20261211sidebarc";
import { renderPasteResult } from "./unified-accounts.js?v=20261211sidebarc";
import { t as translate } from "./i18n.js?v=20261211sidebarc";
import { escapeHtml } from "./markdown.js?v=20261211sidebarc";
import { apiTemplate, authorizeProfileWrite, createAccount, humanizeApiError, normalizeApiInput } from "./account-setup.js?v=20261211sidebarc";

const t = (key, vars) => translate(key, vars, typeof window === "undefined" ? "zh-CN" : undefined);

export function renderAccountApiFields({ provider = "codex", values = {}, allowLocal = false } = {}) {
  return `<label class="field"><span>${t("接口地址")}</span><input name="baseUrl" type="text" autocomplete="off" placeholder="https://relay.example.com/v1" value="${escapeHtml(values.baseUrl || "")}" /></label>
    <label class="field"><span>API Key</span><input name="apiKey" type="password" autocomplete="off" placeholder="API Key" /></label>
    <label class="field"><span>${t("默认模型")}</span><input name="model" type="text" list="${provider}ApiModels" value="${escapeHtml(values.model || "")}" /><datalist id="${provider}ApiModels"></datalist></label>
    <button type="button" class="btn-secondary btn-xs" data-api-models>${t("获取模型")}</button>
    <details><summary>${t("高级设置")}</summary>
      ${provider === "codex" ? `<label class="field"><span>${t("协议")}</span><select name="wireApi"><option value="responses"${values.wireApi !== "chat" ? " selected" : ""}>Responses</option><option value="chat"${values.wireApi === "chat" ? " selected" : ""}>Chat Completions</option></select></label>` : ""}
      <label class="field"><span>${t("名称（可选）")}</span><input name="name" maxlength="40" /></label>
    </details>
    ${allowLocal ? `<label class="field-checkbox"><input name="useLocal" type="checkbox" /><span>${t("也让终端里的 codex 使用这个配置（写入 ~/.codex）")}</span></label>` : ""}
    ${provider === "codex" ? `<details><summary>${t("粘贴自动拆分")}</summary><textarea data-api-paste rows="4" autocomplete="off" spellcheck="false"></textarea><button type="button" data-parse-paste>${t("解析粘贴内容")}</button><div data-paste-result role="status"></div></details>` : ""}
    <p data-api-status role="status"></p><button type="button" data-accept-base-url hidden>${t("采用建议地址并保存")}</button>
    <button type="submit" class="btn-primary btn-sm">${t("测试并保存（会发送 1 条极短请求）")}</button>`;
}

export function bindAccountApiForm(form, { provider = "codex", profile = null, getProfiles = () => [], onSaved = async () => {} } = {}) {
  const field = (name) => form.elements.namedItem(name);
  let createdId = "";
  let createdConfigured = false;
  const status = form.querySelector("[data-api-status]");
  const cleanInputs = () => {
    const clean = normalizeApiInput(field("baseUrl").value, field("apiKey").value);
    field("baseUrl").value = clean.baseUrl;
    field("apiKey").value = clean.apiKey;
    status.textContent = clean.notices.join(" · ");
    return clean;
  };
  let parsed = null;
  form.querySelector("[data-parse-paste]")?.addEventListener("click", async () => {
    const input = form.querySelector("[data-api-paste]");
    try {
      parsed = await apiPost("./api/profiles/codex/parse-paste", { rawText: input.value });
      input.value = "";
      for (const name of ["baseUrl", "apiKey"]) {
        if (parsed.fields[name].confidence === "certain") field(name).value = parsed.fields[name].value;
      }
      form.querySelector("[data-paste-result]").innerHTML = renderPasteResult(parsed);
    } catch { status.textContent = t("解析失败，请手动填写"); }
  });
  form.querySelector("[data-paste-result]")?.addEventListener("change", (event) => {
    const name = event.target.dataset.pasteChoice;
    if (name && event.target.value !== "") field(name).value = parsed.fields[name].candidates[Number(event.target.value)];
  });
  const suggestion = form.querySelector("[data-accept-base-url]");
  suggestion?.addEventListener("click", () => {
    field("baseUrl").value = suggestion.dataset.baseUrl;
    suggestion.hidden = true;
    form.requestSubmit();
  });
  form.addEventListener("input", () => { if (suggestion) suggestion.hidden = true; });
  form.addEventListener("change", (event) => {
    if (["baseUrl", "apiKey"].includes(event.target.name)) {
      try { cleanInputs(); } catch (error) { status.textContent = error.message; }
    }
  });
  form.querySelector("[data-api-models]")?.addEventListener("click", async () => {
    try {
      const res = await apiGet(`./api/models?provider=${provider}${profile?.id || createdId ? `&profileId=${encodeURIComponent(profile?.id || createdId)}` : ""}`);
      form.querySelector("datalist").innerHTML = (res.data || []).filter((m) => !m.provider || m.provider === provider).map((m) => `<option value="${escapeHtml(m.id || m.model)}"></option>`).join("");
      status.textContent = t("可选择模型，也可手动填写");
    } catch { status.textContent = t("获取模型失败，请手动填写"); }
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = form.querySelector('[type="submit"]');
    if (button.disabled) return;
    button.disabled = true;
    try {
      const clean = cleanInputs();
      if (!clean.apiKey && !profile?.apiConfig?.hasApiKey) { status.textContent = t("请输入 API Key"); return; }
      if (provider === "codex" && clean.apiKey && clean.baseUrl && !/\/v1$/.test(clean.baseUrl)) {
        const probe = await apiPost("./api/profiles/codex/test-connection", { ...clean, model: field("model").value.trim() });
        if (!probe.ok) throw new Error();
        if (probe.suggestedBaseUrl && probe.suggestedBaseUrl !== clean.baseUrl) {
          status.textContent = t("原地址返回 404，添加 /v1 后测通。是否采用 {url}？", { url: probe.suggestedBaseUrl });
          suggestion.dataset.baseUrl = probe.suggestedBaseUrl;
          suggestion.hidden = false;
          return;
        }
      }
      const local = field("useLocal")?.checked ? getProfiles().find((p) => p.provider === "codex" && p.isLocalDefault) : null;
      const target = profile || (createdId ? getProfiles().find((p) => p.id === createdId && p.provider === provider) || { provider, id: createdId, managed: true, apiConfig: { configured: createdConfigured } } : null);
      const localAuthorization = local ? await authorizeProfileWrite(local, "apikey") : {};
      if (localAuthorization === null) return;
      const authorization = await authorizeProfileWrite(target, "apikey");
      if (authorization === null) return;
      const profileId = target?.id || createdId || await createAccount(provider, { ...clean, name: field("name").value });
      if (!target) createdId = profileId;
      status.textContent = t("正在测试并保存…");
      if (createdId) createdConfigured = true;
      const saved = await apiPost("./api/profile/login", { provider, profileId, mode: "apikey", apiKey: clean.apiKey, baseUrl: clean.baseUrl, model: field("model").value.trim(), wireApi: field("wireApi")?.value || "", testConnection: provider === "codex", ...authorization });
      if (saved?.ok === false) throw new Error();
      if (saved.suggestedBaseUrl && saved.suggestedBaseUrl !== clean.baseUrl) {
        status.textContent = t("原地址返回 404，添加 /v1 后测通。是否采用 {url}？", { url: saved.suggestedBaseUrl });
        suggestion.dataset.baseUrl = saved.suggestedBaseUrl;
        suggestion.hidden = false;
        return;
      }
      if (provider !== "codex") {
        const probe = await apiPost("./api/profile/probe", { provider, profileId });
        if (!probe?.results?.some((r) => r.profileId === profileId && r.ok)) throw new Error();
      }
      if (local) {
        const localResult = await apiPost("./api/profile/login", { provider: "codex", profileId: local.id, mode: "apikey", apiKey: clean.apiKey, baseUrl: clean.baseUrl, model: field("model").value.trim(), wireApi: field("wireApi")?.value || "responses", ...localAuthorization });
        if (localResult?.ok === false) throw new Error();
      }
      field("apiKey").value = "";
      await onSaved(profileId);
      status.textContent = t("账号已测通");
    } catch (error) { status.textContent = humanizeApiError(error); }
    finally { button.disabled = false; }
  });
}

export { apiTemplate };
