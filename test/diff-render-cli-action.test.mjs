import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runAction } from "../src/action-entry.mjs";
import { runCli } from "../src/cli.mjs";
import { buildDemoReport } from "../src/demo-data.mjs";
import { diffReports, renderDiffMarkdown, renderDiffTerminal } from "../src/diff.mjs";
import { parseSizeToBytes, sanitizeMermaidLabel } from "../src/format.mjs";
import { renderHtml } from "../src/render-html.mjs";
import { renderMarkdown } from "../src/render-markdown.mjs";
import { renderTerminal } from "../src/render-terminal.mjs";

function makeMemoryIo(cwd) {
  let out = "";
  let err = "";
  return {
    cwd,
    stdout: { write: (chunk) => { out += String(chunk); } },
    stderr: { write: (chunk) => { err += String(chunk); } },
    getOut: () => out,
    getErr: () => err
  };
}

test("parseSizeToBytes parses bytes, kb/kib, and mb/mib accurately", () => {
  assert.equal(parseSizeToBytes("50kb"), 51200);
  assert.equal(parseSizeToBytes("1.5mb"), 1_572_864);
  assert.equal(parseSizeToBytes("1024"), 1024);
  assert.equal(parseSizeToBytes("bad"), null);
});

test("diffReports calculates gzip/startup/package/trap deltas and enforces failOnIncreaseBytes", () => {
  const before = buildDemoReport();
  const after = structuredClone(before);

  // Simulate adding 120 KiB to @vercel/og and fixing EB001
  const og = after.bundle.packages.find((p) => p.name === "@vercel/og");
  og.gzipBytes += 122_880;
  after.bundle.totalGzipBytes += 122_880;
  after.summary.gzipBytes += 122_880;
  after.summary.freePct += 3.9;
  after.summary.startupMs = 468.4;
  after.traps = after.traps.filter((t) => t.id !== "EB001");

  const diff = diffReports(before, after, { failOnIncreaseBytes: 50 * 1024 });
  assert.equal(diff.summary.gzipDeltaBytes, 122_880);
  assert.equal(diff.summary.startupDeltaMs, 30);
  assert.equal(diff.growing[0].name, "@vercel/og");
  assert.equal(diff.fixedTraps.length, 1);
  assert.equal(diff.fixedTraps[0].id, "EB001");
  assert.equal(diff.status, "fail");
  assert.equal(diff.breaches.length, 1);

  const md = renderDiffMarkdown(diff);
  assert.match(md, /@vercel\/og/);
  assert.match(md, /Gate Breaches/);

  const term = renderDiffTerminal(diff, { color: false });
  assert.match(term, /edgebudget diff/);
});

test("renderHtml neutralizes XSS payloads in project name, package names, and traps with zero innerHTML", () => {
  const report = buildDemoReport();
  const xss = '</script><img src=x onerror="alert(1)">';
  report.project.name = xss;
  report.bundle.packages[0].name = xss;
  report.traps[0].title = xss;

  const html = renderHtml(report);
  // Raw script breakout or unescaped img tag must never appear
  assert.equal(html.includes('<img src=x onerror="alert(1)">'), false);
  assert.equal(html.includes("innerHTML"), false);
  assert.ok(html.includes("\\u003c/script\\u003e"));
  assert.ok(html.includes("&lt;/script&gt;&lt;img"));
  assert.ok(html.includes('id="treemap-svg"'));
});

test("renderMarkdown produces sanitized Mermaid pie chart and valid tables", () => {
  const report = buildDemoReport();
  report.bundle.packages[0].name = 'bad"pkg:[inject]`x`';
  const md = renderMarkdown(report);
  assert.match(md, /```mermaid/);
  assert.match(md, /pie showData/);
  const mermaidBlock = md.split("```mermaid")[1].split("```")[0];
  assert.equal(mermaidBlock.includes('bad"pkg:[inject]'), false);
  assert.ok(mermaidBlock.includes('"badpkginjectx"'));
  assert.equal(md.includes("`bad\"pkg:[inject]`x``"), false);
  assert.equal(sanitizeMermaidLabel('foo: "bar" [baz]\n'), "foo bar baz");

  const term = renderTerminal(report, { color: false });
  assert.match(term, /acme-storefront/);
  assert.match(term, /3\.42 MiB/);
});

