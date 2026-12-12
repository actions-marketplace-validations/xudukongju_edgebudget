// Diff engine (`edgebudget diff <before.json> <after.json>`) for CI PR regression gates.
// Computes gzip byte deltas, Free/Paid plan % shifts, per-package growth/shrinkage,
// startup CPU ms delta, and newly added vs fixed edge traps.

import {
  formatBytes,
  formatMs,
  formatPct,
  formatSignedBytes,
  formatSignedMs,
  formatSignedPct,
  round
} from "./format.mjs";

function trapKey(t) {
  return `${t.id}::${t.file || ""}::${t.packageName || t.title || ""}`;
}

export function diffReports(before, after, options = {}) {
  const beforeGzip = Number(before?.summary?.gzipBytes ?? before?.bundle?.totalGzipBytes ?? 0);
  const afterGzip = Number(after?.summary?.gzipBytes ?? after?.bundle?.totalGzipBytes ?? 0);
  const gzipDeltaBytes = afterGzip - beforeGzip;
  const gzipDeltaPct = beforeGzip > 0 ? round((gzipDeltaBytes / beforeGzip) * 100, 1) : 0;

  const beforeRaw = Number(before?.summary?.rawBytes ?? before?.bundle?.totalRawBytes ?? 0);
  const afterRaw = Number(after?.summary?.rawBytes ?? after?.bundle?.totalRawBytes ?? 0);
  const rawDeltaBytes = afterRaw - beforeRaw;

  const beforeFreePct = Number(before?.summary?.freePct ?? 0);
  const afterFreePct = Number(after?.summary?.freePct ?? 0);
  const freePctDelta = round(afterFreePct - beforeFreePct, 1);

  const beforePaidPct = Number(before?.summary?.paidPct ?? 0);
  const afterPaidPct = Number(after?.summary?.paidPct ?? 0);
  const paidPctDelta = round(afterPaidPct - beforePaidPct, 1);

  const beforeBudgetPct = Number(before?.summary?.budgetPct ?? beforeFreePct);
  const afterBudgetPct = Number(after?.summary?.budgetPct ?? afterFreePct);
  const budgetPctDelta = round(afterBudgetPct - beforeBudgetPct, 1);

  // Per-package delta
  const beforePkgs = new Map();
  for (const p of before?.bundle?.packages || []) {
    beforePkgs.set(p.name, p);
  }
  const afterPkgs = new Map();
  for (const p of after?.bundle?.packages || []) {
    afterPkgs.set(p.name, p);
  }

  const allPkgNames = new Set([...beforePkgs.keys(), ...afterPkgs.keys()]);
  const packageDeltas = [];

  for (const name of allPkgNames) {
    const bp = beforePkgs.get(name);
    const ap = afterPkgs.get(name);
    const bGz = Number(bp?.gzipBytes || 0);
    const aGz = Number(ap?.gzipBytes || 0);
    const delta = aGz - bGz;
    if (delta === 0) continue;
    packageDeltas.push({
      name,
      category: ap?.category || bp?.category || "package",
      beforeGzipBytes: bGz,
      afterGzipBytes: aGz,
      deltaGzipBytes: delta,
      status: !bp ? "added" : !ap ? "removed" : delta > 0 ? "grew" : "shrank"
    });
  }

  const growing = packageDeltas
    .filter((p) => p.deltaGzipBytes > 0)
    .sort((a, b) => b.deltaGzipBytes - a.deltaGzipBytes)
    .slice(0, 10);

  const shrinking = packageDeltas
    .filter((p) => p.deltaGzipBytes < 0)
    .sort((a, b) => a.deltaGzipBytes - b.deltaGzipBytes)
    .slice(0, 10);

  // Startup CPU delta
  const beforeStartup =
    typeof before?.summary?.startupMs === "number" ? before.summary.startupMs : null;
  const afterStartup =
    typeof after?.summary?.startupMs === "number" ? after.summary.startupMs : null;
  const startupDeltaMs =
    beforeStartup !== null && afterStartup !== null
      ? round(afterStartup - beforeStartup, 2)
      : null;

  // Trap delta
  const beforeTraps = Array.isArray(before?.traps) ? before.traps : [];
  const afterTraps = Array.isArray(after?.traps) ? after.traps : [];
  const beforeTrapMap = new Map(beforeTraps.map((t) => [trapKey(t), t]));
  const afterTrapMap = new Map(afterTraps.map((t) => [trapKey(t), t]));

  const addedTraps = afterTraps.filter((t) => !beforeTrapMap.has(trapKey(t)));
  const fixedTraps = beforeTraps.filter((t) => !afterTrapMap.has(trapKey(t)));

  // Optional regression gate (`--fail-on-increase <bytes>`)
  const failOnIncreaseBytes =
    typeof options.failOnIncreaseBytes === "number" && Number.isFinite(options.failOnIncreaseBytes)
      ? options.failOnIncreaseBytes
      : null;

  const breaches = [];
  if (failOnIncreaseBytes !== null && gzipDeltaBytes > failOnIncreaseBytes) {
    breaches.push(
      `Gzipped bundle grew by ${formatSignedBytes(gzipDeltaBytes)}, exceeding --fail-on-increase limit of ${formatBytes(failOnIncreaseBytes)}.`
    );
  }

  const status =
    breaches.length > 0
      ? "fail"
      : gzipDeltaBytes > 0 || addedTraps.length > 0
        ? "warn"
        : "pass";

  return {
    tool: "edgebudget",
    type: "diff",
    status,
    plan: after?.budget?.plan || before?.budget?.plan || "free",
    summary: {
      beforeGzipBytes: beforeGzip,
      afterGzipBytes: afterGzip,
      gzipDeltaBytes,
      gzipDeltaPct,
      beforeRawBytes: beforeRaw,
      afterRawBytes: afterRaw,
      rawDeltaBytes,
      beforeFreePct,
      afterFreePct,
      freePctDelta,
      beforePaidPct,
      afterPaidPct,
      paidPctDelta,
      beforeBudgetPct,
      afterBudgetPct,
      budgetPctDelta,
      beforeStartupMs: beforeStartup,
      afterStartupMs: afterStartup,
      startupDeltaMs,
      beforeTrapCount: beforeTraps.length,
      afterTrapCount: afterTraps.length,
      addedTrapCount: addedTraps.length,
      fixedTrapCount: fixedTraps.length
    },
    growing,
    shrinking,
    addedTraps,
    fixedTraps,
    failOnIncreaseBytes,
    breaches
  };
}

