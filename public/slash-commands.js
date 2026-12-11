function escapeSlashHtml(value = "") {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Only trigger slash popup at the start of text or immediately after a newline before `/...`,
 * so typing paths like `src/app.js` never pops up the command menu.
 */
export function parseSlashTrigger(text = "", cursorPos = null) {
  const source = String(text ?? "");
  const pos = cursorPos === null || cursorPos === undefined
    ? source.length
    : Math.max(0, Math.min(source.length, Number(cursorPos) || 0));
  const before = source.slice(0, pos);
  const match = before.match(/(?:^|\n)([/$])([^\s/$]*)$/);
  if (!match) return null;
  const triggerPrefix = match[1];
  const query = match[2] || "";
  const tokenStart = before.length - (triggerPrefix.length + query.length);
  return {
    triggerPrefix,
    query,
    start: tokenStart,
    end: pos,
  };
}

export function prepareSlashCommandInput(text = "", selectionStart = null, selectionEnd = selectionStart) {
  const source = String(text ?? "");
  const start = selectionStart == null ? source.length : Math.max(0, Math.min(source.length, Number(selectionStart) || 0));
  const end = selectionEnd == null ? start : Math.max(start, Math.min(source.length, Number(selectionEnd) || 0));
  if (parseSlashTrigger(source, start)) return { text: source, cursorPos: start };
  const head = source.slice(0, start);
  const tail = source.slice(end);
  const chunk = `${!head || head.endsWith("\n") ? "" : "\n"}/`;
  // Keep the old suffix out of the new query, with the caret directly after `/`.
  return {
    text: `${head}${chunk}${tail && !/^\s/.test(tail) ? " " : ""}${tail}`,
    cursorPos: head.length + chunk.length,
  };
}

function isWordBoundary(value, index) {
  return index === 0 || /[-_.\s]/.test(value[index - 1])
    || (/[a-z]/.test(value[index - 1]) && /[A-Z]/.test(value[index]));
}

function isSubsequence(lower, query) {
  let qi = 0;
  for (let i = 0; i < lower.length && qi < query.length; i += 1) {
    if (lower[i] === query[qi]) qi += 1;
  }
  return qi === query.length;
}

function scoreSubsequenceAlignment(raw, query, { maxLength = 256 } = {}) {
  const source = String(raw || "");
  if (!query || !isSubsequence(source.toLowerCase(), query)) return 0;
  const bounded = source.slice(0, maxLength);
  const lower = bounded.toLowerCase();
  if (query.length > 32 || !isSubsequence(lower, query)) return 0.05;

  // Dynamic programming keeps the best alignment ending at each character.
  // A running gap maximum makes this O(query.length * bounded.length).
  let previous = Array(lower.length).fill(-Infinity);
  for (let q = 0; q < query.length; q += 1) {
    const current = Array(lower.length).fill(-Infinity);
    let gapBest = -Infinity;
    for (let pos = 0; pos < lower.length; pos += 1) {
      if (pos >= 2) gapBest = Math.max(gapBest, previous[pos - 2] + 2 * (pos - 2));
      if (lower[pos] !== query[q]) continue;
      const alignment = q === 0 ? -2 * pos
        : Math.max((previous[pos - 1] ?? -Infinity) + 18, gapBest - 2 * (pos - 1));
      current[pos] = alignment + 8 + (isWordBoundary(bounded, pos) ? 24 : 0);
    }
    previous = current;
  }
  const best = previous.reduce((max, score) => Math.max(max, score), -Infinity);
  if (best === -Infinity) return 0.05;
  // A bounded, monotonic quality ratio preserves strict tiers even for long gaps.
  return 0.5 + Math.atan(best / query.length) / Math.PI;
}

function scoreIdentifier(value, query) {
  const raw = String(value || "").replace(/^[/$\s]+/, "");
  const lower = raw.toLowerCase();
  if (lower === query) return 6000;
  if (lower.startsWith(query)) return 5000;
  let substringScore = 0;
  for (let pos = lower.indexOf(query); pos !== -1; pos = lower.indexOf(query, pos + 1)) {
    substringScore = Math.max(substringScore, 4000 + (isWordBoundary(raw, pos) ? 500 : 0) + 400 / (pos + 1));
  }
  if (substringScore) return substringScore;

  const ratio = scoreSubsequenceAlignment(raw, query);
  return ratio ? 3000 + 1000 * ratio : 0;
}

function scoreTextField(value, query, { substringBase, subsequenceBase, span = 450 }) {
  const raw = String(value || "");
  if (!raw) return 0;
  const lower = raw.toLowerCase();
  let substringScore = 0;
  for (let pos = lower.indexOf(query); pos !== -1; pos = lower.indexOf(query, pos + 1)) {
    substringScore = Math.max(
      substringScore,
      substringBase + (isWordBoundary(raw, pos) ? span * 0.4 : 0) + (span * 0.4) / (pos + 1),
    );
  }
  if (substringScore) return substringScore;

  const ratio = scoreSubsequenceAlignment(raw, query);
  return ratio ? subsequenceBase + span * ratio : 0;
}

function scoreSlashCommand(item, query) {
  const aliases = Array.isArray(item.aliases) ? item.aliases : [item.aliases || item.alias];
  let score = 0;
  for (const value of [item.command, item.name, ...aliases]) {
    if (value) score = Math.max(score, scoreIdentifier(value, query));
  }
  for (const value of [item.label, item.title]) {
    if (value) score = Math.max(score, scoreTextField(value, query, { substringBase: 2500, subsequenceBase: 2000 }));
  }
  if (item.description) {
    score = Math.max(score, scoreTextField(item.description, query, { substringBase: 1500, subsequenceBase: 1000 }));
  }
  if (!score) {
    const combined = [item.command, item.name, item.label, item.title, item.description].filter(Boolean).join(" ");
    const ratio = scoreSubsequenceAlignment(combined, query);
    if (ratio) score = 500 + 450 * ratio;
  }
  return score;
}

export function filterSlashCommands(items = [], query = "", { maxItems = 12 } = {}) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  const cleanQuery = String(query || "").trim().replace(/^[/$\s]+/, "").toLowerCase();
  if (!cleanQuery) {
    return list.filter((item) => item.pinned !== false).slice(0, maxItems);
  }
  const scored = [];
  for (const item of list) {
    const score = scoreSlashCommand(item, cleanQuery);
    if (score > 0) scored.push({ item, score });
  }
  scored.sort((a, b) => (b.score - a.score)
    || ((b.item.priority || 0) - (a.item.priority || 0))
    || String(a.item.command || a.item.name || "").localeCompare(String(b.item.command || b.item.name || "")));
  return scored.slice(0, maxItems).map((x) => x.item);
}

