import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { analyzeProject } from "../src/analyzer.mjs";
import {
  analyzeDirectory,
  analyzeMetafile,
  classifyInputPath,
  collectLocalModuleGraph,
  extractPackageName,
  gzipSizeLevel9
} from "../src/bundle-analyzer.mjs";
import { renderHtml } from "../src/render-html.mjs";
import { renderMarkdown } from "../src/render-markdown.mjs";
import { renderTerminal } from "../src/render-terminal.mjs";

test("extractPackageName handles scoped, nested, pnpm, and Windows paths", () => {
  assert.equal(extractPackageName("node_modules/zod/lib/index.mjs"), "zod");
  assert.equal(extractPackageName("node_modules/@vercel/og/dist/index.js"), "@vercel/og");
  assert.equal(
    extractPackageName("node_modules/.pnpm/lucide-react@0.460.0/node_modules/lucide-react/dist/esm/index.js"),
    "lucide-react"
  );
  assert.equal(extractPackageName("node_modules\\@aws-sdk\\client-s3\\S3.js"), "@aws-sdk/client-s3");
  assert.equal(extractPackageName("src/worker.ts"), null);
});

test("classifyInputPath distinguishes polyfills, packages, WASM, assets, and app code", () => {
  assert.equal(classifyInputPath("node_modules/unenv/runtime/node/crypto.mjs").category, "polyfill");
  assert.equal(classifyInputPath("node:buffer").category, "polyfill");
  assert.equal(classifyInputPath("node_modules/@vercel/og/dist/yoga.wasm").category, "wasm");
  assert.equal(classifyInputPath("node_modules/@vercel/og/dist/yoga.wasm").group, "@vercel/og");
  assert.equal(classifyInputPath("node_modules/zod/index.js").category, "package");
  assert.equal(classifyInputPath("src/index.ts").category, "app");
});