export function renderDiffTerminal(diff, options = {}) {
  const useColor = options.color !== false && !process.env.NO_COLOR;
  const c = (code, text) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : String(text));
  const bold = (t) => c("1", t);
  const dim = (t) => c("2", t);
  const red = (t) => c("31", t);
  const green = (t) => c("32", t);
  const yellow = (t) => c("33", t);

  const s = diff.summary;
  const statusStr =
    diff.status === "fail"
      ? red("FAIL")
      : diff.status === "warn"
        ? yellow("WARN")
        : green("PASS");

  const deltaColor = s.gzipDeltaBytes > 0 ? red : s.gzipDeltaBytes < 0 ? green : dim;
  const lines = [
    `${bold("edgebudget diff")}  [${statusStr}]  plan=${diff.plan}`,
    "",
    `  Gzipped Bundle : ${formatBytes(s.beforeGzipBytes)} -> ${formatBytes(s.afterGzipBytes)}  (${deltaColor(`${formatSignedBytes(s.gzipDeltaBytes)}, ${formatSignedPct(s.gzipDeltaPct)}`)})`,
    `  Free 3 MiB Cap : ${formatPct(s.beforeFreePct)} -> ${formatPct(s.afterFreePct)}  (${formatSignedPct(s.freePctDelta)})`,
    `  Paid 10 MiB Cap: ${formatPct(s.beforePaidPct)} -> ${formatPct(s.afterPaidPct)}  (${formatSignedPct(s.paidPctDelta)})`
  ];

  if (s.startupDeltaMs !== null) {
    const stColor = s.startupDeltaMs > 0 ? red : s.startupDeltaMs < 0 ? green : dim;
    lines.push(
      `  Startup CPU    : ${formatMs(s.beforeStartupMs)} -> ${formatMs(s.afterStartupMs)}  (${stColor(formatSignedMs(s.startupDeltaMs))})`
    );
  }

  lines.push(
    `  Edge Traps     : ${s.beforeTrapCount} -> ${s.afterTrapCount}  (+${s.addedTrapCount} added, -${s.fixedTrapCount} fixed)`
  );

  if (diff.growing.length > 0) {
    lines.push("", bold("  Top Growing Packages (gzip)"));
    for (const p of diff.growing.slice(0, 6)) {
      lines.push(
        `    ${red(formatSignedBytes(p.deltaGzipBytes).padStart(11))}  ${p.name}  ${dim(`(${formatBytes(p.beforeGzipBytes)} -> ${formatBytes(p.afterGzipBytes)}, ${p.status})`)}`
      );
    }
  }

  if (diff.shrinking.length > 0) {
    lines.push("", bold("  Top Shrinking Packages (gzip)"));
    for (const p of diff.shrinking.slice(0, 6)) {
      lines.push(
        `    ${green(formatSignedBytes(p.deltaGzipBytes).padStart(11))}  ${p.name}  ${dim(`(${formatBytes(p.beforeGzipBytes)} -> ${formatBytes(p.afterGzipBytes)}, ${p.status})`)}`
      );
    }
  }

  if (diff.addedTraps.length > 0) {
    lines.push("", bold("  Newly Added Edge Traps"));
    for (const t of diff.addedTraps) {
      lines.push(`    ${red("+")} [${t.id}/${t.severity}] ${t.title} (${t.file}${t.line ? `:${t.line}` : ""})`);
    }
  }

  if (diff.fixedTraps.length > 0) {
    lines.push("", bold("  Fixed Edge Traps"));
    for (const t of diff.fixedTraps) {
      lines.push(`    ${green("-")} [${t.id}/${t.severity}] ${t.title} (${t.file}${t.line ? `:${t.line}` : ""})`);
    }
  }

  if (diff.breaches.length > 0) {
    lines.push("", red(bold("  Gate Breaches")));
    for (const b of diff.breaches) {
      lines.push(`    - ${red(b)}`);
    }
  }

  return lines.join("\n");
}

