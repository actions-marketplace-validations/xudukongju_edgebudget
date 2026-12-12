// Zero-dependency Wrangler (jsonc / json / toml) and .edgebudget.json configuration parser
// plus official Cloudflare Workers plan budget definitions.

import fs from "node:fs";
import path from "node:path";
import { MIB } from "./format.mjs";

export const PLANS = Object.freeze({
  free: Object.freeze({
    name: "free",
    label: "Cloudflare Workers Free",
    maxGzipBytes: 3 * MIB, // 3,145,728 bytes (3 MiB gzipped)
    maxStartupMs: 400,
    warnStartupMs: 250,
    subrequestLimit: 50,
    warnPct: 80
  }),
  paid: Object.freeze({
    name: "paid",
    label: "Cloudflare Workers Paid",
    maxGzipBytes: 10 * MIB, // 10,485,760 bytes (10 MiB gzipped)
    maxStartupMs: 400,
    warnStartupMs: 250,
    subrequestLimit: 1000,
    warnPct: 80
  })
});

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function toNullProto(value) {
  if (Array.isArray(value)) {
    return value.map((item) => toNullProto(item));
  }
  if (value && typeof value === "object") {
    const out = Object.create(null);
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      out[k] = toNullProto(v);
    }
    return out;
  }
  return value;
}

/**
 * Strip `//` and `/* ... *\/` comments and trailing commas from JSONC text
 * without touching string contents. Returns a null-prototype object tree.
 */
