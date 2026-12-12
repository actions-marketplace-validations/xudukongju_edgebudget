// V8 `.cpuprofile` parser & cold-start CPU attribution (for `wrangler check startup` / `--cpu-profile`).
// Computes self-time and inclusive total-time per function, URL, and npm package
// and evaluates against Cloudflare Workers' 400 ms startup CPU limit.

import fs from "node:fs";
import path from "node:path";
import { classifyInputPath } from "./bundle-analyzer.mjs";
import { round } from "./format.mjs";

const META_IDLE_NAMES = new Set(["(idle)", "(root)"]);
const META_PROGRAM_NAMES = new Set(["(program)"]);
const META_GC_NAMES = new Set(["(garbage collector)"]);

function normalizeUrl(rawUrl) {
  if (!rawUrl) return "(anonymous)";
  let url = String(rawUrl).trim();
  if (url.startsWith("file:///")) {
    url = url.slice(7);
  } else if (url.startsWith("file://")) {
    url = url.slice(7);
  }
  return url.replace(/\\/g, "/");
}

function attributeFrame(callFrame) {
  const fnName = String(callFrame?.functionName || "").trim() || "(anonymous)";
  const url = normalizeUrl(callFrame?.url || "");

  if (META_IDLE_NAMES.has(fnName) || META_PROGRAM_NAMES.has(fnName) || META_GC_NAMES.has(fnName)) {
    return {
      functionName: fnName,
      url,
      packageName: "v8 / runtime",
      category: "runtime",
      isMeta: true
    };
  }

  if (!url || url === "(anonymous)" || url.startsWith("node:internal/") || url.startsWith("v8:")) {
    return {
      functionName: fnName,
      url: url || "(native)",
      packageName: url.startsWith("node:") ? "nodejs_compat" : "v8 / runtime",
      category: url.startsWith("node:") ? "polyfill" : "runtime",
      isMeta: false
    };
  }

  const cls = classifyInputPath(url);
  return {
    functionName: fnName,
    url,
    packageName: cls.group,
    category: cls.category,
    isMeta: false
  };
}

/**
 * Analyze a V8 `.cpuprofile` file path or parsed JSON object.
 */