export function renderDiffMarkdown(diff) {
  const s = diff.summary;
  const lines = [
    `## edgebudget diff — ${diff.status.toUpperCase()}`,
    "",
    "| Metric | Before | After | Delta |",
    "| --- | ---: | ---: | ---: |",
    `| Gzipped Bundle (level 9) | ${formatBytes(s.beforeGzipBytes)} | ${formatBytes(s.afterGzipBytes)} | **${formatSignedBytes(s.gzipDeltaBytes)}** (${formatSignedPct(s.gzipDeltaPct)}) |`,
    `| Raw Bundle | ${formatBytes(s.beforeRawBytes)} | ${formatBytes(s.afterRawBytes)} | ${formatSignedBytes(s.rawDeltaBytes)} |`,
    `| Free Plan (3 MiB Cap) | ${formatPct(s.beforeFreePct)} | ${formatPct(s.afterFreePct)} | ${formatSignedPct(s.freePctDelta)} |`,
    `| Paid Plan (10 MiB Cap) | ${formatPct(s.beforePaidPct)} | ${formatPct(s.afterPaidPct)} | ${formatSignedPct(s.paidPctDelta)} |`
  ];

  if (s.startupDeltaMs !== null) {
    lines.push(
      `| Startup CPU | ${formatMs(s.beforeStartupMs)} | ${formatMs(s.afterStartupMs)} | ${formatSignedMs(s.startupDeltaMs)} |`
    );
  }

  lines.push(
    `| Edge Traps | ${s.beforeTrapCount} | ${s.afterTrapCount} | +${s.addedTrapCount} / -${s.fixedTrapCount} |`
  );

  if (diff.growing.length > 0) {
    lines.push("", "### Top Growing Packages", "", "| Package | Status | Before (gzip) | After (gzip) | Delta |", "| --- | --- | ---: | ---: | ---: |");
    for (const p of diff.growing.slice(0, 8)) {
      lines.push(
        `| \`${p.name}\` | ${p.status} | ${formatBytes(p.beforeGzipBytes)} | ${formatBytes(p.afterGzipBytes)} | **${formatSignedBytes(p.deltaGzipBytes)}** |`
      );
    }
  }

  if (diff.shrinking.length > 0) {
    lines.push("", "### Top Shrinking Packages", "", "| Package | Status | Before (gzip) | After (gzip) | Delta |", "| --- | --- | ---: | ---: | ---: |");
    for (const p of diff.shrinking.slice(0, 8)) {
      lines.push(
        `| \`${p.name}\` | ${p.status} | ${formatBytes(p.beforeGzipBytes)} | ${formatBytes(p.afterGzipBytes)} | ${formatSignedBytes(p.deltaGzipBytes)} |`
      );
    }
  }

  if (diff.addedTraps.length > 0) {
    lines.push("", "### Newly Added Edge Traps", "");
    for (const t of diff.addedTraps) {
      lines.push(`- **${t.id}** (${t.severity}): ${t.title} — \`${t.file}${t.line ? `:${t.line}` : ""}\``);
    }
  }

  if (diff.fixedTraps.length > 0) {
    lines.push("", "### Fixed Edge Traps", "");
    for (const t of diff.fixedTraps) {
      lines.push(`- **${t.id}** (${t.severity}): ${t.title} — \`${t.file}${t.line ? `:${t.line}` : ""}\``);
    }
  }

  if (diff.breaches.length > 0) {
    lines.push("", "### Gate Breaches", "");
    for (const b of diff.breaches) {
      lines.push(`- ${b}`);
    }
  }

  return lines.join("\n");
}