export function parseJsonc(text) {
  if (typeof text !== "string") {
    throw new Error("JSONC input must be a string");
  }
  // Remove UTF-8 BOM if present
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const len = src.length;
  let noComments = "";
  let i = 0;
  let inString = false;

  while (i < len) {
    const ch = src[i];
    const next = i + 1 < len ? src[i + 1] : "";

    if (inString) {
      noComments += ch;
      if (ch === "\\" && i + 1 < len) {
        noComments += src[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      noComments += ch;
      i += 1;
      continue;
    }

    // Line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && src[i] !== "\n" && src[i] !== "\r") i += 1;
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(src[i] === "*" && i + 1 < len && src[i + 1] === "/")) {
        if (src[i] === "\n") noComments += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }

    noComments += ch;
    i += 1;
  }

  // Strip trailing commas before `}` or `]` outside strings
  let clean = "";
  inString = false;
  for (let j = 0; j < noComments.length; j += 1) {
    const ch = noComments[j];
    if (inString) {
      clean += ch;
      if (ch === "\\" && j + 1 < noComments.length) {
        clean += noComments[j + 1];
        j += 1;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      clean += ch;
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < noComments.length && /\s/.test(noComments[k])) k += 1;
      if (k < noComments.length && (noComments[k] === "}" || noComments[k] === "]")) {
        continue;
      }
    }
    clean += ch;
  }

  const parsed = JSON.parse(clean);
  return toNullProto(parsed);
}

// --- Safe minimal TOML parser (sections, [[array]], dotted keys, arrays, inline tables) ---

function stripTomlComment(line) {
  let inDouble = false;
  let inSingle = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (ch === "\\" && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitRespectingDelimiters(str, delimiter) {
  const parts = [];
  let cur = "";
  let inDouble = false;
  let inSingle = false;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (inDouble) {
      cur += ch;
      if (ch === "\\" && i + 1 < str.length) {
        cur += str[i + 1];
        i += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      cur += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      cur += ch;
    } else if (ch === "'") {
      inSingle = true;
      cur += ch;
    } else if (ch === "[") {
      bracketDepth += 1;
      cur += ch;
    } else if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      cur += ch;
    } else if (ch === "{") {
      braceDepth += 1;
      cur += ch;
    } else if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      cur += ch;
    } else if (ch === delimiter && bracketDepth === 0 && braceDepth === 0) {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts;
}

function unquoteTomlKey(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return JSON.parse(trimmed);
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseKeyPath(rawPath) {
  const segments = splitRespectingDelimiters(rawPath.trim(), ".")
    .map((seg) => unquoteTomlKey(seg))
    .filter((seg) => seg.length > 0);
  if (segments.some((seg) => FORBIDDEN_KEYS.has(seg))) {
    return [];
  }
  return segments;
}

function parseTomlValue(rawValue) {
  const val = rawValue.trim();
  if (!val) return "";

  // Double-quoted basic string
  if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
    try {
      return JSON.parse(val);
    } catch {
      return val.slice(1, -1);
    }
  }

  // Single-quoted literal string
  if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
    return val.slice(1, -1);
  }

  // Booleans
  if (val === "true") return true;
  if (val === "false") return false;

  // Array
  if (val.startsWith("[") && val.endsWith("]")) {
    const inner = val.slice(1, -1).trim();
    if (!inner) return [];
    const items = splitRespectingDelimiters(inner, ",");
    const out = [];
    for (const item of items) {
      const cleaned = stripTomlComment(item).trim();
      if (!cleaned) continue;
      out.push(parseTomlValue(cleaned));
    }
    return out;
  }

  // Inline table
  if (val.startsWith("{") && val.endsWith("}")) {
    const inner = val.slice(1, -1).trim();
    const obj = Object.create(null);
    if (!inner) return obj;
    const pairs = splitRespectingDelimiters(inner, ",");
    for (const pair of pairs) {
      const eqIdx = findTopLevelEquals(pair);
      if (eqIdx === -1) continue;
      const keyPath = parseKeyPath(pair.slice(0, eqIdx));
      const v = parseTomlValue(pair.slice(eqIdx + 1));
      if (keyPath.length > 0) setNestedValue(obj, keyPath, v);
    }
    return obj;
  }

  // Numbers (integers/floats with optional underscores)
  if (/^[+-]?\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?$/.test(val)) {
    const num = Number(val.replace(/_/g, ""));
    if (Number.isFinite(num)) return num;
  }

  return val;
}

function findTopLevelEquals(line) {
  let inDouble = false;
  let inSingle = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (ch === "\\" && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "=") return i;
  }
  return -1;
}

function countBracketBalance(str) {
  let inDouble = false;
  let inSingle = false;
  let depth = 0;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (inDouble) {
      if (ch === "\\" && i + 1 < str.length) {
        i += 1;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "[" || ch === "{") depth += 1;
    else if (ch === "]" || ch === "}") depth -= 1;
  }
  return depth;
}

function ensureTable(root, segments, lineNo = 0) {
  let cur = root;
  for (const seg of segments) {
    if (FORBIDDEN_KEYS.has(seg)) return null;
    if (cur === null || typeof cur !== "object") {
      throw new Error(
        `TOML parse error at line ${lineNo}: cannot traverse key "${seg}" through non-table value`
      );
    }
    if (Array.isArray(cur[seg])) {
      const last = cur[seg][cur[seg].length - 1];
      if (!last || typeof last !== "object" || Array.isArray(last)) {
        throw new Error(
          `TOML parse error at line ${lineNo}: cannot open subtable under non-table array "${seg}"`
        );
      }
      cur = last;
    } else if (cur[seg] === undefined) {
      cur[seg] = Object.create(null);
      cur = cur[seg];
    } else if (cur[seg] === null || typeof cur[seg] !== "object") {
      throw new Error(
        `TOML parse error at line ${lineNo}: key "${seg}" is already defined as a scalar value`
      );
    } else {
      cur = cur[seg];
    }
  }
  return cur;
}

function setNestedValue(target, segments, value, lineNo = 0) {
  let cur = target;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    if (FORBIDDEN_KEYS.has(seg)) return;
    if (cur === null || typeof cur !== "object") {
      throw new Error(
        `TOML parse error at line ${lineNo}: cannot assign nested key "${seg}" on non-table value`
      );
    }
    if (cur[seg] === undefined) {
      cur[seg] = Object.create(null);
    } else if (cur[seg] === null || typeof cur[seg] !== "object" || Array.isArray(cur[seg])) {
      throw new Error(
        `TOML parse error at line ${lineNo}: cannot assign nested key under non-table "${seg}"`
      );
    }
    cur = cur[seg];
  }
  const last = segments[segments.length - 1];
  if (!FORBIDDEN_KEYS.has(last)) {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur)) {
      throw new Error(
        `TOML parse error at line ${lineNo}: cannot assign key "${last}" on non-table value`
      );
    }
    cur[last] = value;
  }
}

