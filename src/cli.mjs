// CLI argument parser and command dispatcher for edgebudget.

import fs from "node:fs";
import path from "node:path";
import { analyzeProject, TOOL_VERSION } from "./analyzer.mjs";
import { classifyConfigFile } from "./config.mjs";
import { buildDemoReport } from "./demo-data.mjs";
import { diffReports, renderDiffMarkdown, renderDiffTerminal } from "./diff.mjs";
import { parseSizeToBytes } from "./format.mjs";
import { renderHtml } from "./render-html.mjs";
import { renderMarkdown } from "./render-markdown.mjs";
import { renderTerminal } from "./render-terminal.mjs";

export const HELP_TEXT = `edgebudget v${TOOL_VERSION} — Cloudflare Workers, OpenNext & Vite bundle, startup-CPU, and edge-trap budget gate

Usage:
  edgebudget [check] [options]
  edgebudget demo [options]
  edgebudget diff <before.json> <after.json> [options]

Commands:
  check                  Analyze bundle gzip size, .cpuprofile startup CPU, and static edge traps (default)
  demo                   Run a realistic OpenNext + Cloudflare Worker 3.42 MiB breach showcase
  diff <before> <after>  Compare two edgebudget JSON reports for PR regressions

Options:
  --plan <free|paid>         Cloudflare plan preset (default: free = 3 MiB gzip, paid = 10 MiB gzip)
  --dir <path>               Build output directory or single worker file (dist/, .open-next/, worker/)
  --metafile <path>          esbuild metafile.json from \`wrangler deploy --dry-run --outdir ... --metafile\`
  --outdir <path>            Directory containing emitted output files referenced by --metafile
  --cpuprofile <path>        V8 .cpuprofile from \`wrangler check startup\` (400 ms Cloudflare limit)
  --source <path>            Additional source directory to scan for EB001-EB005 static edge traps
  --config <path>            Explicit wrangler.jsonc/toml or .edgebudget.json path
  --run-wrangler             Invoke local \`wrangler deploy --dry-run\` safely in a temp dir
  --max-gzip <size>          Override max gzipped size (e.g. 2.5mb, 2500kb, or bytes)
  --max-startup-ms <ms>      Override max startup CPU limit in ms (default: 400)
  --max-traps <n>            Fail if edge trap count exceeds <n>
  --fail-on-budget           Exit 1 if any budget limit is breached (default: true for check, false for demo)
  --no-fail                  Always exit 0 even on budget breaches
  --fail-on-increase <size>  (diff) Exit 1 if gzipped bundle grew by more than <size> (e.g. 50kb)
  --format <fmt>             Output format: terminal | markdown | json (default: terminal)
  --json                     Shorthand for --format json
  --markdown                 Shorthand for --format markdown
  --json-out <path>          Write canonical JSON report to file (for subsequent \`edgebudget diff\`)
  --html, --html-out <path>  Write self-contained offline interactive HTML treemap report
  --no-color                 Disable ANSI colors
  -v, --version              Print version
  -h, --help                 Show this help message
`;

export function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv.slice() : [];
  const positionals = [];
  const opts = {
    plan: null,
    dir: null,
    metafile: null,
    outdir: null,
    cpuprofile: null,
    source: null,
    config: null,
    runWrangler: false,
    maxGzip: null,
    maxStartupMs: null,
    maxTraps: null,
    failOnBudget: null,
    failOnIncrease: null,
    format: "terminal",
    jsonOut: null,
    html: null,
    color: true,
    version: false,
    help: false,
    demoFlag: false
  };

  const nextValue = (i, flag) => {
    if (i + 1 >= args.length) {
      throw new Error(`Missing value for option ${flag}`);
    }
    return args[i + 1];
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "-v" || arg === "--version") {
      opts.version = true;
    } else if (arg === "--demo") {
      opts.demoFlag = true;
    } else if (arg === "--run-wrangler") {
      opts.runWrangler = true;
    } else if (arg === "--fail-on-budget") {
      opts.failOnBudget = true;
    } else if (arg === "--no-fail") {
      opts.failOnBudget = false;
    } else if (arg === "--json") {
      opts.format = "json";
    } else if (arg === "--markdown") {
      opts.format = "markdown";
    } else if (arg === "--no-color") {
      opts.color = false;
    } else if (arg === "--plan") {
      opts.plan = nextValue(i, arg);
      i += 1;
    } else if (arg === "--dir") {
      opts.dir = nextValue(i, arg);
      i += 1;
    } else if (arg === "--metafile") {
      opts.metafile = nextValue(i, arg);
      i += 1;
    } else if (arg === "--outdir") {
      opts.outdir = nextValue(i, arg);
      i += 1;
    } else if (arg === "--cpuprofile") {
      opts.cpuprofile = nextValue(i, arg);
      i += 1;
    } else if (arg === "--source") {
      opts.source = nextValue(i, arg);
      i += 1;
    } else if (arg === "--config") {
      opts.config = nextValue(i, arg);
      i += 1;
    } else if (arg === "--max-gzip") {
      opts.maxGzip = nextValue(i, arg);
      i += 1;
    } else if (arg === "--max-startup-ms") {
      opts.maxStartupMs = Number(nextValue(i, arg));
      i += 1;
    } else if (arg === "--max-traps") {
      opts.maxTraps = Number(nextValue(i, arg));
      i += 1;
    } else if (arg === "--fail-on-increase") {
      opts.failOnIncrease = nextValue(i, arg);
      i += 1;
    } else if (arg === "--format") {
      opts.format = String(nextValue(i, arg)).toLowerCase();
      i += 1;
    } else if (arg === "--json-out") {
      opts.jsonOut = nextValue(i, arg);
      i += 1;
    } else if (arg === "--html" || arg === "--html-out") {
      opts.html = nextValue(i, arg);
      i += 1;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  let command = "check";
  if (opts.demoFlag) {
    command = "demo";
  } else if (positionals[0] === "demo" || positionals[0] === "diff" || positionals[0] === "check") {
    command = positionals.shift();
  }

  return { command, positionals, opts };
}

