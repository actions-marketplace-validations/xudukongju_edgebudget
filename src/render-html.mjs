// Offline single-file interactive HTML report renderer.
// Design: light editorial paper canvas, crisp typography, single restrained accent (#C2410C),
// generous whitespace, interactive SVG squarified treemap, dual Free/Paid budget meter,
// cold-start Top-10 CPU chart, edge trap cards, ZERO UI emojis, ZERO innerHTML XSS.

import {
  escapeHtml,
  formatBytes,
  formatMs,
  formatPct,
  formatSignedBytes,
  safeJsonForScript
} from "./format.mjs";

const CATEGORY_COLORS = Object.freeze({
  package: { fill: "#3B5B7C", light: "#EAF0F6", ink: "#1F364D", label: "Packages" },
  wasm: { fill: "#C2410C", light: "#FDF0EB", ink: "#7C2D12", label: "WASM / Fonts" },
  polyfill: { fill: "#B47B2B", light: "#FBF4E6", ink: "#6B4713", label: "Polyfills" },
  app: { fill: "#3F7358", light: "#EBF4EF", ink: "#224634", label: "App Code" },
  asset: { fill: "#71717A", light: "#F2F2F0", ink: "#3F3F46", label: "Assets" }
});

/**
 * Squarified treemap layout (Bruls, Huizing, van Wijk) producing clean low-aspect-ratio rects.
 */
export function layoutSquarifiedTreemap(items, x, y, width, height) {
  const valid = items
    .filter((item) => Number(item.value) > 0)
    .sort((a, b) => b.value - a.value);
  if (valid.length === 0 || width <= 0 || height <= 0) return [];

  const totalValue = valid.reduce((sum, i) => sum + i.value, 0);
  const totalArea = width * height;
  const scaled = valid.map((item) => ({
    ...item,
    area: (item.value / totalValue) * totalArea
  }));

  const rects = [];
  let rx = x;
  let ry = y;
  let rw = width;
  let rh = height;
  let remaining = scaled.slice();

  const worstAspect = (row, sideLength) => {
    if (row.length === 0 || sideLength <= 0) return Infinity;
    const sum = row.reduce((s, r) => s + r.area, 0);
    let maxA = 0;
    let minA = Infinity;
    for (const r of row) {
      if (r.area > maxA) maxA = r.area;
      if (r.area < minA) minA = r.area;
    }
    if (minA <= 0) return Infinity;
    const s2 = sideLength * sideLength;
    const sum2 = sum * sum;
    return Math.max((s2 * maxA) / sum2, sum2 / (s2 * minA));
  };

  const commitRow = (row) => {
    const rowArea = row.reduce((s, r) => s + r.area, 0);
    if (rw >= rh) {
      const colWidth = rh > 0 ? rowArea / rh : 0;
      let cy = ry;
      for (const item of row) {
        const h = colWidth > 0 ? item.area / colWidth : 0;
        rects.push({ item, x: rx, y: cy, width: colWidth, height: h });
        cy += h;
      }
      rx += colWidth;
      rw = Math.max(0, rw - colWidth);
    } else {
      const rowHeight = rw > 0 ? rowArea / rw : 0;
      let cx = rx;
      for (const item of row) {
        const w = rowHeight > 0 ? item.area / rowHeight : 0;
        rects.push({ item, x: cx, y: ry, width: w, height: rowHeight });
        cx += w;
      }
      ry += rowHeight;
      rh = Math.max(0, rh - rowHeight);
    }
  };

  while (remaining.length > 0) {
    const shortSide = Math.min(rw, rh);
    const row = [remaining.shift()];
    let currentWorst = worstAspect(row, shortSide);

    while (remaining.length > 0) {
      const candidate = [...row, remaining[0]];
      const nextWorst = worstAspect(candidate, shortSide);
      if (nextWorst <= currentWorst) {
        row.push(remaining.shift());
        currentWorst = nextWorst;
      } else {
        break;
      }
    }
    commitRow(row);
  }

  return rects;
}