export function parseToml(text) {
  if (typeof text !== "string") {
    throw new Error("TOML input must be a string");
  }
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = src.split(/\r?\n/);
  const root = Object.create(null);
  let currentTable = root;

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const stripped = stripTomlComment(lines[i]).trim();
    if (!stripped) continue;

    // Array of tables: [[kv_namespaces]]
    if (stripped.startsWith("[[") && stripped.endsWith("]]")) {
      const keyPath = parseKeyPath(stripped.slice(2, -2));
      if (keyPath.length === 0) continue;
      const parent = ensureTable(root, keyPath.slice(0, -1), lineNo);
      if (!parent) continue;
      const lastKey = keyPath[keyPath.length - 1];
      if (parent[lastKey] === undefined) {
        parent[lastKey] = [];
      } else if (!Array.isArray(parent[lastKey])) {
        throw new Error(
          `TOML parse error at line ${lineNo}: cannot redefine non-array "${lastKey}" as array of tables`
        );
      }
      const entry = Object.create(null);
      parent[lastKey].push(entry);
      currentTable = entry;
      continue;
    }

    // Standard table: [triggers] or [env.production]
    if (stripped.startsWith("[") && stripped.endsWith("]")) {
      const keyPath = parseKeyPath(stripped.slice(1, -1));
      if (keyPath.length === 0) continue;
      const tbl = ensureTable(root, keyPath, lineNo);
      if (tbl) currentTable = tbl;
      continue;
    }

    // Key = value (supports multiline arrays/inline tables)
    const eqIdx = findTopLevelEquals(stripped);
    if (eqIdx === -1) continue;

    const keyPath = parseKeyPath(stripped.slice(0, eqIdx));
    if (keyPath.length === 0) continue;

    let rawVal = stripped.slice(eqIdx + 1).trim();
    let balance = countBracketBalance(rawVal);
    while (balance > 0 && i + 1 < lines.length) {
      i += 1;
      const nextChunk = stripTomlComment(lines[i]).trim();
      if (nextChunk) {
        rawVal += ` ${nextChunk}`;
        balance = countBracketBalance(rawVal);
      }
    }

    setNestedValue(currentTable, keyPath, parseTomlValue(rawVal), lineNo);
  }

  return root;
}

const WRANGLER_CANDIDATES = ["wrangler.jsonc", "wrangler.json", "wrangler.toml"];

function countBindings(raw) {
  const keys = [
    "kv_namespaces",
    "d1_databases",
    "r2_buckets",
    "durable_objects",
    "queues",
    "services",
    "vectorize",
    "hyperdrive",
    "ai",
    "browser"
  ];
  let count = 0;
  for (const key of keys) {
    const val = raw[key];
    if (Array.isArray(val)) count += val.length;
    else if (val && typeof val === "object") {
      if (Array.isArray(val.bindings)) count += val.bindings.length;
      else if (Array.isArray(val.producers)) count += val.producers.length;
      else count += 1;
    }
  }
  return count;
}

