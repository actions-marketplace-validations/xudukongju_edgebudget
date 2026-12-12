// Fast, deterministic, zero-dependency static Edge Runtime Trap Scanner (EB001-EB005).
// Uses a lightweight ECMAScript lexical stripper that produces two line-preserving views:
// - `codeOnly`: comments, regex literal bodies, string contents, and template static text
//   are blanked while preserving arbitrarily nested `${ ... }` template expressions (EB001-EB004).
// - `noComments`: comments and regex literal bodies are blanked while preserving string literals,
//   eliminating false positives on commented-out imports/requires (EB005 & import graph discovery).

import fs from "node:fs";
import path from "node:path";

const MAX_FILE_SCAN_BYTES = 5 * 1024 * 1024; // 5 MiB safety cap per file
const CODE_EXTS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx"]);
const SKIP_DIRS = new Set([".git", "node_modules", ".wrangler", ".next", "coverage"]);

const REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "new",
  "of",
  "yield",
  "await",
  "else",
  "do",
  "export",
  "default"
]);

export const HEAVY_EDGE_PACKAGES = Object.freeze({
  "@vercel/og": {
    severity: "high",
    reason:
      "Bundles yoga.wasm + Noto Sans font (~700-1400 KiB gzipped), frequently breaking the Free 3 MiB Worker limit (opennextjs-cloudflare#1376, #1211).",
    fix: "Remove unused OG image routes from the Worker bundle, or offload OG rendering to a dedicated service / lightweight SVG."
  },
  "aws-sdk": {
    severity: "high",
    reason: "AWS SDK v2 pulls megabytes of Node.js services into the Worker bundle.",
    fix: "Replace with `aws4fetch` (~5 KiB) or tree-shakable modular `@aws-sdk/client-*` packages."
  },
  puppeteer: {
    severity: "high",
    reason: "Node.js browser automation library incompatible with Cloudflare Workers V8 isolates.",
    fix: "Use Cloudflare Browser Rendering (`@cloudflare/puppeteer`) bound via `wrangler.jsonc`."
  },
  playwright: {
    severity: "high",
    reason: "Heavy Node.js browser automation runtime incompatible with Cloudflare Workers.",
    fix: "Use Cloudflare Browser Rendering (`@cloudflare/playwright`) or move automation off the edge."
  },
  sharp: {
    severity: "high",
    reason: "Native libvips C++ addon cannot execute inside Cloudflare Workers.",
    fix: "Use Cloudflare Images (`cf.image` / Images binding) instead of sharp."
  },
  canvas: {
    severity: "high",
    reason: "Native Cairo C++ binding cannot execute inside Cloudflare Workers.",
    fix: "Use SVG generation or Cloudflare Images transformations."
  },
  bcrypt: {
    severity: "high",
    reason: "Native C++ addon incompatible with Workers isolates.",
    fix: "Use Web Crypto `crypto.subtle.deriveBits` (PBKDF2) or pure-JS `bcryptjs` / Scrypt."
  },
  "better-sqlite3": {
    severity: "high",
    reason: "Native SQLite addon cannot run inside Cloudflare Workers.",
    fix: "Use Cloudflare D1 or Durable Objects SQLite storage."
  },
  sqlite3: {
    severity: "high",
    reason: "Native SQLite addon cannot run inside Cloudflare Workers.",
    fix: "Use Cloudflare D1 or Durable Objects SQLite storage."
  },
  moment: {
    severity: "medium",
    reason: "Bundles all locale tables by default (~70-290 KiB gzipped) and is in maintenance mode.",
    fix: "Replace with native `Intl.DateTimeFormat`, `dayjs` (~2 KiB), or tree-shakable `date-fns`."
  },
  lodash: {
    severity: "medium",
    reason: "CommonJS `lodash` resists tree-shaking and drags ~25-75 KiB gzipped + startup parse cost.",
    fix: "Replace with native ES2024 methods or single-function imports from `lodash-es` / `es-toolkit`."
  },
  axios: {
    severity: "medium",
    reason: "Adds XHR/Node HTTP adapter overhead when Cloudflare Workers provides native `fetch`.",
    fix: "Replace with native `fetch` (or a thin wrapper like `ky` / `ofetch`)."
  },
  jsdom: {
    severity: "high",
    reason: "Full browser DOM emulator adds megabytes and heavy Node.js polyfills to edge bundles.",
    fix: "Use Cloudflare's native streaming `HTMLRewriter` API."
  },
  cheerio: {
    severity: "medium",
    reason: "Large HTML parser & DOM tree in memory; bloats Worker bundle and CPU time.",
    fix: "Prefer Cloudflare's native zero-bundle `HTMLRewriter` for streaming HTML transforms."
  }
});

