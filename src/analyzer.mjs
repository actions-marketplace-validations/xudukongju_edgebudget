// Unified report orchestrator and Cloudflare Workers budget evaluator.

import fs from "node:fs";
import path from "node:path";
import {
  analyzeDirectory,
  analyzeMetafile,
  runWranglerDryRun
} from "./bundle-analyzer.mjs";
import {
  loadEdgebudgetConfig,
  loadWranglerConfig,
  resolveBudget
} from "./config.mjs";
import { scanEdgeTraps } from "./edge-traps.mjs";
import { formatBytes, formatMs, round } from "./format.mjs";
import { analyzeCpuProfile } from "./startup-profile.mjs";

export const TOOL_VERSION = "0.1.1";
export const SCHEMA_VERSION = "1.0.0";

/**
 * Auto-discover a sensible bundle target directory or file inside `cwd` when neither
 * `--metafile`, `--dir`, nor `--run-wrangler` was explicitly passed.
 */
export function autoDiscoverTarget(cwd, wrangler) {
  const resolvedCwd = path.resolve(cwd);
  const configBaseDir = wrangler?.configPath
    ? path.dirname(path.resolve(wrangler.configPath))
    : resolvedCwd;
  const candidates = [];

  if (wrangler?.pagesBuildOutputDir) {
    candidates.push(path.resolve(configBaseDir, wrangler.pagesBuildOutputDir));
  }
  if (wrangler?.assetsDirectory) {
    candidates.push(path.resolve(configBaseDir, wrangler.assetsDirectory));
  }
  candidates.push(
    path.join(configBaseDir, ".open-next"),
    path.join(configBaseDir, "dist"),
    path.join(configBaseDir, "build")
  );
  if (wrangler?.main) {
    candidates.push(path.resolve(configBaseDir, wrangler.main));
  }
  if (configBaseDir !== resolvedCwd) {
    candidates.push(
      path.join(resolvedCwd, ".open-next"),
      path.join(resolvedCwd, "dist"),
      path.join(resolvedCwd, "build")
    );
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function buildRecommendations({ bundle, startup, traps, budget }) {
  const recs = [];

  if (bundle.totalGzipBytes > budget.maxGzipBytes) {
    const overBytes = bundle.totalGzipBytes - budget.maxGzipBytes;
    const topPkg = bundle.packages[0];
    recs.push({
      priority: "P0",
      title: `Cut at least ${formatBytes(overBytes)} gzipped to fit the ${budget.planLabel} (${formatBytes(budget.maxGzipBytes)}) limit`,
      detail: topPkg
        ? `Largest single contributor is \`${topPkg.name}\` at ${formatBytes(topPkg.gzipBytes)} (${topPkg.gzipSharePct}% of bundle).`
        : "Inspect emitted bundle chunks and eliminate unused transitive dependencies."
    });
  }

  for (const trap of traps) {
    if (trap.id === "EB005" && trap.packageName === "@vercel/og") {
      const ogPkg = bundle.packages.find((p) => p.name === "@vercel/og");
      const saved = ogPkg ? ` (~${formatBytes(ogPkg.gzipBytes)} gzip saved)` : "";
      recs.push({
        priority: "P0",
        title: `Eliminate bundled \`@vercel/og\`${saved}`,
        detail: trap.fix
      });
    } else if (trap.id === "EB001") {
      recs.push({
        priority: "P0",
        title: `Remove runtime \`eval\` / \`new Function\` at ${trap.file}${trap.line ? `:${trap.line}` : ""}`,
        detail: trap.fix
      });
    } else if (trap.id === "EB002") {
      recs.push({
        priority: "P1",
        title: `Bound \`Promise.all(.map(fetch))\` fan-out at ${trap.file}${trap.line ? `:${trap.line}` : ""}`,
        detail: trap.fix
      });
    }
  }

  if (bundle.polyfillGzipBytes > 100 * 1024) {
    recs.push({
      priority: "P1",
      title: `Audit \`nodejs_compat\` / polyfill footprint (${formatBytes(bundle.polyfillGzipBytes)} gzip)`,
      detail:
        "Replace Node-only transitive dependencies with Web-standard APIs (`fetch`, `crypto.subtle`, `ReadableStream`, `URLPattern`) to trim `unenv` polyfill weight."
    });
  }

  if (startup && startup.totalStartupMs >= budget.warnStartupMs) {
    const topFn = startup.topFunctions[0];
    recs.push({
      priority: startup.totalStartupMs > budget.maxStartupMs ? "P0" : "P1",
      title: `Trim cold-start CPU from ${formatMs(startup.totalStartupMs)} below ${formatMs(budget.maxStartupMs)}`,
      detail: topFn
        ? `Hottest startup frame: \`${topFn.functionName}\` in \`${topFn.packageName}\` (${formatMs(topFn.selfMs)} self / ${formatMs(topFn.totalMs)} total). Move heavy init lazily inside the handler.`
        : "Defer top-level SDK initialization and heavy synchronous parsing into lazy request-time factories."
    });
  }

  // Deduplicate by title and cap to 6 concise items
  const seen = new Set();
  const unique = [];
  for (const r of recs) {
    if (seen.has(r.title)) continue;
    seen.add(r.title);
    unique.push(r);
    if (unique.length >= 6) break;
  }
  return unique;
}

/**
 * Evaluate assembled analysis inputs against resolved Cloudflare Workers budgets
 * and return the canonical edgebudget JSON report.
 */
export function buildReport({ project, wrangler, budget, bundle, startup = null, traps = [] }) {
  const budgetPct =
    budget.maxGzipBytes > 0
      ? round((bundle.totalGzipBytes / budget.maxGzipBytes) * 100, 1)
      : 0;
  const freePct = round((bundle.totalGzipBytes / budget.freeMaxGzipBytes) * 100, 1);
  const paidPct = round((bundle.totalGzipBytes / budget.paidMaxGzipBytes) * 100, 1);
  const headroomBytes = budget.maxGzipBytes - bundle.totalGzipBytes;

  const highTraps = traps.filter((t) => t.severity === "high").length;
  const mediumTraps = traps.filter((t) => t.severity === "medium").length;
  const breaches = [];
  const warnings = [];
  const addWarning = (msg) => {
    if (msg && !warnings.includes(msg)) warnings.push(msg);
  };

  if (Array.isArray(bundle.warnings)) {
    for (const msg of bundle.warnings) {
      addWarning(msg);
    }
  }

  if (Array.isArray(bundle.unbundledImports) && bundle.unbundledImports.length > 0) {
    const sample = bundle.unbundledImports.slice(0, 6).join(", ");
    const more =
      bundle.unbundledImports.length > 6
        ? ` (+${bundle.unbundledImports.length - 6} more)`
        : "";
    addWarning(
      `Unbundled source estimate: detected ${bundle.unbundledImports.length} third-party import(s) (${sample}${more}) not included in local source bytes. Run with --run-wrangler or --metafile for exact bundled upload size.`
    );
  }

  if (
    Array.isArray(bundle.unresolvedRelativeImports) &&
    bundle.unresolvedRelativeImports.length > 0
  ) {
    const sample = bundle.unresolvedRelativeImports.slice(0, 4).join(", ");
    addWarning(
      `Could not resolve ${bundle.unresolvedRelativeImports.length} local relative import(s) (${sample}); bundle size may be underestimated.`
    );
  }

  if (bundle.totalGzipBytes > budget.maxGzipBytes) {
    breaches.push(
      `Gzipped bundle ${formatBytes(bundle.totalGzipBytes)} exceeds ${budget.planLabel} limit of ${formatBytes(budget.maxGzipBytes)} (${budgetPct}%).`
    );
  } else if (budgetPct >= budget.warnPct) {
    addWarning(
      `Gzipped bundle ${formatBytes(bundle.totalGzipBytes)} is at ${budgetPct}% of ${budget.planLabel} limit (warning threshold: ${budget.warnPct}%).`
    );
  }

  if (startup) {
    if (startup.totalStartupMs > budget.maxStartupMs) {
      breaches.push(
        `Startup CPU ${formatMs(startup.totalStartupMs)} exceeds Cloudflare limit of ${formatMs(budget.maxStartupMs)}.`
      );
    } else if (startup.totalStartupMs >= budget.warnStartupMs) {
      addWarning(
        `Startup CPU ${formatMs(startup.totalStartupMs)} is approaching Cloudflare limit of ${formatMs(budget.maxStartupMs)}.`
      );
    }
  }

  if (budget.maxTraps !== null && traps.length > budget.maxTraps) {
    breaches.push(
      `Detected ${traps.length} edge runtime trap(s), exceeding maxTraps=${budget.maxTraps}.`
    );
  } else if (highTraps > 0) {
    addWarning(
      `Detected ${highTraps} high-severity edge runtime trap(s) (see Edge Traps section).`
    );
  }

  const status = breaches.length > 0 ? "fail" : warnings.length > 0 ? "warn" : "pass";

  const summary = {
    status,
    gzipBytes: bundle.totalGzipBytes,
    rawBytes: bundle.totalRawBytes,
    budgetPct,
    freePct,
    paidPct,
    headroomBytes,
    polyfillGzipBytes: bundle.polyfillGzipBytes,
    polyfillSharePct:
      bundle.totalGzipBytes > 0
        ? round((bundle.polyfillGzipBytes / bundle.totalGzipBytes) * 100, 1)
        : 0,
    startupMs: startup ? startup.totalStartupMs : null,
    startupPct: startup ? startup.budgetPct : null,
    trapCount: traps.length,
    highTrapCount: highTraps,
    mediumTrapCount: mediumTraps,
    breaches,
    warnings
  };

  const recommendations = buildRecommendations({ bundle, startup, traps, budget });

  return {
    schemaVersion: SCHEMA_VERSION,
    tool: "edgebudget",
    version: TOOL_VERSION,
    generatedAt: new Date().toISOString(),
    project: {
      name: project?.name || wrangler?.name || path.basename(project?.cwd || process.cwd()),
      framework: project?.framework || bundle.framework || "cloudflare-worker",
      configPath: wrangler?.configPath || null,
      configFormat: wrangler?.configFormat || null,
      compatibilityDate: wrangler?.compatibilityDate || null,
      compatibilityFlags: wrangler?.compatibilityFlags || [],
      hasNodejsCompat: Boolean(wrangler?.hasNodejsCompat),
      bindingsCount: wrangler?.bindingsCount || 0
    },
    budget,
    summary,
    bundle,
    startup,
    traps,
    recommendations
  };
}

/**
 * End-to-end project analysis entry point.
 */
export function analyzeProject(options = {}) {
  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  const wranglerTarget = options.wranglerConfigPath || cwd;
  const wrangler = loadWranglerConfig(wranglerTarget);

  const edgebudgetTarget = options.edgebudgetConfigPath || cwd;
  const fileConfig = loadEdgebudgetConfig(edgebudgetTarget);
  const fileSettings = fileConfig.settings || {};

  const budget = resolveBudget({
    plan: options.plan,
    maxGzipBytes: options.maxGzipBytes,
    warnPct: options.warnPct,
    maxStartupMs: options.maxStartupMs,
    warnStartupMs: options.warnStartupMs,
    maxTraps: options.maxTraps,
    ignorePackages: options.ignorePackages,
    fileConfig
  });

  const metafilePath = options.metafile || fileSettings.metafile || null;
  const dirPath = options.dir || fileSettings.dir || null;
  const cpuprofilePath = options.cpuprofile || fileSettings.cpuprofile || null;
  const outdir = options.outdir || fileSettings.outdir || null;

  const configBaseDir = wrangler.configPath
    ? path.dirname(path.resolve(wrangler.configPath))
    : cwd;

  let bundle;
  if (options.runWrangler) {
    bundle = runWranglerDryRun(configBaseDir, {
      configPath: wrangler.configPath,
      ignorePackages: budget.ignorePackages
    });
  } else if (metafilePath) {
    const resolvedMeta = path.resolve(cwd, metafilePath);
    bundle = analyzeMetafile(resolvedMeta, {
      cwd,
      outdir: outdir ? path.resolve(cwd, outdir) : null,
      ignorePackages: budget.ignorePackages
    });
  } else if (dirPath) {
    const resolvedDir = path.resolve(cwd, dirPath);
    bundle = analyzeDirectory(resolvedDir, {
      projectRoot: cwd,
      ignorePackages: budget.ignorePackages
    });
  } else {
    const discovered = autoDiscoverTarget(cwd, wrangler);
    if (!discovered) {
      throw new Error(
        `No bundle target found in ${configBaseDir}. Pass --metafile <path>, --dir <path>, or --run-wrangler (or run \`edgebudget demo\`).`
      );
    }
    bundle = analyzeDirectory(discovered, {
      projectRoot: configBaseDir,
      ignorePackages: budget.ignorePackages
    });
  }

  let startup = null;
  if (cpuprofilePath) {
    const resolvedCpu = path.resolve(cwd, cpuprofilePath);
    startup = analyzeCpuProfile(resolvedCpu, {
      warnStartupMs: budget.warnStartupMs,
      maxStartupMs: budget.maxStartupMs
    });
  }

  const scanPaths = [];
  if (options.source) {
    scanPaths.push(path.resolve(cwd, options.source));
  } else {
    // Also scan src/ or worker main entry if present for accurate source-level traps
    const srcDir = path.join(configBaseDir, "src");
    if (fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory()) {
      scanPaths.push(srcDir);
    }
    if (wrangler.main) {
      const mainAbs = path.resolve(configBaseDir, wrangler.main);
      if (fs.existsSync(mainAbs)) scanPaths.push(mainAbs);
    }
  }

  const traps = scanEdgeTraps({
    cwd: configBaseDir,
    scanPaths,
    bundle,
    wrangler,
    ignorePackages: budget.ignorePackages
  });

  const detectedFramework =
    wrangler.pagesBuildOutputDir && bundle.framework === "cloudflare-worker"
      ? "cloudflare-pages"
      : bundle.framework;

  return buildReport({
    project: {
      name: wrangler.name || path.basename(cwd),
      cwd,
      framework: detectedFramework
    },
    wrangler,
    budget,
    bundle,
    startup,
    traps
  });
}
