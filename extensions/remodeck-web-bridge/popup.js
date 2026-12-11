const SITE_NAMES = {
  gemini: "Gemini 网页版",
  aistudio: "Google AI Studio",
  chatgpt: "ChatGPT 网页版",
};

function renderStatus(res) {
  const badge = document.getElementById("connBadge");
  const portInput = document.getElementById("portInput");
  const tokenInput = document.getElementById("tokenInput");
  const sitesList = document.getElementById("sitesList");

  const connected = Boolean(res?.connected);
  badge.textContent = connected ? "已连接" : "未连接";
  badge.className = `badge${connected ? " ok" : ""}`;

  if (res?.port && document.activeElement !== portInput) {
    portInput.value = String(res.port);
  }
  if (typeof res?.token === "string" && document.activeElement !== tokenInput) {
    tokenInput.value = res.token;
  }

  sitesList.textContent = "";
  const sites = res?.sites || {};
  for (const id of Object.keys(SITE_NAMES)) {
    const info = sites[id] || {};
    const row = document.createElement("div");
    row.className = "site-row";
    const left = document.createElement("span");
    left.textContent = SITE_NAMES[id];
    const right = document.createElement("span");
    right.className = `site-state${info.open ? " open" : ""}`;
    if (info.open) {
      right.textContent = info.loggedIn === false ? "需登录" : "标签页就绪";
    } else {
      right.textContent = "未打开（发送时自动打开）";
    }
    row.appendChild(left);
    row.appendChild(right);
    sitesList.appendChild(row);
  }
}

async function refresh() {
  try {
    const res = await chrome.runtime.sendMessage({ type: "popup_get_status" });
    renderStatus(res);
  } catch {}
}

document.getElementById("saveBtn").addEventListener("click", async () => {
  const port = Number(document.getElementById("portInput").value) || 43310;
  const token = String(document.getElementById("tokenInput").value || "").trim();
  const btn = document.getElementById("saveBtn");
  btn.disabled = true;
  btn.textContent = "连接中…";
  try {
    await chrome.runtime.sendMessage({ type: "popup_save_config", port, token });
    await refresh();
  } finally {
    btn.disabled = false;
    btn.textContent = "保存并连接";
  }
});

void refresh();