test("analyzeMetafile measures exact level-9 gzip on emitted files, skips .map, and reconciles attribution sum", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eb-meta-"));
  try {
    const workerContent =
      'import "node:crypto";\n' +
      "export default { fetch() { return new Response('" +
      "hello-cloudflare-edge-worker-".repeat(400) +
      "'); } };\n";
    const wasmContent = Buffer.alloc(16384);
    for (let i = 0; i < wasmContent.length; i += 1) {
      wasmContent[i] = (i * 73 + 17) & 0xff;
    }

    fs.writeFileSync(path.join(tmp, "worker.js"), workerContent, "utf8");
    fs.writeFileSync(path.join(tmp, "worker.js.map"), '{"version":3,"mappings":"AAAA"}', "utf8");
    fs.writeFileSync(path.join(tmp, "yoga.wasm"), wasmContent);

    const expectedWorkerGzip = zlib.gzipSync(Buffer.from(workerContent, "utf8"), { level: 9 }).length;
    const expectedWasmGzip = zlib.gzipSync(wasmContent, { level: 9 }).length;

    const meta = {
      inputs: {
        "node_modules/unenv/runtime/node/crypto/index.mjs": { bytes: 4000, imports: [{ path: "node:crypto" }] },
        "node_modules/@vercel/og/dist/yoga.wasm": { bytes: 16384 },
        "node_modules/zod/index.mjs": { bytes: 3000 },
        "src/index.ts": { bytes: 2000 }
      },
      outputs: {
        "worker.js": {
          bytes: Buffer.byteLength(workerContent),
          inputs: {
            "node_modules/unenv/runtime/node/crypto/index.mjs": { bytesInOutput: 4000 },
            "node_modules/zod/index.mjs": { bytesInOutput: 3000 },
            "src/index.ts": { bytesInOutput: 2000 }
          }
        },
        "worker.js.map": {
          bytes: 32,
          inputs: {}
        },
        "yoga.wasm": {
          bytes: wasmContent.length,
          inputs: {
            "node_modules/@vercel/og/dist/yoga.wasm": { bytesInOutput: wasmContent.length }
          }
        }
      }
    };

    const metaPath = path.join(tmp, "metafile.json");
    fs.writeFileSync(metaPath, JSON.stringify(meta), "utf8");

    const result = analyzeMetafile(metaPath, { cwd: tmp, outdir: tmp });
    assert.equal(result.gzipMeasured, true);
    assert.equal(result.files.length, 2); // .map excluded
    assert.equal(result.totalGzipBytes, expectedWorkerGzip + expectedWasmGzip);
    assert.equal(result.usesNodeBuiltins, true);

    // Sum of attributed package gzip bytes must equal exact measured total gzip bytes
    const sumAttributed = result.packages.reduce((s, p) => s + p.gzipBytes, 0);
    assert.equal(sumAttributed, result.totalGzipBytes);
    assert.ok(result.polyfillGzipBytes > 0);
    assert.ok(result.packages.some((p) => p.name === "@vercel/og"));
    assert.ok(result.packages.some((p) => p.name === "zod"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("analyzeDirectory scans OpenNext/dist directory and extracts package clues + exact level-9 gzip", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eb-dir-"));
  try {
    const outDir = path.join(tmp, ".open-next");
    fs.mkdirSync(outDir, { recursive: true });
    const js = `// node_modules/@vercel/og/dist/index.js\nimport crypto from "node:crypto";\nexport default { fetch() { return new Response("ok"); } };\n`;
    fs.writeFileSync(path.join(outDir, "worker.js"), js, "utf8");
    fs.writeFileSync(path.join(outDir, "worker.js.map"), "{}", "utf8");
    fs.writeFileSync(path.join(outDir, "data.json"), JSON.stringify({ items: [1, 2, 3] }), "utf8");

    const res = analyzeDirectory(outDir);
    assert.equal(res.mode, "directory");
    assert.equal(res.framework, "opennext");
    assert.equal(res.gzipMeasured, true);
    assert.equal(res.files.length, 2);
    assert.equal(
      res.totalGzipBytes,
      gzipSizeLevel9(js) + gzipSizeLevel9(JSON.stringify({ items: [1, 2, 3] }))
    );
    assert.equal(res.usesNodeBuiltins, true);
    assert.ok(res.detectedPackages.includes("@vercel/og"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("analyzeDirectory supports single-file worker entry target", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eb-single-"));
  try {
    const file = path.join(tmp, "worker.mjs");
    const code = "export default { fetch() { return new Response('edge'); } };\n";
    fs.writeFileSync(file, code, "utf8");
    const res = analyzeDirectory(file);
    assert.equal(res.mode, "single-file");
    assert.equal(res.files.length, 1);
    assert.equal(res.totalGzipBytes, gzipSizeLevel9(code));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("analyzeMetafile falls back gracefully with gzipMeasured=false when output files are absent on disk", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eb-meta-est-"));
  try {
    const metaPath = path.join(tmp, "metafile.json");
    fs.writeFileSync(
      metaPath,
      JSON.stringify({
        inputs: { "node_modules/zod/index.js": { bytes: 10000 } },
        outputs: {
          "dist/missing-worker.js": {
            bytes: 10000,
            inputs: { "node_modules/zod/index.js": { bytesInOutput: 10000 } }
          }
        }
      }),
      "utf8"
    );
    const res = analyzeMetafile(metaPath, { cwd: tmp });
    assert.equal(res.gzipMeasured, false);
    assert.equal(res.estimatedOutputFiles, 1);
    assert.ok(res.totalGzipBytes > 0);
    assert.equal(res.packages[0].name, "zod");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("F1: thin-shell worker entry traverses local relative import graph (cycles, ext/index resolution) and scans traps", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eb-graph-"));
  try {
    const projectDir = path.join(tmp, "worker");
    const subDir = path.join(projectDir, "sub");
    fs.mkdirSync(subDir, { recursive: true });

    // Sibling file outside project root that must never be followed
    fs.writeFileSync(path.join(tmp, "outside.js"), "export const secret = 'nope';\n", "utf8");

    const indexCode = [
      'export { default } from "./collector.js";',
      'import { helper } from "./sub";',
      'import { escapeAttempt } from "../outside.js";'
    ].join("\n");
    const collectorCode = [
      'import { ping } from "./cycle.js";',
      `const bigPayload = "${"cloudflare-edge-metrics-payload-".repeat(600)}";`,
      "export default { fetch() { return new Response(eval(bigPayload) + ping()); } };"
    ].join("\n");
    const cycleCode = [
      'import "./collector.js";',
      "export function ping() { return 'pong'; }"
    ].join("\n");
    const subIndexCode = "export const helper = 42;\n";

    fs.writeFileSync(path.join(projectDir, "wrangler.toml"), 'name = "thin-worker"\nmain = "index.js"\n', "utf8");
    fs.writeFileSync(path.join(projectDir, "index.js"), indexCode, "utf8");
    fs.writeFileSync(path.join(projectDir, "collector.js"), collectorCode, "utf8");
    fs.writeFileSync(path.join(projectDir, "cycle.js"), cycleCode, "utf8");
    fs.writeFileSync(path.join(subDir, "index.ts"), subIndexCode, "utf8");

    const graph = collectLocalModuleGraph(path.join(projectDir, "index.js"), projectDir);
    assert.equal(graph.entries.length, 4);
    assert.equal(graph.blockedRelativeImports.length, 1);

    const report = analyzeProject({
      cwd: tmp,
      wranglerConfigPath: path.join(projectDir, "wrangler.toml")
    });
    assert.equal(report.bundle.mode, "entry-graph");
    assert.equal(report.bundle.files.length, 4);
    assert.ok(report.bundle.totalRawBytes > 19_000);
    assert.ok(report.bundle.files.some((f) => f.path === "collector.js"));
    // EB001 inside collector.js must be caught even though wrangler.main is index.js
    assert.ok(report.traps.some((t) => t.id === "EB001"));
    assert.ok(report.summary.warnings.some((w) => w.includes("out-of-root")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("F1: unbundled third-party imports downgrade status to warn and surface across terminal/markdown/HTML", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eb-unbundled-"));
  try {
    fs.writeFileSync(path.join(tmp, "wrangler.toml"), 'name = "hono-worker"\nmain = "src/index.ts"\n', "utf8");
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "src", "index.ts"),
      'import { Hono } from "hono";\nimport { z } from "zod";\nexport default new Hono();\n',
      "utf8"
    );

    const report = analyzeProject({ cwd: tmp });
    assert.deepEqual(report.bundle.unbundledImports, ["hono", "zod"]);
    assert.equal(report.summary.status, "warn");
    assert.ok(report.summary.warnings.some((w) => w.includes("Unbundled source estimate") && w.includes("hono")));

    const term = renderTerminal(report, { color: false });
    const md = renderMarkdown(report);
    const html = renderHtml(report);
    assert.ok(term.includes("Warnings") && term.includes("Unbundled source estimate"));
    assert.ok(md.includes("### Warnings") && md.includes("Unbundled source estimate"));
    assert.ok(html.includes("Analysis Warnings") && html.includes("Unbundled source estimate"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("M1 security: metafile rejects ../ path traversal and symlink escapes outside output root", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eb-sec-"));
  try {
    const outDir = path.join(tmp, "dist");
    fs.mkdirSync(outDir, { recursive: true });

    // Create an external secret file outside `dist/` with large distinct byte size
    const secretContent = "SECRET_TOKEN_DATA_".repeat(1500);
    const secretFile = path.join(tmp, "secret-worker.js");
    fs.writeFileSync(secretFile, secretContent, "utf8");

    // Also create a symlink inside `dist/` pointing to the external secret file
    const symlinkPath = path.join(outDir, "escaped-link.js");
    fs.symlinkSync(secretFile, symlinkPath);

    const metaPath = path.join(outDir, "metafile.json");
    fs.writeFileSync(
      metaPath,
      JSON.stringify({
        inputs: {},
        outputs: {
          "../secret-worker.js": { bytes: 500, inputs: {} },
          "escaped-link.js": { bytes: 500, inputs: {} }
        }
      }),
      "utf8"
    );

    const res = analyzeMetafile(metaPath, { cwd: tmp, outdir: outDir });
    assert.equal(res.gzipMeasured, false);
    assert.equal(res.measuredOutputFiles, 0);
    assert.equal(res.estimatedOutputFiles, 2);
    // Must NOT have read the 27,000-byte external file; rawBytes must remain declared 500 + 500 = 1000
    assert.equal(res.totalRawBytes, 1000);
    assert.ok(res.warnings.length >= 2);
    assert.ok(res.warnings.some((w) => w.includes("path traversal")));
    assert.ok(res.warnings.some((w) => w.includes("symlink escape")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