export function normalizeWranglerConfig(raw, configPath, configFormat) {
  const flags = Array.isArray(raw.compatibility_flags)
    ? raw.compatibility_flags.map((f) => String(f))
    : [];
  const hasNodejsCompat = flags.some(
    (f) => f === "nodejs_compat" || f === "nodejs_compat_v2"
  );
  const hasAllowEvalDuringStartup = flags.includes("allow_eval_during_startup");
  const cpuMs =
    raw.limits && typeof raw.limits === "object" && Number.isFinite(Number(raw.limits.cpu_ms))
      ? Number(raw.limits.cpu_ms)
      : null;

  return {
    found: true,
    configPath,
    configFormat,
    name: typeof raw.name === "string" ? raw.name : null,
    main: typeof raw.main === "string" ? raw.main : null,
    compatibilityDate: typeof raw.compatibility_date === "string" ? raw.compatibility_date : null,
    compatibilityFlags: flags,
    hasNodejsCompat,
    hasAllowEvalDuringStartup,
    pagesBuildOutputDir:
      typeof raw.pages_build_output_dir === "string" ? raw.pages_build_output_dir : null,
    assetsDirectory:
      raw.assets && typeof raw.assets === "object" && typeof raw.assets.directory === "string"
        ? raw.assets.directory
        : null,
    limits: {
      cpuMs
    },
    bindingsCount: countBindings(raw),
    raw
  };
}

/**
 * Load a Wrangler config file (`wrangler.jsonc`, `wrangler.json`, or `wrangler.toml`)
 * from either an explicit file path or by auto-discovering inside `cwdOrPath`.
 */
export function loadWranglerConfig(cwdOrPath = process.cwd()) {
  const resolved = path.resolve(cwdOrPath);
  let targetFile = null;

  if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
    targetFile = resolved;
  } else if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
    for (const candidate of WRANGLER_CANDIDATES) {
      const candidatePath = path.join(resolved, candidate);
      if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
        targetFile = candidatePath;
        break;
      }
    }
  }

  if (!targetFile) {
    return {
      found: false,
      configPath: null,
      configFormat: null,
      name: null,
      main: null,
      compatibilityDate: null,
      compatibilityFlags: [],
      hasNodejsCompat: false,
      hasAllowEvalDuringStartup: false,
      pagesBuildOutputDir: null,
      assetsDirectory: null,
      limits: { cpuMs: null },
      bindingsCount: 0,
      raw: Object.create(null)
    };
  }

  const ext = path.extname(targetFile).toLowerCase();
  const content = fs.readFileSync(targetFile, "utf8");
  let parsed;
  let format;
  if (ext === ".toml") {
    parsed = parseToml(content);
    format = "toml";
  } else {
    parsed = parseJsonc(content);
    format = ext === ".jsonc" ? "jsonc" : "json";
  }

  return normalizeWranglerConfig(parsed, targetFile, format);
}

const EDGEBUDGET_KEYS = new Set([
  "plan",
  "maxGzipBytes",
  "warnPct",
  "maxStartupMs",
  "warnStartupMs",
  "maxTraps",
  "ignorePackages",
  "metafile",
  "cpuprofile",
  "outdir",
  "dir"
]);

const WRANGLER_KEYS = new Set([
  "main",
  "compatibility_date",
  "compatibility_flags",
  "pages_build_output_dir",
  "kv_namespaces",
  "d1_databases",
  "r2_buckets",
  "durable_objects",
  "workers_dev",
  "assets",
  "triggers",
  "limits"
]);

/**
 * Deterministically classify a `--config <path>` file as `"wrangler"` or `"edgebudget"`
 * by file extension first (`.toml` is always Wrangler), and for `.json`/`.jsonc` by
 * inspecting top-level schema keys instead of fragile filename substring checks.
 */
