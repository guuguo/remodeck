const DYNAMIC_SECRET_KEY_WORDS = [
  "api[_-]?key",
  "apikey",
  "access[_-]?token",
  "refresh[_-]?token",
  "session[_-]?token",
  "auth[_-]?token",
  "bearer[_-]?token",
  "client[_-]?secret",
  "secret[_-]?key",
  "private[_-]?key",
  "x-api-key",
  "set-cookie",
  "cookie",
  "relay[_-]?key",
  "host[_-]?secret",
  "browser[_-]?token",
  "bridge[_-]?token",
  "tunnel[_-]?token",
].join("|");

const PASSWORD_KEY_WORDS = "password|passwd|pwd|secret|token";
const DYNAMIC_KEY_PATTERN = `(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]{0,64}(?:${DYNAMIC_SECRET_KEY_WORDS})`;
const PASSWORD_KEY_PATTERN = `(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]{0,64}(?:${PASSWORD_KEY_WORDS})`;
const TRIVIAL_UNQUOTED_VALUE_RE = /^(?:true|false|null|undefined|none|redacted)$/i;
const CODE_EXPR_VALUE_RE = /(?:[()]|\?\.)/;

function buildDynamicRules(redactPasswords = false) {
  const rules = [
    {
      name: "openai_anthropic_key",
      pattern: /(?<![A-Za-z0-9_-])sk-(?:proj-|ant-|or-v1-)?[A-Za-z0-9_-]{20,}/g,
      replace: () => "[REDACTED_API_KEY]",
    },
    {
      name: "stripe_key",
      pattern: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}/g,
      replace: () => "[REDACTED_STRIPE_KEY]",
    },
    {
      name: "google_api_key",
      pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
      replace: () => "[REDACTED_GOOGLE_API_KEY]",
    },
    {
      name: "slack_token",
      pattern: /\bxox[abprs]-[0-9A-Za-z-]{10,}/g,
      replace: () => "[REDACTED_SLACK_TOKEN]",
    },
    {
      name: "github_token",
      pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/g,
      replace: () => "[REDACTED_GH_TOKEN]",
    },
    {
      name: "github_pat",
      pattern: /\bgithub_pat_[A-Za-z0-9_]{40,}\b/g,
      replace: () => "[REDACTED_GH_PAT]",
    },
    {
      name: "remodeck_token",
      pattern: /(?<![A-Za-z0-9_-])rd(?:mcp|wb)_[A-Za-z0-9_-]{16,}/g,
      replace: () => "[REDACTED_REMODECK_TOKEN]",
    },
    {
      name: "bearer_token",
      pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/gi,
      replace: () => "Bearer [REDACTED_BEARER_TOKEN]",
    },
    {
      name: "auth_header_scheme",
      pattern: /(["']?\bAuthorization["']?\s*:[ \t]*["']?(?:Basic|Token|Digest|ApiKey)\s+)(?!\[REDACTED)([^\s,;'"\n]{6,})/gi,
      replace: (_m, prefix) => `${prefix}[REDACTED_AUTH]`,
    },
    {
      name: "jwt",
      pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
      replace: () => "[REDACTED_JWT]",
    },
    {
      name: "aws_access_key",
      pattern: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[A-Z0-9]{16}\b/g,
      replace: () => "[REDACTED_AWS_KEY]",
    },
    {
      name: "pem_private_key",
      pattern: /-----BEGIN[ A-Z0-9_-]*PRIVATE KEY-----[\s\S]*?-----END[ A-Z0-9_-]*PRIVATE KEY-----/g,
      replace: () => "[REDACTED_PRIVATE_KEY]",
    },
    {
      name: "pem_private_key_header",
      pattern: /-----BEGIN[ A-Z0-9_-]*PRIVATE KEY-----(?:[ \t]*\r?\n(?:[A-Za-z0-9+/]{16,}={0,2}|[A-Za-z0-9+/]+={1,2}))*/g,
      replace: () => "[REDACTED_PRIVATE_KEY]",
    },
    {
      name: "cookie_header_line",
      pattern: /(^|\n)([ \t]*(?:Set-)?Cookie\s*:[ \t]*)(?!\[REDACTED)([^\r\n]+)/gi,
      replace: (_m, nl, prefix) => `${nl}${prefix}[REDACTED_COOKIE]`,
    },
    {
      name: "dynamic_kv_quoted",
      pattern: new RegExp(
        `(["']?)(${DYNAMIC_KEY_PATTERN})\\1(\\s*[:=]\\s*)(["'])(?!\\[REDACTED)([^"'\\n]{3,}?)\\4`,
        "gi",
      ),
      replace: (_m, q1, key, sep, q2) => `${q1}${key}${q1}${sep}${q2}[REDACTED]${q2}`,
    },
    {
      name: "dynamic_kv_eq",
      pattern: new RegExp(
        `(${DYNAMIC_KEY_PATTERN})(\\s*=\\s*)(?!\\[REDACTED)([^\\s,;}{'"\\]\\[]{4,})`,
        "gi",
      ),
      replace: (_m, key, sep, val) => (TRIVIAL_UNQUOTED_VALUE_RE.test(val) ? null : `${key}${sep}[REDACTED]`),
    },
    {
      name: "dynamic_kv_colon",
      pattern: new RegExp(
        `(${DYNAMIC_KEY_PATTERN})(:[ \\t]*)(?!\\[REDACTED)([^\\s,;}{'"\\]\\[]{4,})`,
        "gi",
      ),
      replace: (_m, key, sep, val) => (TRIVIAL_UNQUOTED_VALUE_RE.test(val) ? null : `${key}${sep}[REDACTED]`),
    },
  ];

  if (redactPasswords) {
    rules.push(
      {
        name: "uri_password",
        pattern: /(?<![a-zA-Z0-9+.-])([a-zA-Z][a-zA-Z0-9+.-]{0,24}:\/\/[^:\s/@]{1,128}):([^@\s/]{1,256})@/g,
        replace: (_m, prefix) => `${prefix}:[REDACTED_PASSWORD]@`,
      },
      {
        name: "password_kv_quoted",
        pattern: new RegExp(
          `(["']?)(${PASSWORD_KEY_PATTERN})\\1(\\s*[:=]\\s*)(["'])(?!\\[REDACTED)([^"'\\n]{3,}?)\\4`,
          "gi",
        ),
        replace: (_m, q1, key, sep, q2) => `${q1}${key}${q1}${sep}${q2}[REDACTED]${q2}`,
      },
      {
        name: "password_kv_eq",
        pattern: new RegExp(
          `(${PASSWORD_KEY_PATTERN})(\\s*=\\s*)(?!\\[REDACTED)([^\\s,;}{'"\\]\\[]{4,})`,
          "gi",
        ),
        replace: (_m, key, sep, val) => (
          TRIVIAL_UNQUOTED_VALUE_RE.test(val) || CODE_EXPR_VALUE_RE.test(val) ? null : `${key}${sep}[REDACTED]`
        ),
      },
      {
        name: "password_kv_colon",
        pattern: new RegExp(
          `(${PASSWORD_KEY_PATTERN})(:[ \\t]*)(?!\\[REDACTED)([^\\s,;}{'"\\]\\[]{4,})`,
          "gi",
        ),
        replace: (_m, key, sep, val) => (
          TRIVIAL_UNQUOTED_VALUE_RE.test(val) || CODE_EXPR_VALUE_RE.test(val) ? null : `${key}${sep}[REDACTED]`
        ),
      },
    );
  }

  return rules;
}

/**
 * Redact high-confidence dynamic credentials (API keys, Bearer tokens, JWTs, PEM keys, etc.).
 * By default (`redactPasswords = false`) avoids false positives on phones/emails/IDs or plain passwords.
 */
export function redactDynamicSecrets(input, { redactPasswords = false } = {}) {
  const raw = String(input ?? "");
  if (!raw) {
    return { sanitized: "", redacted: false, redactedCount: 0, matches: [] };
  }
  let sanitized = raw;
  let redactedCount = 0;
  const matches = new Set();

  for (const rule of buildDynamicRules(redactPasswords)) {
    sanitized = sanitized.replace(rule.pattern, (...args) => {
      const next = rule.replace(...args);
      if (next === null || next === undefined) return args[0];
      redactedCount += 1;
      matches.add(rule.name);
      return next;
    });
  }

  return {
    sanitized,
    redacted: redactedCount > 0,
    redactedCount,
    matches: [...matches],
  };
}

export function redactDynamicSecretsText(input, opts = {}) {
  return redactDynamicSecrets(input, opts).sanitized;
}

/**
 * Middle-truncate long logs or file excerpts while preserving the head (65%) and tail (35%).
 */
export function middleTruncate(text = "", maxChars = 16000) {
  const raw = String(text ?? "");
  const limit = Math.max(80, Number(maxChars) || 16000);
  if (raw.length <= limit) return raw;
  const omittedCountEst = raw.length - limit;
  const marker = `\n... [已省略约 ${omittedCountEst} 字符，保留头尾关键内容] ...\n`;
  if (limit <= marker.length + 20) {
    return raw.slice(0, limit);
  }
  const available = limit - marker.length;
  const headChars = Math.max(1, Math.floor(available * 0.65));
  const tailChars = Math.max(1, available - headChars);
  const exactOmitted = raw.length - headChars - tailChars;
  const finalMarker = `\n... [已省略 ${exactOmitted} 字符，保留头尾关键内容] ...\n`;
  return `${raw.slice(0, headChars)}${finalMarker}${raw.slice(raw.length - tailChars)}`;
}