export function applySlashCommandSelection(text = "", commandItem = null, trigger = null) {
  const source = String(text ?? "");
  const insertText = String(commandItem?.insertText || commandItem?.command || "");
  if (!insertText) return { text: source, cursorPos: source.length };
  if (trigger && Number.isInteger(trigger.start) && Number.isInteger(trigger.end)) {
    const head = source.slice(0, trigger.start);
    const tail = source.slice(trigger.end);
    const nextText = `${head}${insertText}${tail}`;
    return {
      text: nextText,
      cursorPos: head.length + insertText.length,
    };
  }
  const trimmedHead = source.trim() ? `${source.replace(/\s+$/, "")}\n` : "";
  const nextText = `${trimmedHead}${insertText}`;
  return {
    text: nextText,
    cursorPos: nextText.length,
  };
}

export function renderSlashMenuHtml(items = [], activeIndex = 0) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  if (!list.length) return "";
  const safeIndex = Math.max(0, Math.min(list.length - 1, Number(activeIndex) || 0));
  return `
    <div class="slash-menu-head">
      <span>常用指令</span>
      <span class="slash-menu-hint">↑↓ 选择 · Enter/Tab 填入</span>
    </div>
    <div class="slash-menu-list">
      ${list.map((item, idx) => {
        const activeClass = idx === safeIndex ? " is-active" : "";
        const badgeClass = `is-${escapeSlashHtml(item.category || "native")}`;
        return `
          <button
            type="button"
            class="slash-command-item${activeClass}"
            role="option"
            aria-selected="${idx === safeIndex ? "true" : "false"}"
            data-slash-index="${idx}"
            data-slash-id="${escapeSlashHtml(item.id || item.command)}"
          >
            <span class="slash-command-main">
              <span class="slash-command-name">${escapeSlashHtml(item.label || item.command)}</span>
              <span class="slash-command-desc">${escapeSlashHtml(item.description || "")}</span>
            </span>
            <span class="slash-badge ${badgeClass}">${escapeSlashHtml(item.categoryLabel || "指令")}</span>
          </button>
        `;
      }).join("")}
    </div>
  `;
}