function renderInlineCode(text) {
  const parts = String(text ?? "").split(/`([^`]+)`/g);
  return parts
    .map((part, idx) =>
      idx % 2 === 1
        ? `<code class="inline-code">${escapeHtml(part)}</code>`
        : escapeHtml(part)
    )
    .join("");
}

function renderStaticTreemapSvg(packages, freeMaxBytes, paidMaxBytes) {
  const W = 920;
  const H = 360;
  const items = packages.slice(0, 24).map((p, idx) => ({
    id: idx,
    name: p.name,
    category: p.category || "package",
    rawBytes: p.rawBytes,
    gzipBytes: p.gzipBytes,
    gzipSharePct: p.gzipSharePct,
    compressionRatio: p.compressionRatio,
    value: Math.max(1, p.gzipBytes)
  }));

  const rects = layoutSquarifiedTreemap(items, 0, 0, W, H);
  const defs = [];
  const tiles = rects
    .map((r) => {
      const palette = CATEGORY_COLORS[r.item.category] || CATEGORY_COLORS.package;
      const pad = 2.5;
      const tx = r.x + pad;
      const ty = r.y + pad;
      const tw = Math.max(0, r.width - pad * 2);
      const th = Math.max(0, r.height - pad * 2);
      if (tw < 2 || th < 2) return "";

      const clipId = `tm-clip-${r.item.id}`;
      defs.push(
        `<clipPath id="${clipId}"><rect x="${(tx + 4).toFixed(1)}" y="${(ty + 4).toFixed(1)}" width="${Math.max(0, tw - 8).toFixed(1)}" height="${Math.max(0, th - 8).toFixed(1)}" rx="4"/></clipPath>`
      );

      const canShowTitle = tw >= 76 && th >= 38;
      const maxChars = Math.max(5, Math.floor((tw - 24) / 7.8));
      const label =
        r.item.name.length > maxChars
          ? `${r.item.name.slice(0, maxChars - 1)}…`
          : r.item.name;

      const sizeOnly = formatBytes(r.item.gzipBytes);
      const sizeWithPct = `${sizeOnly} · ${r.item.gzipSharePct.toFixed(1)}%`;
      let subLabel = "";
      if (th >= 58) {
        if (tw >= 146) subLabel = sizeWithPct;
        else if (tw >= 88) subLabel = sizeOnly;
      }

      const freePct = ((r.item.gzipBytes / freeMaxBytes) * 100).toFixed(1);
      const paidPct = ((r.item.gzipBytes / paidMaxBytes) * 100).toFixed(1);

      return `<g class="tm-tile" tabindex="0" role="button" data-idx="${r.item.id}" data-category="${escapeHtml(r.item.category)}" aria-label="${escapeHtml(r.item.name)} ${escapeHtml(sizeOnly)} gzipped (${freePct}% Free, ${paidPct}% Paid)">
        <rect x="${tx.toFixed(1)}" y="${ty.toFixed(1)}" width="${tw.toFixed(1)}" height="${th.toFixed(1)}" rx="6" fill="${palette.fill}" fill-opacity="0.92" stroke="#FAF8F5" stroke-width="1.5"/>
        <g clip-path="url(#${clipId})">
          ${
            canShowTitle
              ? `<text x="${(tx + 11).toFixed(1)}" y="${(ty + 23).toFixed(1)}" class="tm-label">${escapeHtml(label)}</text>`
              : ""
          }
          ${
            subLabel
              ? `<text x="${(tx + 11).toFixed(1)}" y="${(ty + 41).toFixed(1)}" class="tm-size">${escapeHtml(subLabel)}</text>`
              : ""
          }
        </g>
      </g>`;
    })
    .join("\n");

  return `<svg id="treemap-svg" viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Bundle gzipped size treemap"><defs>${defs.join("")}</defs>${tiles}</svg>`;
}

