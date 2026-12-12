// Dual-path bundle & level-9 gzip analyzer for Cloudflare Workers, OpenNext, and Vite outputs.
// Path A: esbuild metafile.json (from `wrangler deploy --dry-run --outdir ... --metafile`)
// Path B: Direct directory / single-file output scan (dist/, .open-next/, worker/, etc.)
// Optional safe runner: `runWranglerDryRun` via execFileSync (zero shell interpolation, temp dir cleanup).

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { extractModuleSpecifiers } from "./edge-traps.mjs";
import { round } from "./format.mjs";

const POLYFILL_PACKAGES = new Set([
  "unenv",
  "node-stdlib-browser",
  "buffer",
  "process",
  "readable-stream",
  "stream-browserify",
  "crypto-browserify",
  "path-browserify",
  "os-browserify",
  "vm-browserify",
  "https-browserify",
  "stream-http",
  "browserify-zlib",
  "browserify-sign",
  "browserify-aes",
  "browserify-rsa",
  "browserify-des",
  "browserify-cipher",
  "util",
  "events",
  "string_decoder",
  "timers-browserify",
  "tty-browserify",
  "constants-browserify",
  "domain-browser",
  "querystring-es3",
  "assert",
  "punycode",
  "url"
]);

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".wrangler",
  ".next",
  ".turbo",
  "coverage",
  ".DS_Store"
]);