function isIdentStart(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 || // _
    code === 36 || // $
    code >= 128
  );
}

function isIdentPart(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return isIdentStart(ch) || (code >= 48 && code <= 57);
}

function isDigit(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return code >= 48 && code <= 57;
}

/**
 * Lightweight linear-time ECMAScript lexical stripper producing two 1:1 line-preserving views:
 * - `codeOnly`: comments, regex bodies, string contents, and template static text blanked;
 *   arbitrarily nested `${ ... }` template expressions remain intact as executable code.
 * - `noComments`: comments and regex bodies blanked; string literals & template text preserved
 *   for accurate static import/require analysis without comment false positives.
 */
export function lexStripJs(code) {
  const len = code.length;
  const codeOnly = new Array(len);
  const noComments = new Array(len);

  // Stack of nested template-interpolation brace depths.
  // Each entry is the number of unmatched `{` opened inside that `${ ... }` expression.
  const templateBraceStack = [];
  let inTemplateText = false;
  // Previous significant token kind for regex-vs-division disambiguation:
  // "start" | "punct" | "keyword" | "ident" | "number" | "close" | "string" | "regex"
  let lastToken = "start";
  let i = 0;

  const blankBoth = (idx) => {
    const ch = code[idx] === "\n" ? "\n" : " ";
    codeOnly[idx] = ch;
    noComments[idx] = ch;
  };

  const keepBoth = (idx) => {
    const ch = code[idx];
    codeOnly[idx] = ch;
    noComments[idx] = ch;
  };

  const blankCodeOnly = (idx) => {
    const ch = code[idx];
    codeOnly[idx] = ch === "\n" ? "\n" : " ";
    noComments[idx] = ch;
  };

  while (i < len) {
    // --- Mode A: Inside template literal static text (`...`) ---
    if (inTemplateText) {
      const ch = code[i];
      if (ch === "\\" && i + 1 < len) {
        blankCodeOnly(i);
        blankCodeOnly(i + 1);
        i += 2;
        continue;
      }
      if (ch === "`") {
        keepBoth(i);
        inTemplateText = false;
        lastToken = "string";
        i += 1;
        continue;
      }
      if (ch === "$" && i + 1 < len && code[i + 1] === "{") {
        // Enter template expression `${ ... }` -> resume normal JS code mode!
        // Emit spaces for `$` and `{`? Keep `${` in noComments, and spaces or `(` in codeOnly
        // Keeping `{` / `}` in codeOnly keeps brace depth accurate for nested statements!
        keepBoth(i);
        keepBoth(i + 1);
        templateBraceStack.push(0);
        inTemplateText = false;
        lastToken = "punct";
        i += 2;
        continue;
      }
      blankCodeOnly(i);
      i += 1;
      continue;
    }

    // --- Mode B: Normal JS/TS code ---
    const ch = code[i];
    const next = i + 1 < len ? code[i + 1] : "";

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v") {
      keepBoth(i);
      i += 1;
      continue;
    }

    // Shebang on line 1
    if (i === 0 && ch === "#" && next === "!") {
      while (i < len && code[i] !== "\n") {
        blankBoth(i);
        i += 1;
      }
      continue;
    }

    // Line comment `// ...`
    if (ch === "/" && next === "/") {
      blankBoth(i);
      blankBoth(i + 1);
      i += 2;
      while (i < len && code[i] !== "\n") {
        blankBoth(i);
        i += 1;
      }
      continue;
    }

    // Block comment `/* ... */`
    if (ch === "/" && next === "*") {
      blankBoth(i);
      blankBoth(i + 1);
      i += 2;
      while (i < len && !(code[i] === "*" && i + 1 < len && code[i + 1] === "/")) {
        blankBoth(i);
        i += 1;
      }
      if (i + 1 < len) {
        blankBoth(i);
        blankBoth(i + 1);
        i += 2;
      }
      continue;
    }

    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      keepBoth(i);
      i += 1;
      while (i < len) {
        const c = code[i];
        if (c === "\\" && i + 1 < len) {
          blankCodeOnly(i);
          blankCodeOnly(i + 1);
          i += 2;
          continue;
        }
        if (c === quote) {
          keepBoth(i);
          i += 1;
          break;
        }
        blankCodeOnly(i);
        i += 1;
      }
      lastToken = "string";
      continue;
    }

    // Template literal start `` ` ``
    if (ch === "`") {
      keepBoth(i);
      inTemplateText = true;
      i += 1;
      continue;
    }

    // Regex literal vs division operator `/`
    if (ch === "/") {
      const canStartRegex =
        lastToken === "start" || lastToken === "punct" || lastToken === "keyword";
      if (canStartRegex) {
        // Keep opening `/` and blank body in BOTH views so `/^\/\//` and `/eval(1)/`
        // never trigger comments or code/import rules!
        keepBoth(i);
        i += 1;
        let inCharClass = false;
        while (i < len) {
          const c = code[i];
          if (c === "\\" && i + 1 < len) {
            blankBoth(i);
            blankBoth(i + 1);
            i += 2;
            continue;
          }
          if (c === "\n") {
            // Unterminated regex literal safety guard: stop at newline
            keepBoth(i);
            i += 1;
            break;
          }
          if (c === "[") {
            inCharClass = true;
            blankBoth(i);
            i += 1;
            continue;
          }
          if (c === "]" && inCharClass) {
            inCharClass = false;
            blankBoth(i);
            i += 1;
            continue;
          }
          if (c === "/" && !inCharClass) {
            keepBoth(i);
            i += 1;
            // Consume regex flags (g, i, m, s, u, v, y, d)
            while (i < len && isIdentPart(code[i])) {
              keepBoth(i);
              i += 1;
            }
            break;
          }
          blankBoth(i);
          i += 1;
        }
        lastToken = "regex";
        continue;
      }
      // Division operator `/` or `/=`
      keepBoth(i);
      lastToken = "punct";
      i += 1;
      continue;
    }

    // Track braces for nested `${ ... }` template interpolations
    if (ch === "{") {
      keepBoth(i);
      if (templateBraceStack.length > 0) {
        templateBraceStack[templateBraceStack.length - 1] += 1;
      }
      lastToken = "punct";
      i += 1;
      continue;
    }

    if (ch === "}") {
      keepBoth(i);
      if (templateBraceStack.length > 0) {
        const top = templateBraceStack[templateBraceStack.length - 1];
        if (top === 0) {
          templateBraceStack.pop();
          inTemplateText = true;
          i += 1;
          continue;
        }
        templateBraceStack[templateBraceStack.length - 1] = top - 1;
      }
      // After a closing `}` (e.g., `if (...) { ... } /re/`), a regex can start in statement position
      lastToken = "punct";
      i += 1;
      continue;
    }

    // Identifiers and keywords
    if (isIdentStart(ch)) {
      const start = i;
      while (i < len && isIdentPart(code[i])) {
        keepBoth(i);
        i += 1;
      }
      const word = code.slice(start, i);
      lastToken = REGEX_PREFIX_KEYWORDS.has(word) ? "keyword" : "ident";
      continue;
    }

    // Numbers
    if (isDigit(ch)) {
      while (i < len && (isIdentPart(code[i]) || code[i] === ".")) {
        keepBoth(i);
        i += 1;
      }
      lastToken = "number";
      continue;
    }

    // Closing parens / brackets
    if (ch === ")" || ch === "]") {
      keepBoth(i);
      lastToken = "close";
      i += 1;
      continue;
    }

    // `++` and `--` after an identifier/close keep close-like behavior; other punctuation allows regex
    keepBoth(i);
    lastToken = "punct";
    i += 1;
  }

  return {
    codeOnly: codeOnly.join(""),
    noComments: noComments.join("")
  };
}

