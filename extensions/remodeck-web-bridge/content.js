(function initContentBridge() {
  const api = globalThis.REMODECK_WEB_ADAPTERS;
  if (!api) return;

  let activeRun = null;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function currentAdapter() {
    return api.detectSiteFromUrl(globalThis.location?.href || "");
  }

  function extractResponseTexts(adapter) {
    const nodes = api.queryAllVisible(document, adapter.responseSelectors);
    return nodes
      .map((node) => String(node.innerText || node.textContent || "").trim())
      .filter(Boolean);
  }

  function normalizeCompareText(str) {
    return String(str).replace(/\r\n?/g, "\n").replace(/[ \t\n\u00a0\u200b]+/g, " ").trim();
  }

  function readComposerText(el) {
    const tag = String(el.tagName || "").toLowerCase();
    return tag === "textarea" || tag === "input"
      ? String(el.value || "")
      : String(el.innerText || el.textContent || "");
  }

  function composerMatchesText(el, expectedText) {
    const expected = normalizeCompareText(expectedText);
    const actual = normalizeCompareText(readComposerText(el));
    if (!expected || actual === expected) return true;
    const lines = String(expectedText).split("\n").map(normalizeCompareText).filter(Boolean);
    const firstLine = lines[0] || "";
    const lastLine = lines[lines.length - 1] || "";
    return actual.length >= Math.floor(expected.length * 0.85)
      && (!firstLine || actual.includes(firstLine.slice(0, 40)))
      && (!lastLine || actual.includes(lastLine.slice(-40)));
  }

  function setContentEditableParagraphs(el, text) {
    const frag = document.createDocumentFragment();
    for (const line of String(text).replace(/\r\n?/g, "\n").split("\n")) {
      const p = document.createElement("p");
      if (line) p.textContent = line;
      else p.appendChild(document.createElement("br"));
      frag.appendChild(p);
    }
    el.classList.remove("ql-blank");
    if (el.replaceChildren) el.replaceChildren(frag);
    else {
      el.innerHTML = "";
      el.appendChild(frag);
    }
    try {
      const sel = globalThis.getSelection?.();
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      sel?.removeAllRanges();
      sel?.addRange(range);
    } catch {}
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function fillComposer(el, text) {
    const value = String(text ?? "").replace(/\r\n?/g, "\n");
    el.focus();
    const tag = String(el.tagName || "").toLowerCase();
    if (tag === "textarea" || tag === "input") {
      const proto = tag === "textarea"
        ? globalThis.HTMLTextAreaElement?.prototype
        : globalThis.HTMLInputElement?.prototype;
      const setter = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : null;
      if (setter) setter.call(el, value);
      else el.value = value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }

    // ContentEditable / Quill / ProseMirror / rich-textarea
    try {
      const sel = globalThis.getSelection?.();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel?.removeAllRanges();
      sel?.addRange(range);
    } catch {}
    if (typeof DataTransfer === "function" && typeof ClipboardEvent === "function") {
      const dt = new DataTransfer();
      dt.setData("text/plain", value);
      el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
      if (composerMatchesText(el, value)) return true;
    }
    setContentEditableParagraphs(el, value);
    if (composerMatchesText(el, value)) return true;
    el.textContent = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return composerMatchesText(el, value);
  }

  async function waitForComposer(adapter, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const el = api.queryFirst(document, adapter.composerSelectors);
      if (el) return el;
      await sleep(200);
    }
    return null;
  }

  function sendBridgeMessage(payload) {
    try {
      chrome.runtime.sendMessage(payload).catch(() => {});
    } catch {}
  }

  async function runPrompt(msg) {
    const adapter = currentAdapter();
    if (!adapter) {
      sendBridgeMessage({ type: "turn_error", requestId: msg.requestId, code: "unsupported_site", message: "当前页面不是支持的网页 AI 站点" });
      return;
    }
    if (activeRun) {
      sendBridgeMessage({ type: "turn_error", requestId: msg.requestId, code: "tab_busy", message: "当前标签页正在执行上一条请求" });
      return;
    }

    if (adapter.detectCaptcha(document)) {
      sendBridgeMessage({ type: "turn_error", requestId: msg.requestId, code: "captcha_required", message: "检测到人机验证，请手动处理后重试" });
      return;
    }
    if (adapter.detectLoginRequired(document)) {
      sendBridgeMessage({ type: "turn_error", requestId: msg.requestId, code: "login_required", message: `${adapter.label} 需要登录` });
      return;
    }

    if (msg.newChat) {
      const existingResponses = extractResponseTexts(adapter);
      if (existingResponses.length > 0) {
        const newBtn = api.queryFirst(document, adapter.newChatSelectors);
        if (newBtn) {
          newBtn.click();
          await sleep(600);
        }
      }
    }

    const composer = await waitForComposer(adapter, 8000);
    if (!composer) {
      sendBridgeMessage({ type: "turn_error", requestId: msg.requestId, code: "composer_not_found", message: `未找到 ${adapter.label} 输入框，请确认页面加载完成且已登录` });
      return;
    }

    const baselineResponses = extractResponseTexts(adapter);
    const baselineCount = baselineResponses.length;
    const baselineLastText = baselineCount > 0 ? baselineResponses[baselineCount - 1] : "";

    const promptText = String(msg.prompt || "");
    fillComposer(composer, promptText);
    await sleep(220);
    const composerTag = String(composer.tagName || "").toLowerCase();
    if (!composerMatchesText(composer, promptText) && composerTag !== "textarea" && composerTag !== "input") {
      setContentEditableParagraphs(composer, promptText);
      await sleep(180);
    }
    if (!composerMatchesText(composer, promptText)) {
      sendBridgeMessage({ type: "turn_error", requestId: msg.requestId, code: "composer_fill_incomplete", message: `${adapter.label} 输入框未能完整填入多行指令，已中止发送以避免截断` });
      return;
    }

    const sendDeadline = Date.now() + 900;
    let sent = false;
    while (Date.now() < sendDeadline) {
      const sendBtn = api.queryFirst(document, adapter.sendSelectors);
      if (sendBtn && !sendBtn.disabled && sendBtn.getAttribute("aria-disabled") !== "true") {
        sendBtn.click();
        sent = true;
        break;
      }
      await sleep(100);
    }
    if (!sent) {
      composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
    }

    const runState = {
      requestId: msg.requestId,
      aborted: false,
      observer: null,
      pollTimer: null,
      timeoutTimer: null,
      lastSentText: "",
      lastChangeAt: Date.now(),
      sawGeneration: false,
    };
    activeRun = runState;

    const cleanup = () => {
      if (runState.observer) {
        try { runState.observer.disconnect(); } catch {}
        runState.observer = null;
      }
      if (runState.pollTimer) {
        clearInterval(runState.pollTimer);
        runState.pollTimer = null;
      }
      if (runState.timeoutTimer) {
        clearTimeout(runState.timeoutTimer);
        runState.timeoutTimer = null;
      }
      if (activeRun === runState) activeRun = null;
    };

    const checkProgress = () => {
      if (runState.aborted) {
        cleanup();
        return;
      }
      if (adapter.detectCaptcha(document)) {
        cleanup();
        sendBridgeMessage({ type: "turn_error", requestId: msg.requestId, code: "captcha_required", message: "生成过程中触发人机验证，已暂停" });
        return;
      }
      if (adapter.detectLoginRequired(document)) {
        cleanup();
        sendBridgeMessage({ type: "turn_error", requestId: msg.requestId, code: "login_required", message: `${adapter.label} 登录态失效` });
        return;
      }

      const stopBtn = api.queryFirst(document, adapter.stopSelectors);
      if (stopBtn) runState.sawGeneration = true;

      const responses = extractResponseTexts(adapter);
      let latest = "";
      if (responses.length > baselineCount) {
        latest = responses[responses.length - 1] || "";
      } else if (responses.length === baselineCount && responses.length > 0 && responses[responses.length - 1] !== baselineLastText) {
        latest = responses[responses.length - 1] || "";
      }

      if (latest && latest !== runState.lastSentText) {
        const delta = latest.startsWith(runState.lastSentText)
          ? latest.slice(runState.lastSentText.length)
          : latest;
        runState.lastSentText = latest;
        runState.lastChangeAt = Date.now();
        runState.sawGeneration = true;
        sendBridgeMessage({
          type: "turn_delta",
          requestId: msg.requestId,
          delta,
          fullText: latest,
        });
      }

      const quietMs = Date.now() - runState.lastChangeAt;
      if (!stopBtn && runState.sawGeneration && runState.lastSentText && quietMs >= 1100) {
        const finalText = runState.lastSentText;
        cleanup();
        sendBridgeMessage({
          type: "turn_done",
          requestId: msg.requestId,
          text: finalText,
          conversationId: globalThis.location?.pathname || "",
        });
        return;
      }

      if (!stopBtn && !runState.sawGeneration && quietMs >= 5000 && adapter.detectRateLimit(document)) {
        cleanup();
        sendBridgeMessage({ type: "turn_error", requestId: msg.requestId, code: "rate_limited", message: `${adapter.label} 触发频率限制或额度不足` });
      }
    };

    runState.observer = new MutationObserver(() => checkProgress());
    runState.observer.observe(document.body || document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    runState.pollTimer = setInterval(() => checkProgress(), 350);
    runState.timeoutTimer = setTimeout(() => {
      if (runState.aborted) return;
      const partial = runState.lastSentText;
      cleanup();
      if (partial) {
        sendBridgeMessage({ type: "turn_done", requestId: msg.requestId, text: partial, partial: true });
      } else {
        sendBridgeMessage({ type: "turn_error", requestId: msg.requestId, code: "timeout", message: `${adapter.label} 响应超时` });
      }
    }, Math.max(15000, Number(msg.timeoutMs) || 180000));
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== "object") return false;
    if (message.type === "get_site_state") {
      const adapter = currentAdapter();
      if (!adapter) {
        sendResponse({ ok: false });
        return false;
      }
      sendResponse({
        ok: true,
        siteId: adapter.id,
        loggedIn: !adapter.detectLoginRequired(document),
        captcha: adapter.detectCaptcha(document),
        title: document.title || adapter.label,
      });
      return false;
    }
    if (message.type === "send_prompt") {
      void runPrompt(message);
      sendResponse({ accepted: true });
      return false;
    }
    if (message.type === "interrupt") {
      if (activeRun && (!message.requestId || activeRun.requestId === message.requestId)) {
        const adapter = currentAdapter();
        const stopBtn = adapter ? api.queryFirst(document, adapter.stopSelectors) : null;
        if (stopBtn) {
          try { stopBtn.click(); } catch {}
        }
        activeRun.aborted = true;
      }
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });
})();
