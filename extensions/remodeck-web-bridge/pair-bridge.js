(function initPairBridge() {
  const path = window.location.pathname;
  if (path !== "/" && path !== "/index.html") return;
  const isRemoDeckConsole = Boolean(document.querySelector('meta[name="ac-ui-version"]'));
  if (!isRemoDeckConsole) return;

  async function announceReady() {
    try {
      const status = await chrome.runtime.sendMessage({ type: "bridge_pair_status" });
      if (!status?.ok) return;
      window.postMessage(
        {
          source: "remodeck-extension",
          type: "REMODECK_EXTENSION_READY",
          version: status?.version || "",
          connected: Boolean(status?.connected),
          hasToken: Boolean(status?.hasToken),
        },
        window.location.origin,
      );
    } catch {}
  }

  window.addEventListener("message", async (event) => {
    if (event.source !== window) return;
    if (event.origin !== window.location.origin) return;
    const msg = event.data;
    if (!msg || typeof msg !== "object" || msg.source !== "remodeck-console") return;

    if (msg.type === "REMODECK_BRIDGE_PING") {
      await announceReady();
      return;
    }

    if (msg.type === "REMODECK_BRIDGE_PAIR") {
      const token = String(msg.token || "").trim();
      const port = Number(msg.port) || 43310;
      const currentPort = Number(window.location.port || 80);
      if (!token.startsWith("rdwb_") || port < 1 || port > 65535 || currentPort !== port) {
        window.postMessage(
          {
            source: "remodeck-extension",
            type: "REMODECK_BRIDGE_PAIRED",
            ok: false,
            error: "配对参数或来源端口无效",
          },
          window.location.origin,
        );
        return;
      }
      try {
        const res = await chrome.runtime.sendMessage({
          type: "bridge_pair_request",
          port,
          token,
        });
        window.postMessage(
          {
            source: "remodeck-extension",
            type: "REMODECK_BRIDGE_PAIRED",
            ok: Boolean(res?.ok),
            connected: Boolean(res?.connected),
            version: res?.version || "",
            ...(res?.error ? { error: res.error } : {}),
          },
          window.location.origin,
        );
      } catch (err) {
        window.postMessage(
          {
            source: "remodeck-extension",
            type: "REMODECK_BRIDGE_PAIRED",
            ok: false,
            error: err?.message || "扩展通信失败",
          },
          window.location.origin,
        );
      }
    }
  });

  void announceReady();
})();