/**
 * Backward-compatible helper returning the `codeOnly` view (comments, regex bodies,
 * string contents, and template static text blanked; `${...}` expressions preserved).
 */
export function stripCommentsAndStrings(code) {
  return lexStripJs(code).codeOnly;
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

/**
 * Compute approximate brace depth at the start of each line so we can distinguish
 * module top-level code (depth 0) from code inside handler functions (depth >= 1).
 */
function computeLineBraceDepths(stripped) {
  const lines = stripped.split("\n");
  const depths = new Array(lines.length);
  let depth = 0;
  for (let i = 0; i < lines.length; i += 1) {
    depths[i] = depth;
    const line = lines[i];
    for (let j = 0; j < line.length; j += 1) {
      const ch = line[j];
      if (ch === "{") depth += 1;
      else if (ch === "}") depth = Math.max(0, depth - 1);
    }
  }
  return { lines, depths };
}

/**
 * Extract static/dynamic import, export-from, and require specifiers from code
 * while strictly ignoring occurrences inside comments, regexes, and string literals.
 */
export function extractModuleSpecifiers(code, stripped = null) {
  const { codeOnly, noComments } = stripped || lexStripJs(code);
  const results = [];

  // Match:
  //   1. side-effect import:     import "spec"
  //   2. import/export ... from: import { a,\n b } from "spec" / export * from "spec"
  //   3. dynamic/cjs call:       import("spec") / require("spec")
  const specRe =
    /(?:^|[^\w$.])(?:import\s+(["'])([^"'\n]+)\1|(?:import|export)\s+(type\s+)?(?:[\w$*,\s{}]+?)\bfrom\s+(["'])([^"'\n]+)\4|(?:import|require)\s*\(\s*(["'])([^"'\n]+)\6)/g;

  let m;
  while ((m = specRe.exec(noComments)) !== null) {
    const fullMatch = m[0];
    const quoteChar = m[1] || m[4] || m[6];
    const specifier = m[2] || m[5] || m[7];
    const isTypeOnly = Boolean(m[3]);
    const quoteIdxInMatch = fullMatch.lastIndexOf(quoteChar);
    const keywordOffset = fullMatch.search(/\b(?:import|export|require)\b/);
    const keywordAbs = m.index + Math.max(0, keywordOffset);

    // Ensure the `import`/`export`/`require` keyword itself is real executable code
    // (not inside a string literal or template static text in `codeOnly`).
    if (codeOnly[keywordAbs] === " ") continue;

    // Ensure the opening quote is present at the same index in `codeOnly`
    const quoteAbs = m.index + quoteIdxInMatch;
    if (codeOnly[quoteAbs] !== quoteChar) continue;

    results.push({
      specifier,
      isTypeOnly,
      index: keywordAbs,
      line: lineNumberAt(noComments, keywordAbs)
    });
  }

  return results;
}

/**
 * Scan a single JS/TS source or bundle text for EB001-EB005 runtime traps.
 */
export function scanCodeForEdgeTraps(code, fileLabel, options = {}) {
  const findings = [];
  if (typeof code !== "string" || code.length === 0) return findings;
  if (code.length > MAX_FILE_SCAN_BYTES) return findings;

  const isMinified = code.length > 4000 && code.split("\n").length <= 8;
  const stripped = lexStripJs(code);
  const { codeOnly } = stripped;
  const { lines, depths } = computeLineBraceDepths(codeOnly);

  const pushFinding = (finding) => {
    // Cap per-rule noise per file to 3 entries
    const sameRuleCount = findings.filter(
      (f) => f.id === finding.id && f.file === finding.file
    ).length;
    if (sameRuleCount >= 3) return;
    findings.push(finding);
  };

  // --- EB001: Runtime codegen `eval(` / `new Function(` / bare `Function(` ---
  const evalRe = /(^|[^.\w$])(eval|new\s+Function|Function)\s*\(/g;
  let m;
  while ((m = evalRe.exec(codeOnly)) !== null) {
    const token = m[2];
    const matchStart = m.index + m[1].length;
    // Skip `function Function(` declarations
    const prefix = codeOnly.slice(Math.max(0, matchStart - 20), matchStart);
    if (/\bfunction\s+$/.test(prefix) || /\bclass\s+$/.test(prefix)) continue;

    const line = lineNumberAt(codeOnly, matchStart);
    pushFinding({
      id: "EB001",
      severity: "high",
      title: "Dynamic code generation (`eval` / `new Function`)",
      file: fileLabel,
      line,
      message: `Detected \`${token}()\` which triggers \`EvalError: Code generation from strings disallowed\` in Cloudflare Workers (opennextjs-cloudflare#1155).`,
      fix: "Replace dynamic codegen with static parsers/dispatch tables or a precompiled template; avoid relying on `allow_eval_during_startup`.",
      reference: "https://github.com/opennextjs/opennextjs-cloudflare/issues/1155"
    });
  }

  // --- EB002: Unbounded Promise.all(...map(...fetch(...))) subrequest fan-out ---
  const fanoutRe = /\bPromise\.(?:all|allSettled)\s*\(/g;
  while ((m = fanoutRe.exec(codeOnly)) !== null) {
    const windowSlice = codeOnly.slice(m.index, Math.min(codeOnly.length, m.index + 320));
    if (windowSlice.includes(".map(") && /\bfetch\s*\(/.test(windowSlice)) {
      const hasSmallSlice = /\.slice\s*\(\s*0\s*,\s*(?:[1-9]|1\d|20)\s*\)/.test(windowSlice);
      if (hasSmallSlice) continue;
      const line = lineNumberAt(codeOnly, m.index);
      pushFinding({
        id: "EB002",
        severity: "high",
        title: "Unbounded `Promise.all(.map(fetch))` subrequest fan-out",
        file: fileLabel,
        line,
        message:
          "Unbounded parallel `fetch()` fan-out inside `Promise.all` risks hitting Cloudflare Workers' subrequest limit (50 Free / 1,000 Paid per invocation).",
        fix: "Bound concurrency/batch size (e.g., chunk to <= 10-20 requests), coalesce upstream calls, or cache responses in KV / Cache API."
      });
    }
  }

  // --- EB003 & EB004 are line-structured checks (skip on single-line minified bundles) ---
  if (!isMinified) {
    const heavySdkRe =
      /\bnew\s+(?:S3Client|DynamoDBClient|SQSClient|SNSClient|OpenAI|Anthropic|Stripe|PrismaClient|GoogleGenAI|BedrockRuntimeClient|KMSClient)\s*\(/;
    const heavyIntlRe = /\bnew\s+Intl\.(?:DateTimeFormat|NumberFormat|Collator|Segmenter)\s*\(/;
    const heavySyncRe = /\bJSON\.parse\s*\(|\bnew\s+RegExp\s*\(/;

    let inTopLevelLoop = false;
    let loopDepth = -1;

    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx];
      const depth = depths[idx];

      if (depth === 0 && /\b(?:for|while)\s*\(/.test(line)) {
        inTopLevelLoop = true;
        loopDepth = depth;
      } else if (inTopLevelLoop && depth <= loopDepth && idx > 0 && !/\b(?:for|while)\s*\(/.test(line)) {
        inTopLevelLoop = false;
      }

      if (depth === 0 && heavySdkRe.test(line)) {
        pushFinding({
          id: "EB003",
          severity: "medium",
          title: "Heavy top-level SDK client initialization",
          file: fileLabel,
          line: idx + 1,
          message:
            "Instantiating heavy SDK clients unconditionally at module scope runs during Worker cold start and eats into Cloudflare's 400 ms startup CPU limit.",
          fix: "Lazily instantiate clients inside the request handler or memoize via a `getClient(env)` factory on first request."
        });
      } else if (inTopLevelLoop && (heavyIntlRe.test(line) || heavySyncRe.test(line))) {
        pushFinding({
          id: "EB003",
          severity: "medium",
          title: "Heavy top-level loop initialization",
          file: fileLabel,
          line: idx + 1,
          message:
            "Executing `new Intl.*`, `JSON.parse()`, or `new RegExp()` inside a module top-level loop inflates Worker cold-start CPU time.",
          fix: "Move initialization to lazy on-demand caches inside handlers or precompute data at build time."
        });
      }
    }

    // EB004: Fire-and-forget async fetch / KV / D1 write inside `fetch(` handler without await / ctx.waitUntil
    const fetchHandlerRe =
      /\basync\s+(?:function\s+)?fetch\s*\(\s*[\w$]+\s*(?:,\s*[\w$]+\s*)?(?:,\s*([\w$]+)\s*)?\)\s*\{/g;
    while ((m = fetchHandlerRe.exec(codeOnly)) !== null) {
      const bodyStart = m.index + m[0].length;
      let depth = 1;
      let pos = bodyStart;
      while (pos < codeOnly.length && depth > 0) {
        if (codeOnly[pos] === "{") depth += 1;
        else if (codeOnly[pos] === "}") depth -= 1;
        pos += 1;
      }
      const handlerBody = codeOnly.slice(bodyStart, Math.max(bodyStart, pos - 1));
      const baseLine = lineNumberAt(codeOnly, bodyStart) - 1;
      const bodyLines = handlerBody.split("\n");

      for (let i = 0; i < bodyLines.length; i += 1) {
        const stmt = bodyLines[i].trim();
        if (!stmt) continue;
        const isUnawaitedSideEffect =
          /^(?:fetch\s*\(|(?:env|this\.env)\.[A-Za-z0-9_$.]+\.(?:put|delete|send|writeDataPoint|run)\s*\()/.test(
            stmt
          );
        if (!isUnawaitedSideEffect) continue;

        const prevLine = i > 0 ? bodyLines[i - 1].trim() : "";
        const wrappedByPrev =
          /(?:waitUntil\s*\(|await\b|return\b|Promise\.(?:all|allSettled|race)\s*\(|=\s*)$/.test(
            prevLine
          );
        if (wrappedByPrev) continue;

        pushFinding({
          id: "EB004",
          severity: "medium",
          title: "Fire-and-forget async I/O without `await` or `ctx.waitUntil()`",
          file: fileLabel,
          line: baseLine + i + 1,
          message:
            "Unawaited `fetch()` or binding write inside `fetch()` handler is silently aborted by Cloudflare Workers as soon as the Response is returned.",
          fix: "Await the promise directly, or wrap background work in `ctx.waitUntil(...)`."
        });
      }
    }
  }

  // --- EB005 (comment/regex-safe import/require scan) ---
  for (const imp of extractModuleSpecifiers(code, stripped)) {
    if (imp.isTypeOnly) continue;
    const spec = imp.specifier;
    const pkg = spec.startsWith("@")
      ? spec.split("/").slice(0, 2).join("/")
      : spec.split("/")[0];
    const rule = HEAVY_EDGE_PACKAGES[pkg];
    if (!rule) continue;
    if (options.ignorePackages?.has(pkg.toLowerCase())) continue;

    pushFinding({
      id: "EB005",
      severity: rule.severity,
      title: `Heavy / edge-hostile dependency: \`${pkg}\``,
      file: fileLabel,
      line: imp.line,
      packageName: pkg,
      message: rule.reason,
      fix: rule.fix
    });
  }

  return findings;
}

function collectSourceFiles(targetPath, out = [], maxFiles = 400) {
  if (out.length >= maxFiles || !targetPath || !fs.existsSync(targetPath)) return out;
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) {
    if (CODE_EXTS.has(path.extname(targetPath).toLowerCase())) {
      out.push(targetPath);
    }
    return out;
  }
  let entries;
  try {
    entries = fs.readdirSync(targetPath, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (out.length >= maxFiles) break;
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(targetPath, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(full, out, maxFiles);
    } else if (entry.isFile() && CODE_EXTS.has(path.extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Run full edge trap audit across source files, bundle files, detected packages, and Wrangler config.
 */
export function scanEdgeTraps(options = {}) {
  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  const ignorePackages = new Set(
    (options.ignorePackages || []).map((p) => String(p).toLowerCase())
  );
  const findings = [];
  const seenKeys = new Set();

  const addUnique = (finding) => {
    const key = `${finding.id}::${finding.file}::${finding.line ?? 0}::${finding.packageName || finding.title}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    findings.push(finding);
  };

  // 1. Scan explicit source paths + bundle emitted/graph files on disk
  const filesToScan = new Set();
  const scanRoots = Array.isArray(options.scanPaths) ? options.scanPaths : [];
  for (const root of scanRoots) {
    for (const file of collectSourceFiles(root)) {
      filesToScan.add(file);
    }
  }
  if (Array.isArray(options.bundle?.files)) {
    for (const bf of options.bundle.files) {
      if (bf.resolvedPath && CODE_EXTS.has(path.extname(bf.resolvedPath).toLowerCase())) {
        filesToScan.add(bf.resolvedPath);
      }
    }
  }

  for (const absFile of filesToScan) {
    try {
      const stat = fs.statSync(absFile);
      if (stat.size > MAX_FILE_SCAN_BYTES) continue;
      const code = fs.readFileSync(absFile, "utf8");
      const rel = path.relative(cwd, absFile).replace(/\\/g, "/") || path.basename(absFile);
      const fileFindings = scanCodeForEdgeTraps(code, rel, { ignorePackages });
      for (const f of fileFindings) addUnique(f);
    } catch {
      // Ignore unreadable files
    }
  }

  // 2. EB005 from bundle/metafile detected packages (catches transitive bloat like @vercel/og)
  const detectedPackages = Array.isArray(options.bundle?.detectedPackages)
    ? options.bundle.detectedPackages
    : [];
  const existingEb005Pkgs = new Set(
    findings.filter((f) => f.id === "EB005" && f.packageName).map((f) => f.packageName)
  );

  for (const pkg of detectedPackages) {
    if (ignorePackages.has(pkg.toLowerCase()) || existingEb005Pkgs.has(pkg)) continue;
    const rule = HEAVY_EDGE_PACKAGES[pkg];
    if (!rule) continue;
    addUnique({
      id: "EB005",
      severity: rule.severity,
      title: `Heavy / edge-hostile dependency in bundle: \`${pkg}\``,
      file: options.bundle?.sourcePath
        ? path.relative(cwd, options.bundle.sourcePath).replace(/\\/g, "/") || "bundle"
        : "bundle",
      line: null,
      packageName: pkg,
      message: rule.reason,
      fix: rule.fix
    });
  }

  // 3. Unused `nodejs_compat` advisory when wrangler enables it but bundle uses 0 `node:*` imports
  const wrangler = options.wrangler;
  if (
    wrangler?.found &&
    wrangler.hasNodejsCompat &&
    options.bundle &&
    options.bundle.usesNodeBuiltins === false &&
    options.bundle.polyfillGzipBytes > 0
  ) {
    const cfgLabel = wrangler.configPath
      ? path.relative(cwd, wrangler.configPath).replace(/\\/g, "/")
      : "wrangler.jsonc";
    addUnique({
      id: "EB005",
      severity: "medium",
      title: "`nodejs_compat` enabled with unused polyfill overhead",
      file: cfgLabel,
      line: null,
      packageName: "nodejs_compat",
      message:
        "`compatibility_flags` enables `nodejs_compat`, adding polyfill bytes while no `node:*` imports were detected in the analyzed bundle.",
      fix: "Verify whether any dependency requires `nodejs_compat`; removing it when unused shrinks gzipped bundle and cold-start parse time."
    });
  }

  const sevRank = { high: 0, medium: 1, low: 2 };
  findings.sort(
    (a, b) =>
      (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9) ||
      a.id.localeCompare(b.id) ||
      String(a.file).localeCompare(String(b.file)) ||
      (a.line || 0) - (b.line || 0)
  );

  return findings;
}
