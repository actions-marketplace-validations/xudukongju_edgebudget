// Shared formatting, byte parsing, HTML escaping, and Mermaid sanitization utilities.

export const KIB = 1024;
export const MIB = 1024 * 1024;

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n)) return "0 B";
  const abs = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (abs >= MIB) return `${sign}${(abs / MIB).toFixed(2)} MiB`;
  if (abs >= KIB) return `${sign}${(abs / KIB).toFixed(1)} KiB`;
  return `${sign}${Math.round(abs)} B`;
}

export function formatSignedBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n === 0) return "0 B";
  return n > 0 ? `+${formatBytes(n)}` : formatBytes(n);
}

export function formatPct(value, digits = 1) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "0.0%";
  return `${n.toFixed(digits)}%`;
}

export function formatSignedPct(value, digits = 1) {
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0) return `0.${"0".repeat(digits)}%`;
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toFixed(digits)}%`;
}

export function formatMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return "0.0 ms";
  return `${n.toFixed(1)} ms`;
}

export function formatSignedMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || Math.abs(n) < 0.05) return "0.0 ms";
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toFixed(1)} ms`;
}

/**
 * Parse a human-friendly size string into integer bytes.
 * Examples: "50kb", "50kib", "3mb", "3mib", "1048576", "256b".
 */
export function parseSizeToBytes(input) {
  if (input === null || input === undefined || input === "") return null;
  if (typeof input === "number") {
    return Number.isFinite(input) && input >= 0 ? Math.round(input) : null;
  }
  const str = String(input).trim().toLowerCase();
  if (!str) return null;
  const match = str.match(/^(\d+(?:\.\d+)?)\s*(b|bytes|k|kb|kib|m|mb|mib)?$/);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value < 0) return null;
  const unit = match[2] || "b";
  if (unit === "b" || unit === "bytes") return Math.round(value);
  if (unit === "k" || unit === "kb" || unit === "kib") return Math.round(value * KIB);
  if (unit === "m" || unit === "mb" || unit === "mib") return Math.round(value * MIB);
  return null;
}

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Safely serialize JSON for embedding inside a <script type="application/json"> tag.
 * Escapes `<`, `>`, `&`, and line/paragraph separators to prevent script-breakout XSS.
 */
export function safeJsonForScript(data) {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * Strictly sanitize a label for Mermaid charts (pie/bar).
 * Removes quotes, brackets, braces, colons, angle brackets, backticks, and control chars.
 */
export function sanitizeMermaidLabel(label, maxLen = 36) {
  const cleaned = String(label ?? "unknown")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/["'`<>[\]{}():;#\\|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const safe = cleaned || "other";
  return safe.length > maxLen ? `${safe.slice(0, maxLen - 1)}…` : safe;
}

export function round(value, digits = 2) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}
