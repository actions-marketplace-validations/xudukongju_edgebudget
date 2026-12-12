// Clean ANSI-aware terminal renderer for edgebudget reports.

import {
  formatBytes,
  formatMs,
  formatPct,
  formatSignedBytes
} from "./format.mjs";

function makeBar(pct, width = 26) {
  const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
  const filled = Math.round((clamped / 100) * width);
  return `[${"#".repeat(filled)}${"-".repeat(Math.max(0, width - filled))}]`;
}

export function renderTerminal(report, options = {}) {
  const useColor = options.color !== false && !process.env.NO_COLOR;
  const c = (code, text) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : String(text));
  const bold = (t) => c("1", t);
  const dim = (t) => c("2", t);
  const red = (t) => c("31", t);
  const green = (t) => c("32", t);
  const yellow = (t) => c("33", t);
  const cyan = (t) => c("36", t);

  const s = report.summary;
  const b = report.budget;
  const statusTag =
    s.status === "fail"
      ? red(bold("FAIL"))
      : s.status === "warn"
        ? yellow(bold("WARN"))
        : green(bold("PASS"));

  const pctColor =
    s.budgetPct > 100 ? red : s.budgetPct >= b.warnPct ? yellow : green;

  const gzipBadge = report.bundle.gzipMeasured ? "level-9 gzip" : "est. gzip";
  const lines = [
    `${bold("edgebudget")} ${dim(`v${report.version}`)}  ${bold(report.project.name)}  [${statusTag}]`,
    dim(
      `  Framework: ${report.project.framework} | Plan: ${b.planLabel} (${formatBytes(b.maxGzipBytes)}) | Mode: ${report.bundle.mode}`
    ),
    "",
    `  Gzipped Bundle : ${bold(formatBytes(s.gzipBytes))} ${dim(`(${gzipBadge}, raw ${formatBytes(s.rawBytes)})`)}`,
    `  Budget Meter   : ${pctColor(makeBar(s.budgetPct))} ${pctColor(bold(formatPct(s.budgetPct)))}  ${dim(s.headroomBytes >= 0 ? `(${formatBytes(s.headroomBytes)} headroom)` : `(${formatSignedBytes(-s.headroomBytes)} over cap)`)}`,
    `  Plan Tiers     : Free 3 MiB = ${formatPct(s.freePct)} | Paid 10 MiB = ${formatPct(s.paidPct)}`,
    `  Polyfills      : ${formatBytes(s.polyfillGzipBytes)} ${dim(`(${formatPct(s.polyfillSharePct)} of gzipped bundle)`)}`
  ];

  if (report.startup) {
    const st = report.startup;
    const stColor =
      st.status === "fail" ? red : st.status === "warn" ? yellow : green;
    lines.push(
      `  Startup CPU    : ${stColor(bold(formatMs(st.totalStartupMs)))} / ${formatMs(b.maxStartupMs)}  ${dim(`(active ${formatMs(st.activeMs)}, gc ${formatMs(st.gcMs)}, idle ${formatMs(st.idleMs)})`)}`
    );
  }

  lines.push(
    `  Edge Traps     : ${s.highTrapCount > 0 ? red(String(s.trapCount)) : s.trapCount > 0 ? yellow(String(s.trapCount)) : green("0")} total ${dim(`(${s.highTrapCount} high, ${s.mediumTrapCount} medium)`)}`
  );

  // Top Bundle Contributors
  const topPkgs = (report.bundle.packages || []).slice(0, 8);
  if (topPkgs.length > 0) {
    lines.push("", bold("  Top Bundle Contributors (gzipped)"));
    lines.push(
      dim(
        `  ${"Package / Chunk".padEnd(32)} ${"Category".padEnd(10)} ${"Gzip".padStart(11)} ${"Raw".padStart(11)} ${"Share".padStart(7)}`
      )
    );
    for (const pkg of topPkgs) {
      const name = pkg.name.length > 31 ? `${pkg.name.slice(0, 28)}...` : pkg.name;
      const cat = pkg.category.padEnd(10);
      lines.push(
        `  ${name.padEnd(32)} ${dim(cat)} ${cyan(formatBytes(pkg.gzipBytes).padStart(11))} ${dim(formatBytes(pkg.rawBytes).padStart(11))} ${formatPct(pkg.gzipSharePct).padStart(7)}`
      );
    }
  }

  // Startup CPU Top Offenders
  if (report.startup && report.startup.topFunctions.length > 0) {
    lines.push("", bold("  Cold-Start CPU Hotspots (.cpuprofile)"));
    lines.push(
      dim(
        `  ${"Function".padEnd(26)} ${"Package".padEnd(24)} ${"Self".padStart(9)} ${"Total".padStart(9)} ${"Share".padStart(7)}`
      )
    );
    for (const fn of report.startup.topFunctions.slice(0, 8)) {
      const fnName =
        fn.functionName.length > 25 ? `${fn.functionName.slice(0, 22)}...` : fn.functionName;
      const pkgName =
        fn.packageName.length > 23 ? `${fn.packageName.slice(0, 20)}...` : fn.packageName;
      lines.push(
        `  ${fnName.padEnd(26)} ${dim(pkgName.padEnd(24))} ${yellow(formatMs(fn.selfMs).padStart(9))} ${dim(formatMs(fn.totalMs).padStart(9))} ${formatPct(fn.sharePct).padStart(7)}`
      );
    }
  }

  // Edge Runtime Traps
  if (report.traps.length > 0) {
    lines.push("", bold("  Edge Runtime Traps"));
    for (const t of report.traps) {
      const sev =
        t.severity === "high" ? red("HIGH") : yellow("MED ");
      const loc = t.line ? `${t.file}:${t.line}` : t.file;
      lines.push(`  [${t.id}] ${sev} ${bold(t.title)} ${dim(`(${loc})`)}`);
      lines.push(`         ${t.message}`);
      lines.push(`         ${dim(`Fix: ${t.fix}`)}`);
    }
  }

  // Priority Recommendations
  if (report.recommendations.length > 0) {
    lines.push("", bold("  Recommended Actions"));
    for (const r of report.recommendations) {
      const prio = r.priority === "P0" ? red(r.priority) : yellow(r.priority);
      lines.push(`  [${prio}] ${bold(r.title)}`);
      lines.push(`       ${dim(r.detail)}`);
    }
  }

  if (s.warnings && s.warnings.length > 0) {
    lines.push("", yellow(bold("  Warnings")));
    for (const msg of s.warnings) {
      lines.push(`  - ${yellow(msg)}`);
    }
  }

  if (s.breaches.length > 0) {
    lines.push("", red(bold("  Budget Breaches")));
    for (const msg of s.breaches) {
      lines.push(`  - ${red(msg)}`);
    }
  }

  return lines.join("\n");
}