export function renderHtml(report) {
  const s = report.summary;
  const b = report.budget;
  const statusClass =
    s.status === "fail" ? "status-fail" : s.status === "warn" ? "status-warn" : "status-pass";
  const statusText =
    s.status === "fail"
      ? `OVER BUDGET · ${formatPct(s.budgetPct)}`
      : s.status === "warn"
        ? `WARNING · ${formatPct(s.budgetPct)}`
        : `WITHIN BUDGET · ${formatPct(s.budgetPct)}`;

  // Dual-scale meter calculation (scaled against Paid 10 MiB cap or actual size if larger)
  const scaleMax = Math.max(b.paidMaxGzipBytes, s.gzipBytes * 1.05);
  const bundleBarPct = Math.min(100, (s.gzipBytes / scaleMax) * 100).toFixed(2);
  const freeMarkerPct = ((b.freeMaxGzipBytes / scaleMax) * 100).toFixed(2);
  const paidMarkerPct = ((b.paidMaxGzipBytes / scaleMax) * 100).toFixed(2);

  const initialPackage = (report.bundle.packages || [])[0] || null;
  const startupFns = report.startup?.topFunctions || [];
  const maxFnTotal = startupFns.reduce((m, f) => Math.max(m, f.totalMs || f.selfMs), 1);

  const clientPayload = {
    plan: b.plan,
    maxGzipBytes: b.maxGzipBytes,
    freeMaxGzipBytes: b.freeMaxGzipBytes,
    paidMaxGzipBytes: b.paidMaxGzipBytes,
    totalGzipBytes: s.gzipBytes,
    packages: (report.bundle.packages || []).slice(0, 24).map((p, idx) => ({
      id: idx,
      name: p.name,
      category: p.category || "package",
      rawBytes: p.rawBytes,
      gzipBytes: p.gzipBytes,
      gzipSharePct: p.gzipSharePct,
      compressionRatio: p.compressionRatio,
      filesCount: p.filesCount || 1
    }))
  };

  const treemapSvg = renderStaticTreemapSvg(
    report.bundle.packages || [],
    b.freeMaxGzipBytes,
    b.paidMaxGzipBytes
  );

  const startupRowsHtml =
    startupFns.length > 0
      ? startupFns
          .slice(0, 10)
          .map((fn) => {
            const totalW = Math.min(100, (fn.totalMs / maxFnTotal) * 100).toFixed(1);
            const selfW = Math.min(100, (fn.selfMs / maxFnTotal) * 100).toFixed(1);
            return `<div class="bar-row">
              <div class="bar-meta">
                <span class="bar-fn">${escapeHtml(fn.functionName)}</span>
                <span class="bar-pkg">${escapeHtml(fn.packageName)}</span>
              </div>
              <div class="bar-track" aria-hidden="true">
                <div class="bar-total" style="width:${totalW}%"></div>
                <div class="bar-self" style="width:${selfW}%"></div>
              </div>
              <div class="bar-val">${escapeHtml(formatMs(fn.selfMs))} <span class="muted">(${escapeHtml(formatMs(fn.totalMs))})</span></div>
            </div>`;
          })
          .join("\n")
      : `<p class="empty-note">No <code>.cpuprofile</code> supplied. Run <code>wrangler check startup</code> and pass <code>--cpuprofile worker-startup.cpuprofile</code> to attribute cold-start CPU against Cloudflare's 400 ms limit.</p>`;

  const trapsHtml =
    report.traps.length > 0
      ? report.traps
          .map((t) => {
            const sevClass = t.severity === "high" ? "sev-high" : "sev-med";
            const loc = t.line ? `${t.file}:${t.line}` : t.file;
            return `<article class="trap-card">
              <div class="trap-head">
                <span class="rule-pill">${escapeHtml(t.id)}</span>
                <span class="sev-pill ${sevClass}">${escapeHtml(t.severity.toUpperCase())}</span>
                <h3 class="trap-title">${renderInlineCode(t.title)}</h3>
                <code class="trap-loc">${escapeHtml(loc)}</code>
              </div>
              <p class="trap-msg">${renderInlineCode(t.message)}</p>
              <p class="trap-fix"><strong>Fix:</strong> ${renderInlineCode(t.fix)}</p>
            </article>`;
          })
          .join("\n")
      : `<p class="empty-note">No static edge runtime traps detected across scanned sources and bundle outputs.</p>`;

  const topTableRows = (report.bundle.packages || [])
    .slice(0, 12)
    .map((p) => {
      const cat = CATEGORY_COLORS[p.category] || CATEGORY_COLORS.package;
      const freeShare = ((p.gzipBytes / b.freeMaxGzipBytes) * 100).toFixed(1);
      return `<tr>
        <td class="mono">${escapeHtml(p.name)}</td>
        <td><span class="cat-dot" style="background:${cat.fill}"></span>${escapeHtml(cat.label)}</td>
        <td class="num strong">${escapeHtml(formatBytes(p.gzipBytes))}</td>
        <td class="num muted">${escapeHtml(formatBytes(p.rawBytes))}</td>
        <td class="num">${escapeHtml(formatPct(p.gzipSharePct))}</td>
        <td class="num muted">${freeShare}%</td>
      </tr>`;
    })
    .join("\n");

  const warningsSectionHtml =
    Array.isArray(s.warnings) && s.warnings.length > 0
      ? `<section class="section warn-section" aria-label="Analysis warnings">
      <div class="section-head" style="margin-bottom:10px">
        <div>
          <h2 class="section-title">Analysis Warnings</h2>
          <p class="section-sub">Signals that affect measurement accuracy or Cloudflare deployment safety.</p>
        </div>
      </div>
      <ul class="warn-list">
        ${s.warnings.map((w) => `<li>${renderInlineCode(w)}</li>`).join("\n")}
      </ul>
    </section>`
      : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>edgebudget — ${escapeHtml(report.project.name)}</title>
<style>
  :root {
    --bg: #FAF8F5;
    --surface: #FFFFFF;
    --surface-subtle: #F4F1EB;
    --border: #E6E1D8;
    --ink: #18181B;
    --ink-2: #52525B;
    --ink-3: #71717A;
    --accent: #C2410C;
    --accent-soft: #FDF0EB;
    --pass: #2F6F4E;
    --pass-soft: #EBF5EF;
    --warn: #A16207;
    --warn-soft: #FEF8E7;
    --fail: #B91C1C;
    --fail-soft: #FEECEB;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--ink);
    font-family: var(--sans);
    font-size: 14px;
    line-height: 1.55;
    -webkit-font-smoothing: antialiased;
  }
  .page {
    max-width: 1120px;
    margin: 0 auto;
    padding: 40px 28px 64px;
  }
  .header {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    justify-content: space-between;
    gap: 16px;
    padding-bottom: 24px;
    border-bottom: 1px solid var(--border);
  }
  .brand {
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--accent);
    margin: 0 0 6px;
  }
  .title {
    font-size: 28px;
    font-weight: 650;
    letter-spacing: -0.025em;
    margin: 0;
    line-height: 1.15;
  }
  .meta-line {
    margin: 6px 0 0;
    color: var(--ink-2);
    font-size: 13px;
  }
  .header-right {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    padding: 5px 12px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.02em;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--ink-2);
  }
  .status-fail { background: var(--fail-soft); color: var(--fail); border-color: #F6C6C3; }
  .status-warn { background: var(--warn-soft); color: var(--warn); border-color: #F3DFA8; }
  .status-pass { background: var(--pass-soft); color: var(--pass); border-color: #BFE0CD; }

  /* KPI Strip */
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 16px;
    margin-top: 28px;
  }
  .kpi {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 18px 20px;
  }
  .kpi-label {
    font-size: 12px;
    color: var(--ink-3);
    text-transform: uppercase;
    letter-spacing: 0.05em;
    font-weight: 600;
  }
  .kpi-value {
    margin-top: 6px;
    font-size: 24px;
    font-weight: 650;
    letter-spacing: -0.02em;
    font-variant-numeric: tabular-nums;
  }
  .kpi-sub {
    margin-top: 4px;
    font-size: 12px;
    color: var(--ink-2);
  }
  .kpi-danger { color: var(--fail); }

  /* Sections */
  .section {
    margin-top: 32px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 24px 26px;
  }
  .section-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 18px;
  }
  .section-title {
    font-size: 17px;
    font-weight: 650;
    letter-spacing: -0.015em;
    margin: 0;
  }
  .section-sub {
    font-size: 13px;
    color: var(--ink-3);
    margin: 2px 0 0;
  }

  /* Budget Meter */
  .meter-wrap {
    margin-top: 10px;
  }
  .meter-track {
    position: relative;
    height: 16px;
    background: var(--surface-subtle);
    border-radius: 999px;
    overflow: visible;
    border: 1px solid var(--border);
  }
  .meter-fill {
    height: 100%;
    border-radius: 999px;
    background: var(--accent);
    transition: width 0.25s ease;
  }
  .meter-fill.ok { background: var(--pass); }
  .meter-marker {
    position: absolute;
    top: -6px;
    bottom: -6px;
    width: 2px;
    background: var(--ink);
  }
  .meter-labels {
    position: relative;
    height: 24px;
    margin-top: 8px;
    font-size: 12px;
    color: var(--ink-2);
    font-variant-numeric: tabular-nums;
  }
  .meter-tag {
    position: absolute;
    transform: translateX(-50%);
    white-space: nowrap;
  }
  .meter-tag.right {
    transform: translateX(-100%);
  }

  /* Filter tabs & Legend */
  .filter-bar {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .filter-btn {
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--ink-2);
    border-radius: 999px;
    padding: 5px 12px;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    font-family: var(--sans);
  }
  .filter-btn.active {
    background: var(--ink);
    color: #FFFFFF;
    border-color: var(--ink);
  }
  .treemap-layout {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 260px;
    gap: 20px;
    align-items: stretch;
  }
  .treemap-canvas {
    background: var(--bg);
    border-radius: 8px;
    padding: 8px;
    border: 1px solid var(--border);
  }
  #treemap-svg { display: block; height: auto; }
  .tm-tile { cursor: pointer; outline: none; }
  .tm-tile:hover rect, .tm-tile:focus rect, .tm-tile.selected rect {
    fill-opacity: 1;
    stroke: #18181B;
    stroke-width: 2;
  }
  .tm-tile.dimmed { opacity: 0.18; }
  .tm-label {
    fill: #FFFFFF;
    font-size: 12.5px;
    font-weight: 600;
    font-family: var(--sans);
    pointer-events: none;
  }
  .tm-size {
    fill: rgba(255, 255, 255, 0.88);
    font-size: 11px;
    font-family: var(--mono);
    pointer-events: none;
  }
  .inspector {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 16px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .inspector-kicker {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--ink-3);
    font-weight: 600;
  }
  .inspector-name {
    margin: 6px 0 12px;
    font-family: var(--mono);
    font-size: 14px;
    font-weight: 650;
    word-break: break-word;
  }
  .inspector-dl {
    margin: 0;
    display: grid;
    grid-template-columns: 1fr auto;
    gap: 8px 12px;
    font-size: 12.5px;
  }
  .inspector-dl dt { color: var(--ink-3); }
  .inspector-dl dd {
    margin: 0;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    text-align: right;
  }
  .legend {
    display: flex;
    flex-wrap: wrap;
    gap: 14px;
    margin-top: 14px;
    font-size: 12px;
    color: var(--ink-2);
  }
  .cat-dot {
    display: inline-block;
    width: 9px;
    height: 9px;
    border-radius: 2px;
    margin-right: 6px;
    vertical-align: middle;
  }

  /* Two-column lower grid */
  .two-col {
    display: grid;
    grid-template-columns: minmax(0, 1.05fr) minmax(0, 0.95fr);
    gap: 24px;
    margin-top: 32px;
  }
  .two-col .section { margin-top: 0; }

  /* Startup bars */
  .bar-row {
    display: grid;
    grid-template-columns: minmax(0, 180px) minmax(0, 1fr) 128px;
    align-items: center;
    gap: 12px;
    padding: 8px 0;
    border-bottom: 1px solid #F1EEE8;
  }
  .bar-row:last-child { border-bottom: none; }
  .bar-meta { overflow: hidden; }
  .bar-fn {
    display: block;
    font-family: var(--mono);
    font-size: 12px;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .bar-pkg {
    display: block;
    font-size: 11px;
    color: var(--ink-3);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .bar-track {
    position: relative;
    height: 10px;
    background: var(--surface-subtle);
    border-radius: 999px;
    overflow: hidden;
  }
  .bar-total {
    position: absolute;
    inset: 0 auto 0 0;
    background: #E8C5B5;
    border-radius: 999px;
  }
  .bar-self {
    position: absolute;
    inset: 0 auto 0 0;
    background: var(--accent);
    border-radius: 999px;
  }
  .bar-val {
    font-size: 12px;
    font-variant-numeric: tabular-nums;
    text-align: right;
    white-space: nowrap;
  }

  /* Traps */
  .trap-list { display: flex; flex-direction: column; gap: 12px; }
  .trap-card {
    border: 1px solid var(--border);
    background: var(--bg);
    border-radius: 8px;
    padding: 13px 15px;
  }
  .trap-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .rule-pill {
    font-family: var(--mono);
    font-size: 11px;
    font-weight: 700;
    padding: 2px 7px;
    border-radius: 4px;
    background: var(--ink);
    color: #FFFFFF;
  }
  .sev-pill {
    font-size: 10.5px;
    font-weight: 700;
    padding: 2px 7px;
    border-radius: 4px;
    letter-spacing: 0.04em;
  }
  .sev-high { background: var(--fail-soft); color: var(--fail); }
  .sev-med { background: var(--warn-soft); color: var(--warn); }
  .trap-title {
    margin: 0;
    font-size: 13.5px;
    font-weight: 650;
    flex: 1 1 auto;
  }
  .trap-loc {
    font-family: var(--mono);
    font-size: 11.5px;
    color: var(--ink-2);
    background: var(--surface);
    border: 1px solid var(--border);
    padding: 1px 6px;
    border-radius: 4px;
  }
  .trap-msg { margin: 7px 0 4px; font-size: 12.5px; color: var(--ink-2); }
  .trap-fix { margin: 0; font-size: 12.5px; color: var(--ink); }
  .inline-code {
    font-family: var(--mono);
    font-size: 11.5px;
    background: var(--surface-subtle);
    border: 1px solid var(--border);
    padding: 0.5px 4.5px;
    border-radius: 4px;
    color: var(--ink);
  }

  /* Package Table */
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
  }
  th {
    text-align: left;
    font-size: 11.5px;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--ink-3);
    font-weight: 600;
    padding: 8px 10px;
    border-bottom: 1px solid var(--border);
  }
  td {
    padding: 9px 10px;
    border-bottom: 1px solid #F2EFE9;
  }
  tr:last-child td { border-bottom: none; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .mono { font-family: var(--mono); font-size: 12.5px; }
  .strong { font-weight: 650; }
  .muted { color: var(--ink-3); }
  .empty-note { color: var(--ink-2); font-size: 13px; margin: 6px 0 0; }
  .warn-section { background: var(--warn-soft); border-color: #F3DFA8; }
  .warn-list { margin: 0; padding-left: 18px; color: var(--ink); font-size: 13px; }
  .warn-list li { margin: 4px 0; }
  footer {
    margin-top: 36px;
    font-size: 12px;
    color: var(--ink-3);
    display: flex;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
  }

  @media (max-width: 900px) {
    .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .treemap-layout, .two-col { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
  <main class="page">
    <header class="header">
      <div>
        <p class="brand">edgebudget · Cloudflare Workers Budget Gate</p>
        <h1 class="title">${escapeHtml(report.project.name)}</h1>
        <p class="meta-line">Framework: ${escapeHtml(report.project.framework)} · Mode: ${escapeHtml(report.bundle.mode)}${report.project.configFormat ? ` · Config: wrangler.${escapeHtml(report.project.configFormat)}` : ""}${report.project.hasNodejsCompat ? " · nodejs_compat" : ""}</p>
      </div>
      <div class="header-right">
        <span class="pill">${escapeHtml(b.planLabel)} · ${escapeHtml(formatBytes(b.maxGzipBytes))}</span>
        <span class="pill ${statusClass}">${escapeHtml(statusText)}</span>
      </div>
    </header>

    <section class="kpi-grid" aria-label="Budget summary metrics">
      <div class="kpi">
        <div class="kpi-label">Gzipped Bundle</div>
        <div class="kpi-value ${s.gzipBytes > b.maxGzipBytes ? "kpi-danger" : ""}">${escapeHtml(formatBytes(s.gzipBytes))}</div>
        <div class="kpi-sub">Raw ${escapeHtml(formatBytes(s.rawBytes))} · ${escapeHtml(s.headroomBytes >= 0 ? `${formatBytes(s.headroomBytes)} left` : `${formatSignedBytes(-s.headroomBytes)} over cap`)}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Startup CPU</div>
        <div class="kpi-value ${report.startup && report.startup.totalStartupMs > b.maxStartupMs ? "kpi-danger" : ""}">${report.startup ? escapeHtml(formatMs(report.startup.totalStartupMs)) : "N/A"}</div>
        <div class="kpi-sub">${report.startup ? `Limit ${escapeHtml(formatMs(b.maxStartupMs))} · Active ${escapeHtml(formatMs(report.startup.activeMs))}` : "Pass --cpuprofile to measure"}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Polyfill Overhead</div>
        <div class="kpi-value">${escapeHtml(formatBytes(s.polyfillGzipBytes))}</div>
        <div class="kpi-sub">${escapeHtml(formatPct(s.polyfillSharePct))} of gzipped bundle</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Edge Traps</div>
        <div class="kpi-value ${s.highTrapCount > 0 ? "kpi-danger" : ""}">${s.trapCount}</div>
        <div class="kpi-sub">${s.highTrapCount} high · ${s.mediumTrapCount} medium</div>
      </div>
    </section>

    <section class="section" aria-label="Tier budget meter">
      <div class="section-head">
        <div>
          <h2 class="section-title">Cloudflare Workers Size Tier Headroom</h2>
          <p class="section-sub">Level-9 gzipped upload size compared against Free (3 MiB) and Paid (10 MiB) script caps.</p>
        </div>
        <div class="pill">Free ${escapeHtml(formatPct(s.freePct))} · Paid ${escapeHtml(formatPct(s.paidPct))}</div>
      </div>
      <div class="meter-wrap">
        <div class="meter-track">
          <div class="meter-fill ${s.gzipBytes <= b.maxGzipBytes ? "ok" : ""}" style="width:${bundleBarPct}%"></div>
          <div class="meter-marker" style="left:${freeMarkerPct}%" title="Free 3 MiB cap"></div>
          <div class="meter-marker" style="left:${paidMarkerPct}%" title="Paid 10 MiB cap"></div>
        </div>
        <div class="meter-labels">
          <span class="meter-tag" style="left:0;transform:none">0 B</span>
          <span class="meter-tag" style="left:${freeMarkerPct}%">Free 3.00 MiB</span>
          <span class="meter-tag right" style="left:${paidMarkerPct}%">Paid 10.00 MiB</span>
        </div>
      </div>
    </section>

    <section class="section" aria-label="Interactive bundle treemap">
      <div class="section-head">
        <div>
          <h2 class="section-title">Bundle Gzip Attribution Treemap</h2>
          <p class="section-sub">Area is proportional to level-9 gzipped bytes. Hover or click any block to inspect tier impact.</p>
        </div>
        <div class="filter-bar" role="group" aria-label="Filter treemap category">
          <button type="button" class="filter-btn active" data-filter="all">All</button>
          <button type="button" class="filter-btn" data-filter="package">Packages</button>
          <button type="button" class="filter-btn" data-filter="wasm">WASM / Fonts</button>
          <button type="button" class="filter-btn" data-filter="polyfill">Polyfills</button>
          <button type="button" class="filter-btn" data-filter="app">App Code</button>
        </div>
      </div>
      <div class="treemap-layout">
        <div class="treemap-canvas">
          ${treemapSvg}
          <div class="legend">
            <span><span class="cat-dot" style="background:${CATEGORY_COLORS.package.fill}"></span>Packages</span>
            <span><span class="cat-dot" style="background:${CATEGORY_COLORS.wasm.fill}"></span>WASM / Fonts</span>
            <span><span class="cat-dot" style="background:${CATEGORY_COLORS.polyfill.fill}"></span>Polyfills</span>
            <span><span class="cat-dot" style="background:${CATEGORY_COLORS.app.fill}"></span>App Code</span>
            <span><span class="cat-dot" style="background:${CATEGORY_COLORS.asset.fill}"></span>Assets</span>
          </div>
        </div>
        <aside class="inspector" aria-live="polite">
          <div>
            <div class="inspector-kicker">Selected Module</div>
            <div id="ins-name" class="inspector-name">${escapeHtml(initialPackage ? initialPackage.name : "None")}</div>
            <dl class="inspector-dl">
              <dt>Category</dt><dd id="ins-cat">${escapeHtml(initialPackage ? initialPackage.category : "-")}</dd>
              <dt>Gzipped (L9)</dt><dd id="ins-gzip">${escapeHtml(initialPackage ? formatBytes(initialPackage.gzipBytes) : "-")}</dd>
              <dt>Raw Bytes</dt><dd id="ins-raw">${escapeHtml(initialPackage ? formatBytes(initialPackage.rawBytes) : "-")}</dd>
              <dt>Bundle Share</dt><dd id="ins-share">${escapeHtml(initialPackage ? formatPct(initialPackage.gzipSharePct) : "-")}</dd>
              <dt>Free 3 MiB Cap</dt><dd id="ins-free">${initialPackage ? `${((initialPackage.gzipBytes / b.freeMaxGzipBytes) * 100).toFixed(1)}%` : "-"}</dd>
              <dt>Paid 10 MiB Cap</dt><dd id="ins-paid">${initialPackage ? `${((initialPackage.gzipBytes / b.paidMaxGzipBytes) * 100).toFixed(1)}%` : "-"}</dd>
            </dl>
          </div>
          <p class="section-sub" style="margin-top:16px">Click any tile to pin its breakdown.</p>
        </aside>
      </div>
    </section>

    <div class="two-col">
      <section class="section" aria-label="Cold-start CPU hotspots">
        <div class="section-head">
          <div>
            <h2 class="section-title">Cold-Start CPU Top-10</h2>
            <p class="section-sub">Self time (solid) vs inclusive total time (tint) against Cloudflare's 400 ms startup cap.</p>
          </div>
        </div>
        ${startupRowsHtml}
      </section>

      <section class="section" aria-label="Edge runtime traps">
        <div class="section-head">
          <div>
            <h2 class="section-title">Static Edge Runtime Traps</h2>
            <p class="section-sub">Deterministic checks for EvalError, subrequest fan-out, top-level SDK init, and unawaited I/O.</p>
          </div>
        </div>
        <div class="trap-list">${trapsHtml}</div>
      </section>
    </div>

    <section class="section" aria-label="Top bundle contributors table">
      <div class="section-head">
        <div>
          <h2 class="section-title">Bundle Attribution Table</h2>
          <p class="section-sub">Top contributors ranked by level-9 gzipped bytes.</p>
        </div>
      </div>
      <table>
        <thead>
          <tr>
            <th>Package / Chunk</th>
            <th>Category</th>
            <th class="num">Gzipped</th>
            <th class="num">Raw</th>
            <th class="num">Bundle %</th>
            <th class="num">Free Cap %</th>
          </tr>
        </thead>
        <tbody>
          ${topTableRows}
        </tbody>
      </table>
    </section>

    ${warningsSectionHtml}

    <footer>
      <span>Generated offline by edgebudget v${escapeHtml(report.version)}</span>
      <span>${escapeHtml(report.generatedAt)}</span>
    </footer>
  </main>

  <script id="edgebudget-data" type="application/json">${safeJsonForScript(clientPayload)}</script>
  <script>
    (function () {
      var dataEl = document.getElementById("edgebudget-data");
      if (!dataEl) return;
      var data = JSON.parse(dataEl.textContent || "{}");
      var pkgs = data.packages || [];
      var pinnedIdx = pkgs.length > 0 ? 0 : -1;

      function fmtBytes(n) {
        var abs = Math.abs(Number(n) || 0);
        if (abs >= 1048576) return (abs / 1048576).toFixed(2) + " MiB";
        if (abs >= 1024) return (abs / 1024).toFixed(1) + " KiB";
        return Math.round(abs) + " B";
      }

      function setText(id, val) {
        var el = document.getElementById(id);
        if (el) el.textContent = String(val);
      }

      function showPkg(idx) {
        var p = pkgs[idx];
        if (!p) return;
        setText("ins-name", p.name);
        setText("ins-cat", p.category);
        setText("ins-gzip", fmtBytes(p.gzipBytes));
        setText("ins-raw", fmtBytes(p.rawBytes));
        setText("ins-share", Number(p.gzipSharePct || 0).toFixed(1) + "%");
        setText("ins-free", ((p.gzipBytes / data.freeMaxGzipBytes) * 100).toFixed(1) + "%");
        setText("ins-paid", ((p.gzipBytes / data.paidMaxGzipBytes) * 100).toFixed(1) + "%");
      }

      var tiles = document.querySelectorAll(".tm-tile");
      tiles.forEach(function (tile) {
        var idx = Number(tile.getAttribute("data-idx"));
        tile.addEventListener("mouseenter", function () { showPkg(idx); });
        tile.addEventListener("focus", function () { showPkg(idx); });
        tile.addEventListener("click", function () {
          pinnedIdx = idx;
          tiles.forEach(function (t) { t.classList.remove("selected"); });
          tile.classList.add("selected");
          showPkg(idx);
        });
      });

      var svg = document.getElementById("treemap-svg");
      if (svg) {
        svg.addEventListener("mouseleave", function () {
          if (pinnedIdx >= 0) showPkg(pinnedIdx);
        });
      }

      var filterBtns = document.querySelectorAll(".filter-btn");
      filterBtns.forEach(function (btn) {
        btn.addEventListener("click", function () {
          var mode = btn.getAttribute("data-filter");
          filterBtns.forEach(function (b) { b.classList.remove("active"); });
          btn.classList.add("active");
          tiles.forEach(function (t) {
            var cat = t.getAttribute("data-category");
            var match = mode === "all" || cat === mode;
            t.classList.toggle("dimmed", !match);
          });
        });
      });
    })();
  </script>
</body>
</html>
`;
}