test("CLI diff --fail-on-increase exits 1 when bundle grows past threshold", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eb-diff-gate-"));
  try {
    const before = buildDemoReport();
    const after = structuredClone(before);
    after.summary.gzipBytes += 90_000;
    after.bundle.totalGzipBytes += 90_000;
    fs.writeFileSync(path.join(tmp, "b.json"), JSON.stringify(before), "utf8");
    fs.writeFileSync(path.join(tmp, "a.json"), JSON.stringify(after), "utf8");

    const ioFail = makeMemoryIo(tmp);
    const codeFail = await runCli(
      ["diff", "b.json", "a.json", "--fail-on-increase", "50kb", "--no-color"],
      ioFail
    );
    assert.equal(codeFail, 1);
    assert.match(ioFail.getOut(), /Gate Breaches/);

    const ioPass = makeMemoryIo(tmp);
    const codePass = await runCli(
      ["diff", "b.json", "a.json", "--fail-on-increase", "100kb", "--no-color"],
      ioPass
    );
    assert.equal(codePass, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("GitHub Action sets process.exitCode = 1 when fail-on-budget=true and budget breaches", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eb-action-fail-"));
  const savedEnv = { ...process.env };
  const savedExitCode = process.exitCode;
  try {
    const distDir = path.join(tmp, "dist");
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, "worker.js"), "export default { fetch() { return new Response('x'); } };", "utf8");
    fs.writeFileSync(path.join(tmp, ".edgebudget.json"), JSON.stringify({ maxGzipBytes: 10 }), "utf8");

    process.env.INPUT_PLAN = "free";
    process.env.INPUT_DIR = distDir;
    process.env["INPUT_FAIL-ON-BUDGET"] = "true";
    process.env["INPUT_POST-SUMMARY"] = "false";
    delete process.env.GITHUB_OUTPUT;
    delete process.env.GITHUB_STEP_SUMMARY;
    process.exitCode = 0;

    const report = await runAction({ cwd: tmp });
    assert.equal(report.summary.status, "fail");
    assert.equal(process.exitCode, 1);
  } finally {
    process.env = savedEnv;
    process.exitCode = savedExitCode;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CLI runs demo, json-out, html, and diff commands cleanly", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eb-cli-"));
  try {
    const io1 = makeMemoryIo(tmp);
    const code1 = await runCli(
      ["demo", "--json-out", "a.json", "--html", "report.html", "--no-color"],
      io1
    );
    assert.equal(code1, 0); // demo exits 0 by default
    assert.ok(fs.existsSync(path.join(tmp, "a.json")));
    assert.ok(fs.existsSync(path.join(tmp, "report.html")));
    assert.match(io1.getOut(), /acme-storefront/);

    // Explicit --fail-on-budget on demo triggers exit 1
    const io2 = makeMemoryIo(tmp);
    const code2 = await runCli(["demo", "--fail-on-budget", "--json"], io2);
    assert.equal(code2, 1);

    // Diff command against itself exits 0
    const io3 = makeMemoryIo(tmp);
    const code3 = await runCli(["diff", "a.json", "a.json", "--format", "markdown"], io3);
    assert.equal(code3, 0);
    assert.match(io3.getOut(), /edgebudget diff — PASS/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("GitHub Action entrypoint writes GITHUB_OUTPUT, GITHUB_STEP_SUMMARY, HTML report, and enforces budget", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eb-action-"));
  const savedEnv = { ...process.env };
  const savedExitCode = process.exitCode;
  try {
    const distDir = path.join(tmp, "dist");
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(
      path.join(distDir, "worker.js"),
      "export default { async fetch() { return new Response('hello edge'); } };\n",
      "utf8"
    );
    const outFile = path.join(tmp, "gh-output.txt");
    const summaryFile = path.join(tmp, "gh-summary.md");
    fs.writeFileSync(outFile, "", "utf8");
    fs.writeFileSync(summaryFile, "", "utf8");

    // Create a baseline JSON to verify baseline-path diffing in Action summary
    const baseIo = makeMemoryIo(tmp);
    await runCli(["--dir", distDir, "--json-out", "base.json", "--no-fail"], baseIo);

    process.env.INPUT_PLAN = "free";
    process.env.INPUT_DIR = distDir;
    process.env["INPUT_BASELINE-PATH"] = path.join(tmp, "base.json");
    process.env["INPUT_HTML-OUT"] = path.join(tmp, "out", "treemap.html");
    process.env["INPUT_FAIL-ON-BUDGET"] = "true";
    process.env["INPUT_POST-SUMMARY"] = "true";
    process.env.GITHUB_OUTPUT = outFile;
    process.env.GITHUB_STEP_SUMMARY = summaryFile;
    process.exitCode = 0;

    const report = await runAction({ cwd: tmp });
    assert.equal(report.summary.status, "pass");
    assert.equal(process.exitCode, 0);

    const ghOut = fs.readFileSync(outFile, "utf8");
    assert.match(ghOut, /gzip-bytes=\d+/);
    assert.match(ghOut, /budget-pct=/);
    assert.match(ghOut, /status=pass/);
    assert.match(ghOut, /trap-count=0/);
    assert.match(ghOut, /report-path=.*treemap\.html/);

    const ghSummary = fs.readFileSync(summaryFile, "utf8");
    assert.match(ghSummary, /## edgebudget —/);
    assert.match(ghSummary, /## edgebudget diff — PASS/);
    assert.ok(fs.existsSync(path.join(tmp, "out", "treemap.html")));
  } finally {
    process.env = savedEnv;
    process.exitCode = savedExitCode;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
