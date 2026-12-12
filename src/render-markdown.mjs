// GitHub PR comment & $GITHUB_STEP_SUMMARY Markdown renderer with sanitized Mermaid pie chart.

import {
  formatBytes,
  formatMs,
  formatPct,
  formatSignedBytes,
  sanitizeMermaidLabel
} from "./format.mjs";

function escapeMdCell(text) {
  return String(text ?? "")
    .replace(/\|/g, "\\|")
    .replace(/`/g, "'")
    .replace(/\r?\n/g, " ")
    .trim();
}

export function renderMarkdown(report) {
  const s = report.summary;
  const b = report.budget;
  const statusLabel = s.status.toUpperCase();
  const headroomLabel =
    s.headroomBytes >= 0
      ? `${formatBytes(s.headroomBytes)} remaining`
      : `${formatSignedBytes(-s.headroomBytes)} over cap`;

  const lines = [
    `## edgebudget — ${escapeMdCell(report.project.name)} (${statusLabel})`,
    "",
    "| Metric | Value | Limit / Context |",
    "| --- | ---: | --- |",
    `| **Gzipped Bundle (${report.bundle.gzipMeasured ? "level 9" : "est."})** | **${formatBytes(s.gzipBytes)}** | ${formatBytes(b.maxGzipBytes)} (${b.planLabel}, **${formatPct(s.budgetPct)}**, ${headroomLabel}) |`,
    `| Raw Bundle | ${formatBytes(s.rawBytes)} | Compression ratio ${report.bundle.compressionRatio} |`,
    `| Cloudflare Tiers | Free: **${formatPct(s.freePct)}** | Paid: **${formatPct(s.paidPct)}** (3 MiB / 10 MiB caps) |`,
    `| Polyfills (\`nodejs_compat\`) | ${formatBytes(s.polyfillGzipBytes)} | ${formatPct(s.polyfillSharePct)} of gzipped bundle |`
  ];

  if (report.startup) {
    lines.push(
      `| **Startup CPU (\`.cpuprofile\`)** | **${formatMs(report.startup.totalStartupMs)}** | ${formatMs(b.maxStartupMs)} cap (${formatPct(report.startup.budgetPct)}, active ${formatMs(report.startup.activeMs)}, GC ${formatMs(report.startup.gcMs)}) |`
    );
  }

  lines.push(
    `| Edge Runtime Traps | ${s.trapCount} | ${s.highTrapCount} high, ${s.mediumTrapCount} medium |`
  );

  // Top Packages table
  const topPkgs = (report.bundle.packages || []).slice(0, 10);
  if (topPkgs.length > 0) {
    lines.push(
      "",
      "### Top Bundle Contributors",
      "",
      "| Package / Chunk | Category | Gzipped | Raw | Share |",
      "| --- | --- | ---: | ---: | ---: |"
    );
    for (const pkg of topPkgs) {
      lines.push(
        `| \`${escapeMdCell(pkg.name)}\` | ${escapeMdCell(pkg.category)} | **${formatBytes(pkg.gzipBytes)}** | ${formatBytes(pkg.rawBytes)} | ${formatPct(pkg.gzipSharePct)} |`
      );
    }
  }

  // Strictly sanitized Mermaid pie chart (top 6 + Other)
  if (topPkgs.length >= 2 && s.gzipBytes > 0) {
    const slices = topPkgs.slice(0, 6);
    const shownBytes = slices.reduce((sum, p) => sum + p.gzipBytes, 0);
    const otherBytes = Math.max(0, s.gzipBytes - shownBytes);

    lines.push("", "```mermaid", "pie showData", "    title Gzipped Bundle Breakdown (KiB)");
    for (const pkg of slices) {
      const label = sanitizeMermaidLabel(pkg.name, 30);
      const kib = Math.max(0.1, Math.round((pkg.gzipBytes / 1024) * 10) / 10);
      lines.push(`    "${label}" : ${kib}`);
    }
    if (otherBytes >= 512) {
      const otherKib = Math.round((otherBytes / 1024) * 10) / 10;
      lines.push(`    "Other" : ${otherKib}`);
    }
    lines.push("```");
  }

  // Cold-start CPU hotspots
  if (report.startup && report.startup.topFunctions.length > 0) {
    lines.push(
      "",
      "### Cold-Start CPU Hotspots",
      "",
      "| Function | Package | Self CPU | Total CPU | Share |",
      "| --- | --- | ---: | ---: | ---: |"
    );
    for (const fn of report.startup.topFunctions.slice(0, 10)) {
      lines.push(
        `| \`${escapeMdCell(fn.functionName)}\` | \`${escapeMdCell(fn.packageName)}\` | **${formatMs(fn.selfMs)}** | ${formatMs(fn.totalMs)} | ${formatPct(fn.sharePct)} |`
      );
    }
  }

  // Edge Runtime Traps
  if (report.traps.length > 0) {
    lines.push(
      "",
      "### Edge Runtime Traps",
      "",
      "| Rule | Severity | Location | Finding & Fix |",
      "| --- | --- | --- | --- |"
    );
    for (const t of report.traps) {
      const loc = t.line ? `${t.file}:${t.line}` : t.file;
      lines.push(
        `| \`${escapeMdCell(t.id)}\` | **${escapeMdCell(t.severity.toUpperCase())}** | \`${escapeMdCell(loc)}\` | ${escapeMdCell(t.title)} — ${escapeMdCell(t.fix)} |`
      );
    }
  }

  if (s.warnings && s.warnings.length > 0) {
    lines.push("", "### Warnings", "");
    for (const msg of s.warnings) {
      lines.push(`- ${escapeMdCell(msg)}`);
    }
  }

  if (s.breaches.length > 0) {
    lines.push("", "### Budget Gate Breaches", "");
    for (const msg of s.breaches) {
      lines.push(`- ${escapeMdCell(msg)}`);
    }
  }

  return lines.join("\n");
}