function writeFileEnsureDir(filePath, content) {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, content, "utf8");
  return resolved;
}

export async function runCli(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const cwd = io.cwd || process.cwd();

  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    stderr.write(`edgebudget error: ${err.message}\nRun \`edgebudget --help\` for usage.\n`);
    return 1;
  }

  const { command, positionals, opts } = parsed;

  if (opts.version) {
    stdout.write(`${TOOL_VERSION}\n`);
    return 0;
  }

  if (opts.help) {
    stdout.write(HELP_TEXT);
    return 0;
  }

  if (!["terminal", "markdown", "json"].includes(opts.format)) {
    stderr.write(`edgebudget error: invalid --format "${opts.format}". Expected terminal, markdown, or json.\n`);
    return 1;
  }

  // --- `edgebudget diff <before.json> <after.json>` ---
  if (command === "diff") {
    if (positionals.length < 2) {
      stderr.write("edgebudget diff requires two JSON report paths: `edgebudget diff <before.json> <after.json>`\n");
      return 1;
    }
    const beforePath = path.resolve(cwd, positionals[0]);
    const afterPath = path.resolve(cwd, positionals[1]);
    let before;
    let after;
    try {
      before = JSON.parse(fs.readFileSync(beforePath, "utf8"));
      after = JSON.parse(fs.readFileSync(afterPath, "utf8"));
    } catch (err) {
      stderr.write(`edgebudget diff error: ${err.message}\n`);
      return 1;
    }

    const failOnIncreaseBytes = opts.failOnIncrease
      ? parseSizeToBytes(opts.failOnIncrease)
      : null;
    if (opts.failOnIncrease && failOnIncreaseBytes === null) {
      stderr.write(`edgebudget diff error: invalid --fail-on-increase value "${opts.failOnIncrease}"\n`);
      return 1;
    }

    const diff = diffReports(before, after, { failOnIncreaseBytes });
    if (opts.format === "json") {
      stdout.write(`${JSON.stringify(diff, null, 2)}\n`);
    } else if (opts.format === "markdown") {
      stdout.write(`${renderDiffMarkdown(diff)}\n`);
    } else {
      stdout.write(`${renderDiffTerminal(diff, { color: opts.color })}\n`);
    }
    return diff.breaches.length > 0 ? 1 : 0;
  }

  // --- `edgebudget demo` or `edgebudget check` ---
  const maxGzipBytes = opts.maxGzip ? parseSizeToBytes(opts.maxGzip) : null;
  if (opts.maxGzip && maxGzipBytes === null) {
    stderr.write(`edgebudget error: invalid --max-gzip value "${opts.maxGzip}"\n`);
    return 1;
  }

  let report;
  try {
    if (command === "demo") {
      report = buildDemoReport({
        plan: opts.plan || "free",
        maxGzipBytes,
        maxStartupMs: opts.maxStartupMs,
        maxTraps: opts.maxTraps
      });
    } else {
      // Route --config by file extension & schema keys (.toml -> wrangler, .json/.jsonc -> schema check)
      let wranglerConfigPath = null;
      let edgebudgetConfigPath = null;
      if (opts.config) {
        const cfgResolved = path.resolve(cwd, opts.config);
        if (classifyConfigFile(cfgResolved) === "edgebudget") {
          edgebudgetConfigPath = cfgResolved;
        } else {
          wranglerConfigPath = cfgResolved;
        }
      }

      report = analyzeProject({
        cwd,
        plan: opts.plan,
        dir: opts.dir || positionals[0] || null,
        metafile: opts.metafile,
        outdir: opts.outdir,
        cpuprofile: opts.cpuprofile,
        source: opts.source,
        wranglerConfigPath,
        edgebudgetConfigPath,
        runWrangler: opts.runWrangler,
        maxGzipBytes,
        maxStartupMs: opts.maxStartupMs,
        maxTraps: opts.maxTraps
      });
    }
  } catch (err) {
    stderr.write(`edgebudget error: ${err.message}\n`);
    return 1;
  }

  if (opts.jsonOut) {
    const outPath = writeFileEnsureDir(
      path.resolve(cwd, opts.jsonOut),
      `${JSON.stringify(report, null, 2)}\n`
    );
    if (opts.format === "terminal") {
      stderr.write(`JSON report written to ${outPath}\n`);
    }
  }

  if (opts.html) {
    const htmlPath = writeFileEnsureDir(
      path.resolve(cwd, opts.html),
      renderHtml(report)
    );
    if (opts.format === "terminal") {
      stderr.write(`HTML treemap report written to ${htmlPath}\n`);
    }
  }

  if (opts.format === "json") {
    stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (opts.format === "markdown") {
    stdout.write(`${renderMarkdown(report)}\n`);
  } else {
    stdout.write(`${renderTerminal(report, { color: opts.color })}\n`);
  }

  // Exit behavior: demo defaults to 0 unless --fail-on-budget explicitly passed;
  // real check defaults to fail on budget breach unless --no-fail passed.
  const shouldFail =
    opts.failOnBudget !== null ? opts.failOnBudget : command !== "demo";

  if (shouldFail && report.summary.status === "fail") {
    return 1;
  }
  return 0;
}
