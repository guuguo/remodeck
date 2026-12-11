(function initAdapters(globalScope) {
  function isVisible(el) {
    if (!el || typeof el.getBoundingClientRect !== "function") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function queryFirst(doc, selectors) {
    for (const sel of selectors || []) {
      const nodes = doc.querySelectorAll(sel);
      for (const node of nodes) {
        if (isVisible(node)) return node;
      }
    }
    return null;
  }

  function queryAllVisible(doc, selectors) {
    const out = [];
    for (const sel of selectors || []) {
      const nodes = doc.querySelectorAll(sel);
      for (const node of nodes) {
        if (isVisible(node)) out.push(node);
      }
    }
    return out;
  }

  function hasCaptchaNode(doc) {
    const captchaSelectors = [
      'iframe[src*="challenges.cloudflare.com"]',
      'iframe[src*="recaptcha"]',
      'iframe[src*="hcaptcha.com"]',
      "#cf-challenge-running",
      ".cf-turnstile",
      '[data-testid="challenge-form"]',
    ];
    if (queryFirst(doc, captchaSelectors)) return true;
    const bodyText = String(doc.body?.innerText || "").slice(0, 1500);
    return /verify you are human|checking your browser before accessing|just a moment\.\.\./i.test(bodyText);
  }

  const ADAPTERS = {
    gemini: {
      id: "gemini",
      label: "Gemini",
      defaultUrl: "https://gemini.google.com/app",
      matchUrl(url) {
        return /^https:\/\/gemini\.google\.com\//i.test(String(url || ""));
      },
      composerSelectors: [
        'rich-textarea div[contenteditable="true"]',
        'div[contenteditable="true"][role="textbox"]',
        'textarea[aria-label*="Gemini" i]',
        "rich-textarea textarea",
      ],
      sendSelectors: [
        'button[aria-label*="Send" i]',
        'button[aria-label*="发送"]',
        'button.send-button',
        'mat-icon-button[aria-label*="Send" i]',
      ],
      stopSelectors: [
        'button[aria-label*="Stop" i]',
        'button[aria-label*="停止"]',
        '.stop-icon',
      ],
      newChatSelectors: [
        'a[href="/app"]',
        'button[aria-label*="New chat" i]',
        'button[aria-label*="新对话"]',
      ],
      responseSelectors: [
        "model-response message-content",
        "model-response .markdown",
        '[data-message-author-role="model"]',
        "response-container .markdown",
      ],
      detectLoginRequired(doc) {
        if (/accounts\.google\.com/i.test(String(doc.location?.href || ""))) return true;
        return Boolean(queryFirst(doc, ['a[href*="accounts.google.com/ServiceLogin"]', 'button[data-action="sign in" i]']));
      },
      detectRateLimit(doc) {
        const text = String(doc.body?.innerText || "").slice(-1500);
        return /you['’]ve reached your limit|too many requests|quota exceeded|稍后再试/i.test(text);
      },
      detectCaptcha(doc) {
        return hasCaptchaNode(doc);
      },
    },

    aistudio: {
      id: "aistudio",
      label: "Google AI Studio",
      defaultUrl: "https://aistudio.google.com/prompts/new_chat",
      matchUrl(url) {
        return /^https:\/\/aistudio\.google\.com\//i.test(String(url || ""));
      },
      composerSelectors: [
        'textarea[aria-label*="prompt" i]',
        'textarea[placeholder*="Type something" i]',
        'ms-prompt-input textarea',
        'div[contenteditable="true"][role="textbox"]',
        "textarea",
      ],
      sendSelectors: [
        'button[aria-label*="Run" i]:not([disabled])',
        'button.run-button:not([disabled])',
        'run-button button:not([disabled])',
      ],
      stopSelectors: [
        'button[aria-label*="Stop" i]',
        'button.stop-button',
        'run-button button[aria-label*="Cancel" i]',
      ],
      newChatSelectors: [
        'a[href*="/prompts/new_chat"]',
        'button[aria-label*="New prompt" i]',
      ],
      responseSelectors: [
        'ms-chat-turn[data-turn-role="Model"] .turn-content',
        'ms-chat-turn .model-prompt-container',
        '[data-turn-role="model"]',
        ".chat-turn-container.model",
      ],
      detectLoginRequired(doc) {
        return /accounts\.google\.com/i.test(String(doc.location?.href || ""));
      },
      detectRateLimit(doc) {
        const text = String(doc.body?.innerText || "").slice(-1500);
        return /resource exhausted|rate limit exceeded|quota exceeded|429/i.test(text);
      },
      detectCaptcha(doc) {
        return hasCaptchaNode(doc);
      },
    },

    chatgpt: {
      id: "chatgpt",
      label: "ChatGPT",
      defaultUrl: "https://chatgpt.com/",
      matchUrl(url) {
        return /^https:\/\/chatgpt\.com\//i.test(String(url || ""));
      },
      composerSelectors: [
        "#prompt-textarea",
        'div#prompt-textarea[contenteditable="true"]',
        'textarea[data-id="root"]',
        'div[contenteditable="true"][role="textbox"]',
      ],
      sendSelectors: [
        'button[data-testid="send-button"]',
        'button[aria-label*="Send prompt" i]',
        'button[aria-label*="发送"]',
      ],
      stopSelectors: [
        'button[data-testid="stop-button"]',
        'button[aria-label*="Stop streaming" i]',
        'button[aria-label*="停止"]',
      ],
      newChatSelectors: [
        'a[data-testid="create-new-chat-button"]',
        'button[aria-label*="New chat" i]',
        'a[href="/"]',
      ],
      responseSelectors: [
        '[data-message-author-role="assistant"] .markdown',
        '[data-message-author-role="assistant"]',
      ],
      detectLoginRequired(doc) {
        return Boolean(queryFirst(doc, ['button[data-testid="login-button"]', 'a[href*="/auth/login"]']));
      },
      detectRateLimit(doc) {
        const text = String(doc.body?.innerText || "").slice(-1500);
        return /you['’]ve reached the current usage cap|too many requests|limit reached/i.test(text);
      },
      detectCaptcha(doc) {
        return hasCaptchaNode(doc);
      },
    },
  };

  globalScope.REMODECK_WEB_ADAPTERS = {
    ADAPTERS,
    queryFirst,
    queryAllVisible,
    detectSiteFromUrl(url) {
      for (const adapter of Object.values(ADAPTERS)) {
        if (adapter.matchUrl(url)) return adapter;
      }
      return null;
    },
  };
})(globalThis);