const BUNDLE_CODE_EXTS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx"]);
const RESOLVE_EXTS = [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx", ".json"];
const TS_EXT_MAP = Object.freeze({
  ".js": [".ts", ".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
  ".jsx": [".tsx"]
});
const WASM_EXTS = new Set([".wasm"]);
const ASSET_EXTS = new Set([
  ".json",
  ".bin",
  ".dat",
  ".txt",
  ".html",
  ".css",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".ttf",
  ".otf",
  ".woff",
  ".woff2",
  ".ico",
  ".xml"
]);

/**
 * Compute true level-9 gzip byte length using Node's native zlib.
 */
export function gzipSizeLevel9(bufferOrString) {
  const buf = Buffer.isBuffer(bufferOrString)
    ? bufferOrString
    : Buffer.from(String(bufferOrString), "utf8");
  if (buf.length === 0) return 0;
  return zlib.gzipSync(buf, { level: 9 }).length;
}

/**
 * Normalize a path to POSIX forward slashes and extract npm package name if inside node_modules.
 */
export function extractPackageName(rawPath) {
  const norm = String(rawPath || "").replace(/\\/g, "/");

  // Built-in / virtual runtime specifiers
  if (norm.startsWith("cloudflare:")) return norm.split("/")[0];
  if (norm.startsWith("node:")) return "nodejs_compat";
  if (norm.startsWith("unenv/") || norm.includes("/unenv/")) return "unenv";

  // Find the LAST `node_modules/` segment so nested deps & pnpm symlinks resolve to the leaf package
  const nmMarker = "node_modules/";
  const idx = norm.lastIndexOf(nmMarker);
  if (idx === -1) return null;

  const after = norm.slice(idx + nmMarker.length);
  const parts = after.split("/").filter(Boolean);
  if (parts.length === 0) return null;

  if (parts[0].startsWith("@") && parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
}

/**
 * Classify a module or file path into package name + high-level category.
 */
export function classifyInputPath(rawPath) {
  const norm = String(rawPath || "").replace(/\\/g, "/");
  const ext = path.extname(norm).toLowerCase();

  // Virtual or built-in namespaces
  if (norm.startsWith("cloudflare:") || norm.startsWith("node:")) {
    return {
      group: norm.startsWith("cloudflare:") ? norm.split("/")[0] : "nodejs_compat",
      category: "polyfill",
      isPolyfill: true
    };
  }

  // Wrangler / nodejs_compat internal polyfill templates
  if (
    norm.includes("nodejs_compat") ||
    norm.includes("wrangler/templates") ||
    norm.includes("cloudflare:node") ||
    norm.includes("unenv/runtime") ||
    norm.includes("/unenv/")
  ) {
    return {
      group: "unenv (nodejs_compat)",
      category: "polyfill",
      isPolyfill: true
    };
  }

  const pkg = extractPackageName(norm);
  if (pkg) {
    if (POLYFILL_PACKAGES.has(pkg) || pkg.startsWith("unenv")) {
      return {
        group: pkg === "unenv" ? "unenv (nodejs_compat)" : pkg,
        category: "polyfill",
        isPolyfill: true
      };
    }
    // Keep package attribution even for WASM/font assets inside a package (e.g. @vercel/og/yoga.wasm)
    return {
      group: pkg,
      category: WASM_EXTS.has(ext) ? "wasm" : "package",
      isPolyfill: false
    };
  }

  if (WASM_EXTS.has(ext)) {
    return {
      group: path.basename(norm) || "wasm",
      category: "wasm",
      isPolyfill: false
    };
  }

  if (ASSET_EXTS.has(ext) && !BUNDLE_CODE_EXTS.has(ext)) {
    return {
      group: path.basename(norm) || "asset",
      category: "asset",
      isPolyfill: false
    };
  }

  return {
    group: "app code",
    category: "app",
    isPolyfill: false
  };
}

function compressibilityWeight(filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  // WASM and fonts/images compress far less than JS source text
  if (ext === ".wasm") return 0.52;
  if (ext === ".ttf" || ext === ".otf" || ext === ".png" || ext === ".jpg" || ext === ".woff2") {
    return 0.85;
  }
  if (ext === ".json") return 0.25;
  return 0.30;
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Verify that `candidatePath` stays strictly inside at least one directory in `allowedRoots`.
 * Checks both lexical resolution and canonical `realpathSync` to block `../` traversal and symlink escapes.
 */
export function isPathWithinRoots(candidatePath, allowedRoots) {
  if (!candidatePath || !Array.isArray(allowedRoots) || allowedRoots.length === 0) {
    return false;
  }
  const absCandidate = path.resolve(candidatePath);
  const exists = fs.existsSync(absCandidate);
  const realCandidate = exists ? safeRealpath(absCandidate) : absCandidate;

  for (const root of allowedRoots) {
    if (!root) continue;
    const absRoot = path.resolve(root);
    const realRoot = fs.existsSync(absRoot) ? safeRealpath(absRoot) : absRoot;
    const rel = path.relative(realRoot, realCandidate);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

function resolveOutputFile(outKey, metaDir, outdir, cwd) {
  const allowedRoots = [outdir, metaDir].filter(Boolean).map((r) => path.resolve(r));
  const candidates = [];
  const normKey = String(outKey || "").replace(/\\/g, "/");
  const hasParentTraversal = normKey.split("/").includes("..");

  if (path.isAbsolute(outKey)) {
    candidates.push(path.resolve(outKey));
  } else {
    // Check cwd first because esbuild writes metafile output keys relative to its working directory
    if (cwd) {
      candidates.push(path.resolve(cwd, outKey));
    }
    if (outdir) {
      candidates.push(path.resolve(outdir, outKey));
      if (!hasParentTraversal) {
        candidates.push(path.resolve(outdir, path.basename(outKey)));
      }
    }
    if (metaDir) {
      candidates.push(path.resolve(metaDir, outKey));
      if (!hasParentTraversal) {
        candidates.push(path.resolve(metaDir, path.basename(outKey)));
      }
    }
  }

  let blockedWarning = null;
  const seen = new Set();

  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);

    let lstat = null;
    try {
      lstat = fs.lstatSync(candidate);
    } catch {
      continue;
    }

    if (!isPathWithinRoots(candidate, allowedRoots)) {
      const reason = lstat.isSymbolicLink() ? "symlink escape" : "path traversal";
      blockedWarning = `Blocked out-of-bounds metafile output "${outKey}" (${reason} outside allowed output root); fell back to size estimation.`;
      continue;
    }

    try {
      if (fs.statSync(candidate).isFile()) {
        return { path: candidate, blockedWarning: null };
      }
    } catch {
      // Broken symlink or unreadable path
    }
  }

  if (!blockedWarning && (hasParentTraversal || path.isAbsolute(outKey))) {
    const anyAllowed = candidates.some((c) => isPathWithinRoots(c, allowedRoots));
    if (!anyAllowed) {
      blockedWarning = `Blocked out-of-bounds metafile output "${outKey}" (escapes allowed output root); fell back to size estimation.`;
    }
  }

  return { path: null, blockedWarning };
}

/**
 * Allocate an integer total (`targetGzip`) across items proportionally to their weights
 * so that the sum of allocated integers matches `targetGzip` exactly (largest-remainder method).
 */
function allocateExactGzip(entries, targetGzip) {
  if (entries.length === 0 || targetGzip <= 0) return entries.map(() => 0);
  const totalWeight = entries.reduce((sum, e) => sum + Math.max(0, e.weight), 0);
  if (totalWeight <= 0) {
    return entries.map(() => 0);
  }
  const exact = entries.map((e, idx) => {
    const raw = (Math.max(0, e.weight) / totalWeight) * targetGzip;
    const floor = Math.floor(raw);
    return { idx, floor, rem: raw - floor };
  });
  let remaining = targetGzip - exact.reduce((sum, x) => sum + x.floor, 0);
  const sorted = [...exact].sort((a, b) => b.rem - a.rem);
  for (let i = 0; i < sorted.length && remaining > 0; i += 1) {
    sorted[i].floor += 1;
    remaining -= 1;
  }
  const result = new Array(entries.length).fill(0);
  for (const item of exact) {
    result[item.idx] = item.floor;
  }
  return result;
}

/**
 * Path A: Analyze an esbuild `metafile.json` (e.g., from `wrangler deploy --dry-run --outdir ... --metafile`).
 * Measures exact level-9 gzip bytes on actual emitted bundle files whenever present on disk.
 */
export function analyzeMetafile(metafilePath, options = {}) {
  const resolvedMeta = path.resolve(metafilePath);
  const metaDir = path.dirname(resolvedMeta);
  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  const outdir = options.outdir ? path.resolve(options.outdir) : null;
  const ignoreSet = new Set(
    (options.ignorePackages || []).map((p) => String(p).toLowerCase())
  );

  const meta = JSON.parse(fs.readFileSync(resolvedMeta, "utf8"));
  const outputsObj = meta && typeof meta.outputs === "object" ? meta.outputs : {};
  const inputsObj = meta && typeof meta.inputs === "object" ? meta.inputs : {};

  const files = [];
  const groupMap = new Map();
  const warnings = [];
  let totalRawBytes = 0;
  let totalGzipBytes = 0;
  let measuredOutputFiles = 0;
  let estimatedOutputFiles = 0;
  let usesNodeBuiltins = false;

  const addToGroup = (group, category, isPolyfill, rawBytes, gzipBytes, inputPath) => {
    if (ignoreSet.has(group.toLowerCase())) return;
    let entry = groupMap.get(group);
    if (!entry) {
      entry = {
        name: group,
        category,
        isPolyfill,
        rawBytes: 0,
        gzipBytes: 0,
        filesCount: 0,
        samplePaths: []
      };
      groupMap.set(group, entry);
    }
    entry.rawBytes += rawBytes;
    entry.gzipBytes += gzipBytes;
    entry.filesCount += 1;
    if (entry.samplePaths.length < 4 && inputPath) {
      entry.samplePaths.push(inputPath);
    }
  };

  // Detect `node:*` imports anywhere in metafile inputs
  for (const [inPath, inInfo] of Object.entries(inputsObj)) {
    if (inPath.startsWith("node:") || inPath.includes("/unenv/")) {
      usesNodeBuiltins = true;
    }
    if (Array.isArray(inInfo?.imports)) {
      for (const imp of inInfo.imports) {
        if (typeof imp?.path === "string" && imp.path.startsWith("node:")) {
          usesNodeBuiltins = true;
        }
      }
    }
  }

  const outputEntries = Object.entries(outputsObj).filter(([outKey]) => {
    // Source maps are not counted toward Cloudflare Worker bundle upload size
    return !outKey.endsWith(".map");
  });

  for (const [outKey, outInfo] of outputEntries) {
    const resolution = resolveOutputFile(outKey, metaDir, outdir, cwd);
    const resolvedOut = resolution.path;
    if (resolution.blockedWarning) {
      warnings.push(resolution.blockedWarning);
    }
    let rawBytes = Number(outInfo?.bytes) || 0;
    let gzipBytes = 0;
    let measured = false;

    if (resolvedOut) {
      const buf = fs.readFileSync(resolvedOut);
      rawBytes = buf.length;
      gzipBytes = gzipSizeLevel9(buf);
      measured = true;
      measuredOutputFiles += 1;
    } else {
      // Fallback estimation when only metafile.json was supplied without emitted files on disk
      gzipBytes = Math.round(rawBytes * compressibilityWeight(outKey));
      estimatedOutputFiles += 1;
    }

    totalRawBytes += rawBytes;
    totalGzipBytes += gzipBytes;

    files.push({
      path: outKey,
      resolvedPath: resolvedOut,
      rawBytes,
      gzipBytes,
      measured,
      category: WASM_EXTS.has(path.extname(outKey).toLowerCase()) ? "wasm" : "bundle"
    });

    const outInputs = outInfo && typeof outInfo.inputs === "object" ? outInfo.inputs : {};
    const inputList = Object.entries(outInputs).map(([inPath, inMeta]) => {
      const bytesInOutput = Number(inMeta?.bytesInOutput) || 0;
      const cls = classifyInputPath(inPath);
      return {
        inPath,
        bytesInOutput,
        cls,
        weight: bytesInOutput * compressibilityWeight(inPath)
      };
    });

    // Account for bundler wrapper/overhead bytes not assigned to a specific input
    const assignedRaw = inputList.reduce((sum, x) => sum + x.bytesInOutput, 0);
    const overheadRaw = Math.max(0, rawBytes - assignedRaw);
    if (overheadRaw > 0 && inputList.length > 0) {
      inputList.push({
        inPath: `${outKey} (bundler runtime)`,
        bytesInOutput: overheadRaw,
        cls: { group: "bundler runtime", category: "app", isPolyfill: false },
        weight: overheadRaw * 0.28
      });
    } else if (inputList.length === 0 && rawBytes > 0) {
      const cls = classifyInputPath(outKey);
      inputList.push({
        inPath: outKey,
        bytesInOutput: rawBytes,
        cls,
        weight: rawBytes * compressibilityWeight(outKey)
      });
    }

    const allocatedGzip = allocateExactGzip(inputList, gzipBytes);
    for (let i = 0; i < inputList.length; i += 1) {
      const item = inputList[i];
      if (item.bytesInOutput <= 0 && allocatedGzip[i] <= 0) continue;
      addToGroup(
        item.cls.group,
        item.cls.category,
        item.cls.isPolyfill,
        item.bytesInOutput,
        allocatedGzip[i],
        item.inPath
      );
    }
  }

  // Fallback: if metafile has inputs but no outputs section
  if (outputEntries.length === 0 && Object.keys(inputsObj).length > 0) {
    for (const [inPath, inInfo] of Object.entries(inputsObj)) {
      const raw = Number(inInfo?.bytes) || 0;
      const gz = Math.round(raw * compressibilityWeight(inPath));
      const cls = classifyInputPath(inPath);
      totalRawBytes += raw;
      totalGzipBytes += gz;
      estimatedOutputFiles += 1;
      addToGroup(cls.group, cls.category, cls.isPolyfill, raw, gz, inPath);
    }
  }

  return finalizeBundleResult({
    mode: "metafile",
    sourcePath: resolvedMeta,
    framework: detectFramework(cwd, files.map((f) => f.path)),
    gzipMeasured: measuredOutputFiles > 0 && estimatedOutputFiles === 0,
    measuredOutputFiles,
    estimatedOutputFiles,
    totalRawBytes,
    totalGzipBytes,
    usesNodeBuiltins,
    files,
    groupMap,
    warnings
  });
}

function walkFiles(dirPath, rootPath, out = [], maxFiles = 2000) {
  if (out.length >= maxFiles) return out;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (out.length >= maxFiles) break;
    if (SKIP_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      walkFiles(fullPath, rootPath, out, maxFiles);
    } else if (entry.isFile()) {
      if (entry.name.endsWith(".map")) continue;
      out.push({
        fullPath,
        relPath: path.relative(rootPath, fullPath).replace(/\\/g, "/")
      });
    }
  }
  return out;
}

/**
 * Extract lightweight package/runtime clues from bundled JS text without an esbuild metafile.
 */
export function extractBundleClues(codeText) {
  const packages = new Set();
  let usesNodeBuiltins = false;
  let hasPolyfillHints = false;

  // Bounded scan cap (first 2 MiB of text per file)
  const slice = codeText.length > 2_000_000 ? codeText.slice(0, 2_000_000) : codeText;

  // 1. Direct `node_modules/<pkg>` comments/strings emitted by esbuild/rollup/webpack/vite
  const nmRe = /node_modules\/(@[a-z0-9._-]+\/[a-z0-9._-]+|[a-z0-9._-]+)/gi;
  let m;
  while ((m = nmRe.exec(slice)) !== null) {
    packages.add(m[1]);
    if (packages.size >= 80) break;
  }

  // 2. Direct `from "pkg"` / `import("pkg")` / `require("pkg")` bare specifiers
  const impRe = /(?:from|import|require)\s*\(?\s*["']((?:node:|cloudflare:|@[a-z0-9._-]+\/)[a-z0-9._/-]*|[a-z][a-z0-9._-]*)["']/g;
  while ((m = impRe.exec(slice)) !== null) {
    const spec = m[1];
    if (spec.startsWith("node:")) {
      usesNodeBuiltins = true;
      continue;
    }
    if (spec.startsWith("cloudflare:")) {
      continue;
    }
    const pkg = spec.startsWith("@")
      ? spec.split("/").slice(0, 2).join("/")
      : spec.split("/")[0];
    if (pkg && !pkg.startsWith(".")) {
      packages.add(pkg);
      if (packages.size >= 80) break;
    }
  }

  if (/\bunenv\b|nodejs_compat|__unenv__/.test(slice)) {
    hasPolyfillHints = true;
    packages.add("unenv");
  }

  // Known heavyweight bundle fingerprints
  if (slice.includes("noto-sans") && (slice.includes("satori") || slice.includes("yoga"))) {
    packages.add("@vercel/og");
  }
  if (slice.includes("__lodash_hash_undefined__") || slice.includes("lodash")) {
    if (slice.includes("__lodash_hash_undefined__")) packages.add("lodash");
  }
  if (slice.includes("moment.js") || slice.includes("_isAMomentObject")) {
    packages.add("moment");
  }

  return {
    packages: Array.from(packages),
    usesNodeBuiltins,
    hasPolyfillHints
  };
}

function detectFramework(basePath, filePaths) {
  const joined = `${basePath} ${filePaths.join(" ")}`.toLowerCase();
  if (joined.includes(".open-next") || joined.includes("opennext")) return "opennext";
  if (joined.includes("vite") || joined.includes("_worker.js")) return "vite-cloudflare";
  if (joined.includes("pages")) return "cloudflare-pages";
  return "cloudflare-worker";
}

function resolveLocalImport(fromFile, rawSpec, graphRoot) {
  const cleanSpec = String(rawSpec || "").split(/[?#]/)[0];
  if (!cleanSpec) return { status: "unresolved" };

  const base = path.resolve(path.dirname(fromFile), cleanSpec);
  if (!isPathWithinRoots(base, [graphRoot])) {
    return { status: "blocked", candidate: base };
  }

  const tryFile = (candidate) => {
    try {
      if (!fs.existsSync(candidate)) return null;
      if (!fs.statSync(candidate).isFile()) return null;
      if (!isPathWithinRoots(candidate, [graphRoot])) {
        return { status: "blocked", candidate };
      }
      return { status: "resolved", path: candidate };
    } catch {
      return null;
    }
  };

  // 1. Exact file match
  const exact = tryFile(base);
  if (exact) return exact;

  // 2. TypeScript ESM extension mapping (e.g. `./collector.js` -> `./collector.ts`)
  const ext = path.extname(base).toLowerCase();
  if (ext && TS_EXT_MAP[ext]) {
    const stem = base.slice(0, -ext.length);
    for (const tsExt of TS_EXT_MAP[ext]) {
      const hit = tryFile(`${stem}${tsExt}`);
      if (hit) return hit;
    }
  }

  // 3. Extensionless completion
  if (!ext) {
    for (const candExt of RESOLVE_EXTS) {
      const hit = tryFile(`${base}${candExt}`);
      if (hit) return hit;
    }
  }

  // 4. Directory index.* resolution
  try {
    if (fs.existsSync(base) && fs.statSync(base).isDirectory()) {
      for (const candExt of RESOLVE_EXTS) {
        const hit = tryFile(path.join(base, `index${candExt}`));
        if (hit) return hit;
      }
    }
  } catch {
    // ignore unreadable directory
  }

  return { status: "unresolved", candidate: base };
}

/**
 * Statically traverse the local relative module graph starting from an unbundled Worker entry file.
 * Resolves `./` and `../` imports/re-exports/requires, guards against cycles and root escapes,
 * and records any bare third-party imports that require a bundler (`wrangler` / `esbuild`) to measure accurately.
 */
export function collectLocalModuleGraph(entryFile, rootDir = null, maxFiles = 500) {
  const absEntry = path.resolve(entryFile);
  const candidateRoot = rootDir ? path.resolve(rootDir) : path.dirname(absEntry);
  const graphRoot = isPathWithinRoots(absEntry, [candidateRoot])
    ? candidateRoot
    : path.dirname(absEntry);

  const visited = new Set();
  const queue = [absEntry];
  const entries = [];
  const unbundledImports = new Set();
  const unresolvedRelativeImports = new Set();
  const blockedRelativeImports = new Set();
  let usesNodeBuiltins = false;

  while (queue.length > 0 && entries.length < maxFiles) {
    const current = queue.shift();
    const canonical = safeRealpath(current);
    if (visited.has(canonical)) continue;
    if (!isPathWithinRoots(current, [graphRoot])) {
      blockedRelativeImports.add(current);
      continue;
    }
    visited.add(canonical);

    const relPath = path.relative(graphRoot, current).replace(/\\/g, "/") || path.basename(current);
    entries.push({ fullPath: current, relPath });

    const ext = path.extname(current).toLowerCase();
    if (!BUNDLE_CODE_EXTS.has(ext)) continue;

    let code;
    try {
      const stat = fs.statSync(current);
      if (stat.size > 10 * 1024 * 1024) continue;
      code = fs.readFileSync(current, "utf8");
    } catch {
      continue;
    }

    for (const imp of extractModuleSpecifiers(code)) {
      if (imp.isTypeOnly) continue;
      const spec = imp.specifier.trim();
      if (!spec) continue;

      if (spec.startsWith("./") || spec.startsWith("../") || spec === "." || spec === "..") {
        const res = resolveLocalImport(current, spec, graphRoot);
        if (res.status === "resolved") {
          const nextCanonical = safeRealpath(res.path);
          if (!visited.has(nextCanonical)) {
            queue.push(res.path);
          }
        } else if (res.status === "blocked") {
          blockedRelativeImports.add(`${relPath} -> ${spec}`);
        } else {
          unresolvedRelativeImports.add(`${relPath} -> ${spec}`);
        }
        continue;
      }

      if (spec.startsWith("node:")) {
        usesNodeBuiltins = true;
        continue;
      }
      if (
        spec.startsWith("cloudflare:") ||
        spec.startsWith("http:") ||
        spec.startsWith("https:") ||
        spec.startsWith("data:")
      ) {
        continue;
      }

      const pkg = spec.startsWith("@")
        ? spec.split("/").slice(0, 2).join("/")
        : spec.split("/")[0];
      if (pkg) {
        unbundledImports.add(pkg);
      }
    }
  }

  return {
    graphRoot,
    entries,
    usesNodeBuiltins,
    unbundledImports: Array.from(unbundledImports).sort(),
    unresolvedRelativeImports: Array.from(unresolvedRelativeImports).sort(),
    blockedRelativeImports: Array.from(blockedRelativeImports).sort()
  };
}

/**
 * Path B: Directly inspect a build output directory (`dist/`, `.open-next/`, `worker/`)
 * or a worker entry file (recursively traversing its local relative import graph),
 * computing exact level-9 gzip sizes and package clues.
 */
export function analyzeDirectory(targetPath, options = {}) {
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Target path does not exist: ${resolved}`);
  }

  const stat = fs.statSync(resolved);
  const ignoreSet = new Set(
    (options.ignorePackages || []).map((p) => String(p).toLowerCase())
  );

  let fileEntries = [];
  let mode = "directory";
  let unbundledImports = [];
  let unresolvedRelativeImports = [];
  const warnings = [];
  let graphUsesNodeBuiltins = false;

  if (stat.isFile()) {
    const graph = collectLocalModuleGraph(resolved, options.projectRoot || path.dirname(resolved));
    fileEntries = graph.entries;
    mode = fileEntries.length > 1 ? "entry-graph" : "single-file";
    unbundledImports = graph.unbundledImports.filter(
      (pkg) => !ignoreSet.has(pkg.toLowerCase())
    );
    unresolvedRelativeImports = graph.unresolvedRelativeImports;
    graphUsesNodeBuiltins = graph.usesNodeBuiltins;

    if (graph.blockedRelativeImports.length > 0) {
      warnings.push(
        `Skipped ${graph.blockedRelativeImports.length} out-of-root relative import(s) while traversing ${path.basename(resolved)}: ${graph.blockedRelativeImports.slice(0, 4).join(", ")}.`
      );
    }
  } else {
    fileEntries = walkFiles(resolved, resolved);
  }

  const files = [];
  const groupMap = new Map();
  const detectedPackages = new Set(unbundledImports);
  let totalRawBytes = 0;
  let totalGzipBytes = 0;
  let usesNodeBuiltins = graphUsesNodeBuiltins;

  for (const entry of fileEntries) {
    const ext = path.extname(entry.relPath).toLowerCase();
    // Skip non-worker documentation/config noise unless explicitly a single file / entry graph
    if (stat.isDirectory() && !BUNDLE_CODE_EXTS.has(ext) && !WASM_EXTS.has(ext) && !ASSET_EXTS.has(ext)) {
      continue;
    }

    const buf = fs.readFileSync(entry.fullPath);
    const rawBytes = buf.length;
    const gzipBytes = gzipSizeLevel9(buf);
    totalRawBytes += rawBytes;
    totalGzipBytes += gzipBytes;

    let category = "app";
    if (WASM_EXTS.has(ext)) category = "wasm";
    else if (ASSET_EXTS.has(ext)) category = "asset";
    else if (entry.relPath.includes("polyfill") || entry.relPath.includes("unenv")) {
      category = "polyfill";
    }

    let clues = { packages: [], usesNodeBuiltins: false, hasPolyfillHints: false };
    if (BUNDLE_CODE_EXTS.has(ext) && rawBytes <= 10 * 1024 * 1024) {
      clues = extractBundleClues(buf.toString("utf8"));
      if (clues.usesNodeBuiltins) usesNodeBuiltins = true;
      for (const pkg of clues.packages) {
        if (!ignoreSet.has(pkg.toLowerCase())) detectedPackages.add(pkg);
      }
    }

    files.push({
      path: entry.relPath,
      resolvedPath: entry.fullPath,
      rawBytes,
      gzipBytes,
      measured: true,
      category,
      packageClues: clues.packages
    });

    // Group by top-level file or folder chunk for clear treemap attribution
    const groupName = entry.relPath;
    if (!ignoreSet.has(groupName.toLowerCase())) {
      groupMap.set(groupName, {
        name: groupName,
        category,
        isPolyfill: category === "polyfill",
        rawBytes,
        gzipBytes,
        filesCount: 1,
        samplePaths: [entry.relPath],
        packageClues: clues.packages
      });
    }
  }

  return finalizeBundleResult({
    mode,
    sourcePath: resolved,
    framework: detectFramework(resolved, files.map((f) => f.path)),
    gzipMeasured: true,
    measuredOutputFiles: files.length,
    estimatedOutputFiles: 0,
    totalRawBytes,
    totalGzipBytes,
    usesNodeBuiltins,
    files,
    groupMap,
    detectedPackages: Array.from(detectedPackages).sort(),
    unbundledImports,
    unresolvedRelativeImports,
    warnings
  });
}

function finalizeBundleResult({
  mode,
  sourcePath,
  framework,
  gzipMeasured,
  measuredOutputFiles,
  estimatedOutputFiles,
  totalRawBytes,
  totalGzipBytes,
  usesNodeBuiltins,
  files,
  groupMap,
  detectedPackages = [],
  unbundledImports = [],
  unresolvedRelativeImports = [],
  warnings = []
}) {
  const packages = Array.from(groupMap.values())
    .map((g) => ({
      ...g,
      gzipSharePct: totalGzipBytes > 0 ? round((g.gzipBytes / totalGzipBytes) * 100, 2) : 0,
      compressionRatio: g.rawBytes > 0 ? round(g.gzipBytes / g.rawBytes, 3) : 0
    }))
    .sort((a, b) => b.gzipBytes - a.gzipBytes || b.rawBytes - a.rawBytes);

  const categoryTotals = {
    package: { rawBytes: 0, gzipBytes: 0 },
    polyfill: { rawBytes: 0, gzipBytes: 0 },
    wasm: { rawBytes: 0, gzipBytes: 0 },
    asset: { rawBytes: 0, gzipBytes: 0 },
    app: { rawBytes: 0, gzipBytes: 0 }
  };

  for (const pkg of packages) {
    const bucket = categoryTotals[pkg.category] || categoryTotals.app;
    bucket.rawBytes += pkg.rawBytes;
    bucket.gzipBytes += pkg.gzipBytes;
  }

  const allPackageNames = new Set(detectedPackages);
  for (const pkg of packages) {
    if (pkg.category === "package" || pkg.category === "polyfill") {
      allPackageNames.add(pkg.name);
    }
  }

  return {
    mode,
    sourcePath,
    framework,
    gzipMeasured,
    measuredOutputFiles,
    estimatedOutputFiles,
    totalRawBytes,
    totalGzipBytes,
    compressionRatio: totalRawBytes > 0 ? round(totalGzipBytes / totalRawBytes, 3) : 0,
    polyfillGzipBytes: categoryTotals.polyfill.gzipBytes,
    wasmGzipBytes: categoryTotals.wasm.gzipBytes,
    assetGzipBytes: categoryTotals.asset.gzipBytes,
    appGzipBytes: categoryTotals.app.gzipBytes,
    packageGzipBytes: categoryTotals.package.gzipBytes,
    usesNodeBuiltins,
    categories: categoryTotals,
    files: files.sort((a, b) => b.gzipBytes - a.gzipBytes),
    packages,
    detectedPackages: Array.from(allPackageNames),
    unbundledImports,
    unresolvedRelativeImports,
    warnings
  };
}

/**
 * Safely invoke local `wrangler deploy --dry-run --outdir <tmp> --metafile <tmp>/metafile.json`
 * via `execFileSync` (no shell interpolation!) and always clean up the temporary directory.
 */
export function runWranglerDryRun(cwd = process.cwd(), options = {}) {
  const resolvedCwd = path.resolve(cwd);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "edgebudget-wrangler-"));
  const metaPath = path.join(tmpDir, "metafile.json");

  const localBin = path.join(
    resolvedCwd,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "wrangler.cmd" : "wrangler"
  );

  const args = [
    "deploy",
    "--dry-run",
    "--outdir",
    tmpDir,
    "--metafile",
    metaPath
  ];
  if (options.configPath) {
    args.push("--config", path.resolve(options.configPath));
  }

  const execOpts = {
    cwd: resolvedCwd,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: options.timeoutMs || 120_000
  };

  try {
    if (fs.existsSync(localBin)) {
      execFileSync(localBin, args, execOpts);
    } else {
      const wranglerBin = process.platform === "win32" ? "wrangler.cmd" : "wrangler";
      try {
        execFileSync(wranglerBin, args, execOpts);
      } catch (directErr) {
        if (directErr?.code !== "ENOENT") throw directErr;
        const npxBin = process.platform === "win32" ? "npx.cmd" : "npx";
        execFileSync(npxBin, ["--no-install", "wrangler", ...args], execOpts);
      }
    }

    if (!fs.existsSync(metaPath)) {
      // Fallback: analyze emitted files directly if wrangler did not emit a metafile
      return analyzeDirectory(tmpDir, {
        ignorePackages: options.ignorePackages
      });
    }

    const result = analyzeMetafile(metaPath, {
      cwd: resolvedCwd,
      outdir: tmpDir,
      ignorePackages: options.ignorePackages
    });
    return {
      ...result,
      mode: "wrangler-dry-run",
      sourcePath: resolvedCwd
    };
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr).trim().slice(0, 600) : "";
    const detail = stderr ? `\n${stderr}` : "";
    throw new Error(
      `Failed to run local wrangler dry-run in ${resolvedCwd}. Ensure wrangler is installed locally (devDependencies) or pass --metafile / --dir directly.${detail}`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