export function analyzeCpuProfile(profileInput, options = {}) {
  const warnStartupMs = Number(options.warnStartupMs) > 0 ? Number(options.warnStartupMs) : 250;
  const maxStartupMs = Number(options.maxStartupMs) > 0 ? Number(options.maxStartupMs) : 400;

  let profile;
  let sourcePath = null;
  if (typeof profileInput === "string") {
    sourcePath = path.resolve(profileInput);
    profile = JSON.parse(fs.readFileSync(sourcePath, "utf8"));
  } else if (profileInput && typeof profileInput === "object") {
    profile = profileInput;
  } else {
    throw new Error("Invalid .cpuprofile input: expected file path or parsed object.");
  }

  const nodes = Array.isArray(profile.nodes) ? profile.nodes : [];
  if (nodes.length === 0) {
    return {
      sourcePath,
      sampleCount: 0,
      totalStartupMs: 0,
      activeMs: 0,
      gcMs: 0,
      programMs: 0,
      idleMs: 0,
      maxStartupMs,
      warnStartupMs,
      status: "pass",
      topFunctions: [],
      topPackages: []
    };
  }

  const nodeById = new Map();
  const parentById = new Map();
  const selfUsById = new Map();
  const totalUsById = new Map();

  for (const node of nodes) {
    if (node && typeof node.id === "number") {
      nodeById.set(node.id, node);
      selfUsById.set(node.id, 0);
      totalUsById.set(node.id, 0);
    }
  }

  for (const node of nodes) {
    if (!node || typeof node.id !== "number" || !Array.isArray(node.children)) continue;
    for (const childId of node.children) {
      if (typeof childId === "number" && !parentById.has(childId) && childId !== node.id) {
        parentById.set(childId, node.id);
      }
    }
  }

  const samples = Array.isArray(profile.samples) ? profile.samples : [];
  const timeDeltas = Array.isArray(profile.timeDeltas) ? profile.timeDeltas : [];
  const spanUs =
    Number.isFinite(Number(profile.endTime)) &&
    Number.isFinite(Number(profile.startTime)) &&
    Number(profile.endTime) > Number(profile.startTime)
      ? Number(profile.endTime) - Number(profile.startTime)
      : 0;

  let idleUs = 0;
  let programUs = 0;
  let gcUs = 0;
  let activeUs = 0;
  let sampleCount = 0;

  const addSample = (nodeId, deltaUs) => {
    const node = nodeById.get(nodeId);
    if (!node || deltaUs <= 0) return;
    sampleCount += 1;
    const fnName = String(node.callFrame?.functionName || "");

    if (META_IDLE_NAMES.has(fnName)) {
      idleUs += deltaUs;
      return;
    }
    if (META_PROGRAM_NAMES.has(fnName)) {
      programUs += deltaUs;
      return;
    }
    if (META_GC_NAMES.has(fnName)) {
      gcUs += deltaUs;
    } else {
      activeUs += deltaUs;
    }

    selfUsById.set(nodeId, (selfUsById.get(nodeId) || 0) + deltaUs);

    // Walk up unique ancestor chain (cycle-safe) to accumulate inclusive total time
    const visited = new Set();
    let cur = nodeId;
    while (cur !== undefined && !visited.has(cur)) {
      visited.add(cur);
      totalUsById.set(cur, (totalUsById.get(cur) || 0) + deltaUs);
      cur = parentById.get(cur);
    }
  };

  if (samples.length > 0) {
    // Compute fallback delta if `timeDeltas` is missing or shorter than `samples`
    const knownDeltaSum = timeDeltas.reduce(
      (sum, d) => sum + (Number.isFinite(Number(d)) && Number(d) > 0 ? Number(d) : 0),
      0
    );
    const defaultDeltaUs =
      spanUs > 0
        ? spanUs / samples.length
        : knownDeltaSum > 0 && timeDeltas.length > 0
          ? knownDeltaSum / timeDeltas.length
          : 1000; // 1ms fallback sampling interval

    for (let i = 0; i < samples.length; i += 1) {
      const nodeId = samples[i];
      const rawDelta = i < timeDeltas.length ? Number(timeDeltas[i]) : defaultDeltaUs;
      const deltaUs = Number.isFinite(rawDelta) && rawDelta > 0 ? rawDelta : defaultDeltaUs;
      addSample(nodeId, deltaUs);
    }
  } else {
    // Fallback for profiles that only record per-node `hitCount`
    const totalHits = nodes.reduce((sum, n) => sum + Math.max(0, Number(n?.hitCount) || 0), 0);
    const usPerHit = totalHits > 0 && spanUs > 0 ? spanUs / totalHits : 1000;
    for (const node of nodes) {
      const hits = Math.max(0, Number(node?.hitCount) || 0);
      if (hits > 0) {
        addSample(node.id, hits * usPerHit);
      }
    }
  }

  // Cloudflare Workers startup CPU counts active JS execution + GC (not idle wait)
  const totalStartupUs = activeUs + gcUs;
  const totalStartupMs = round(totalStartupUs / 1000, 2);
  const activeMs = round(activeUs / 1000, 2);
  const gcMs = round(gcUs / 1000, 2);
  const programMs = round(programUs / 1000, 2);
  const idleMs = round(idleUs / 1000, 2);

  // Aggregate functions by (functionName, url, lineNumber) to merge identical call sites cleanly
  const fnAgg = new Map();
  const pkgAgg = new Map();

  for (const [id, node] of nodeById.entries()) {
    const selfUs = selfUsById.get(id) || 0;
    const totalUs = totalUsById.get(id) || 0;
    if (selfUs <= 0 && totalUs <= 0) continue;

    const attr = attributeFrame(node.callFrame);
    if (META_IDLE_NAMES.has(attr.functionName) || META_PROGRAM_NAMES.has(attr.functionName)) {
      continue;
    }

    const lineNumber =
      Number.isFinite(Number(node.callFrame?.lineNumber)) && Number(node.callFrame.lineNumber) >= 0
        ? Number(node.callFrame.lineNumber) + 1
        : null;

    const fnKey = `${attr.functionName}@@${attr.url}@@${lineNumber ?? ""}`;
    let fnRow = fnAgg.get(fnKey);
    if (!fnRow) {
      fnRow = {
        functionName: attr.functionName,
        url: attr.url,
        line: lineNumber,
        packageName: attr.packageName,
        category: attr.category,
        selfUs: 0,
        totalUs: 0
      };
      fnAgg.set(fnKey, fnRow);
    }
    fnRow.selfUs += selfUs;
    fnRow.totalUs = Math.max(fnRow.totalUs, totalUs);

    if (selfUs > 0) {
      let pkgRow = pkgAgg.get(attr.packageName);
      if (!pkgRow) {
        pkgRow = {
          name: attr.packageName,
          category: attr.category,
          selfUs: 0,
          functionsCount: 0
        };
        pkgAgg.set(attr.packageName, pkgRow);
      }
      pkgRow.selfUs += selfUs;
      pkgRow.functionsCount += 1;
    }
  }

  const topFunctions = Array.from(fnAgg.values())
    .sort((a, b) => b.selfUs - a.selfUs || b.totalUs - a.totalUs)
    .slice(0, 10)
    .map((f) => ({
      functionName: f.functionName,
      url: f.url,
      line: f.line,
      packageName: f.packageName,
      category: f.category,
      selfMs: round(f.selfUs / 1000, 2),
      totalMs: round(f.totalUs / 1000, 2),
      sharePct: totalStartupUs > 0 ? round((f.selfUs / totalStartupUs) * 100, 1) : 0
    }));

  const topPackages = Array.from(pkgAgg.values())
    .sort((a, b) => b.selfUs - a.selfUs)
    .slice(0, 10)
    .map((p) => ({
      name: p.name,
      category: p.category,
      selfMs: round(p.selfUs / 1000, 2),
      sharePct: totalStartupUs > 0 ? round((p.selfUs / totalStartupUs) * 100, 1) : 0,
      functionsCount: p.functionsCount
    }));

  let status = "pass";
  if (totalStartupMs > maxStartupMs) status = "fail";
  else if (totalStartupMs >= warnStartupMs) status = "warn";

  return {
    sourcePath,
    sampleCount,
    totalStartupMs,
    activeMs,
    gcMs,
    programMs,
    idleMs,
    maxStartupMs,
    warnStartupMs,
    budgetPct: maxStartupMs > 0 ? round((totalStartupMs / maxStartupMs) * 100, 1) : 0,
    status,
    topFunctions,
    topPackages
  };
}