export function classifyConfigFile(filePath) {
  const resolved = path.resolve(filePath);
  const ext = path.extname(resolved).toLowerCase();
  if (ext === ".toml") return "wrangler";

  const base = path.basename(resolved).toLowerCase();
  if (base === ".edgebudget.json" || base === "edgebudget.json") return "edgebudget";
  if (base === "wrangler.json" || base === "wrangler.jsonc") return "wrangler";

  if ((ext === ".json" || ext === ".jsonc") && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
    try {
      const parsed = parseJsonc(fs.readFileSync(resolved, "utf8"));
      if (parsed && typeof parsed === "object") {
        const keys = Object.keys(parsed);
        const hasEb = keys.some((k) => EDGEBUDGET_KEYS.has(k));
        const hasWrangler = keys.some((k) => WRANGLER_KEYS.has(k));
        if (hasEb && !hasWrangler) return "edgebudget";
        if (hasWrangler) return "wrangler";
      }
    } catch {
      // Fall through to default
    }
  }

  return ext === ".json" && base.includes("edgebudget") ? "edgebudget" : "wrangler";
}

/**
 * Load optional `.edgebudget.json` (JSONC-tolerant) from a directory or explicit path.
 */
export function loadEdgebudgetConfig(cwdOrPath = process.cwd()) {
  const resolved = path.resolve(cwdOrPath);
  let targetFile = null;

  if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
    targetFile = resolved;
  } else if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
    const candidate = path.join(resolved, ".edgebudget.json");
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      targetFile = candidate;
    }
  }

  if (!targetFile) {
    return { found: false, configPath: null, settings: Object.create(null) };
  }

  const content = fs.readFileSync(targetFile, "utf8");
  const parsed = parseJsonc(content);
  return {
    found: true,
    configPath: targetFile,
    settings: parsed && typeof parsed === "object" ? parsed : Object.create(null)
  };
}

/**
 * Resolve final budget thresholds from official plan defaults, `.edgebudget.json`, and CLI overrides.
 */
export function resolveBudget(options = {}) {
  const fileSettings = options.fileConfig?.settings || Object.create(null);
  const rawPlan = String(options.plan || fileSettings.plan || "free").toLowerCase();
  const planPreset = PLANS[rawPlan] || PLANS.free;

  const pickPositiveNum = (...vals) => {
    for (const v of vals) {
      if (v === null || v === undefined || v === "") continue;
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) return n;
    }
    return null;
  };

  const pickNonNegInt = (...vals) => {
    for (const v of vals) {
      if (v === null || v === undefined || v === "") continue;
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0) return Math.floor(n);
    }
    return null;
  };

  const maxGzipBytes =
    pickPositiveNum(options.maxGzipBytes, fileSettings.maxGzipBytes) ?? planPreset.maxGzipBytes;
  const warnPct = pickPositiveNum(options.warnPct, fileSettings.warnPct) ?? planPreset.warnPct;
  const maxStartupMs =
    pickPositiveNum(options.maxStartupMs, fileSettings.maxStartupMs) ?? planPreset.maxStartupMs;
  const warnStartupMs =
    pickPositiveNum(options.warnStartupMs, fileSettings.warnStartupMs) ??
    Math.min(planPreset.warnStartupMs, Math.round(maxStartupMs * 0.65));
  const maxTraps = pickNonNegInt(options.maxTraps, fileSettings.maxTraps);
  const ignorePackages = Array.from(
    new Set([
      ...(Array.isArray(fileSettings.ignorePackages) ? fileSettings.ignorePackages : []),
      ...(Array.isArray(options.ignorePackages) ? options.ignorePackages : [])
    ].map((p) => String(p).trim()).filter(Boolean))
  );

  return {
    plan: planPreset.name,
    planLabel: planPreset.label,
    maxGzipBytes,
    warnPct,
    maxStartupMs,
    warnStartupMs,
    subrequestLimit: planPreset.subrequestLimit,
    freeMaxGzipBytes: PLANS.free.maxGzipBytes,
    paidMaxGzipBytes: PLANS.paid.maxGzipBytes,
    maxTraps,
    ignorePackages
  };
}
