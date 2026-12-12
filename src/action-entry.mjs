// GitHub Marketplace Action (using: "node24") entrypoint for edgebudget.
// Reads INPUT_* env vars, runs bundle/startup/trap analysis (plus optional baseline diff),
// writes $GITHUB_STEP_SUMMARY & $GITHUB_OUTPUT, optionally outputs offline HTML treemap,
// and enforces fail-on-budget gates.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeProject } from "./analyzer.mjs";
import { classifyConfigFile } from "./config.mjs";
import { diffReports, renderDiffMarkdown } from "./diff.mjs";
import { renderHtml } from "./render-html.mjs";
import { renderMarkdown } from "./render-markdown.mjs";
import { renderTerminal } from "./render-terminal.mjs";

function getInput(name, fallback = "") {
  const key = `INPUT_${name.replace(/ /g, "_").toUpperCase()}`;
  const altKey = `INPUT_${name.replace(/[- ]/g, "_").toUpperCase()}`;
  const raw = process.env[key] ?? process.env[altKey] ?? fallback;
  return String(raw).trim();
}

function parseBool(val, defaultVal = false) {
  if (!val) return defaultVal;
  return /^(1|true|yes|on)$/i.test(val);
}

function appendOutput(name, value) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const safeVal = String(value ?? "").replace(/\r?\n/g, " ");
  fs.appendFileSync(outputPath, `${name}=${safeVal}\n`, "utf8");
}

export async function runAction(options = {}) {
  const cwd = options.cwd || process.cwd();
  const plan = getInput("plan", "free") || "free";
  const dir = getInput("dir", "");
  const metafile = getInput("metafile", "");
  const cpuprofile = getInput("cpuprofile", "");
  const baselinePath = getInput("baseline-path", "");
  const config = getInput("config", "");
  const failOnBudget = parseBool(getInput("fail-on-budget", "true"), true);
  const postSummary = parseBool(getInput("post-summary", "true"), true);
  const htmlOut = getInput("html-out", "");

  let wranglerConfigPath = null;
  let edgebudgetConfigPath = null;
  if (config) {
    const resolvedCfg = path.resolve(cwd, config);
    if (classifyConfigFile(resolvedCfg) === "edgebudget") {
      edgebudgetConfigPath = resolvedCfg;
    } else {
      wranglerConfigPath = resolvedCfg;
    }
  }

  const report = analyzeProject({
    cwd,
    plan,
    dir: dir || null,
    metafile: metafile || null,
    cpuprofile: cpuprofile || null,
    wranglerConfigPath,
    edgebudgetConfigPath
  });

  process.stdout.write(`${renderTerminal(report, { color: false })}\n`);

  let reportPath = "";
  if (htmlOut) {
    const resolvedHtml = path.resolve(cwd, htmlOut);
    fs.mkdirSync(path.dirname(resolvedHtml), { recursive: true });
    fs.writeFileSync(resolvedHtml, renderHtml(report), "utf8");
    reportPath = resolvedHtml;
    process.stdout.write(`edgebudget HTML treemap written to ${resolvedHtml}\n`);
  }

  let summaryMarkdown = renderMarkdown(report);
  if (baselinePath) {
    const resolvedBase = path.resolve(cwd, baselinePath);
    if (fs.existsSync(resolvedBase)) {
      const before = JSON.parse(fs.readFileSync(resolvedBase, "utf8"));
      const diff = diffReports(before, report);
      summaryMarkdown += `\n\n${renderDiffMarkdown(diff)}`;
    } else {
      process.stderr.write(`::warning::edgebudget baseline-path not found: ${resolvedBase}\n`);
    }
  }

  if (postSummary && process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summaryMarkdown}\n`, "utf8");
  }

  appendOutput("gzip-bytes", report.summary.gzipBytes);
  appendOutput("budget-pct", report.summary.budgetPct);
  appendOutput("status", report.summary.status);
  appendOutput("trap-count", report.summary.trapCount);
  appendOutput("report-path", reportPath);

  if (failOnBudget && report.summary.status === "fail") {
    for (const msg of report.summary.breaches) {
      process.stderr.write(`::error::edgebudget budget breached: ${msg}\n`);
    }
    process.exitCode = 1;
  }

  return report;
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  runAction().catch((err) => {
    process.stderr.write(`::error::edgebudget failed: ${err.message}\n`);
    process.exitCode = 1;
  });
}
