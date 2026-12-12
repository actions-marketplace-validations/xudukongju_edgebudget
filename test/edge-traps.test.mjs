import assert from "node:assert/strict";
import test from "node:test";
import {
  extractModuleSpecifiers,
  lexStripJs,
  scanCodeForEdgeTraps,
  scanEdgeTraps,
  stripCommentsAndStrings
} from "../src/edge-traps.mjs";

test("stripCommentsAndStrings preserves exact line numbers while neutralizing strings and comments", () => {
  const src = [
    "// eval('should ignore')",
    "/* new Function('ignore') */",
    'const s = "eval(1) Promise.all(a.map(x => fetch(x)))";',
    "const x = eval(userInput);"
  ].join("\n");

  const stripped = stripCommentsAndStrings(src);
  assert.equal(stripped.split("\n").length, 4);
  const findings = scanCodeForEdgeTraps(src, "src/test.ts");
  assert.equal(findings.length, 1);
  assert.equal(findings[0].id, "EB001");
  assert.equal(findings[0].line, 4);
});

test("EB001 detects eval and new Function while ignoring property .eval() calls", () => {
  const code = `
    const safe = obj.eval("x");
    const fn = new Function("a", "return a + 1");
  `;
  const findings = scanCodeForEdgeTraps(code, "src/dyn.ts").filter((f) => f.id === "EB001");
  assert.equal(findings.length, 1);
  assert.equal(findings[0].line, 3);
  assert.equal(findings[0].severity, "high");
});

test("EB002 flags unbounded Promise.all(.map(fetch)) and allows small bounded .slice(0, 5)", () => {
  const bad = `
    export async function syncAll(ids) {
      return Promise.all(ids.map((id) => fetch("https://api.example.com/" + id)));
    }
  `;
  const good = `
    export async function syncSmall(ids) {
      return Promise.all(ids.slice(0, 5).map((id) => fetch("https://api.example.com/" + id)));
    }
  `;
  const badHits = scanCodeForEdgeTraps(bad, "src/sync.ts").filter((f) => f.id === "EB002");
  const goodHits = scanCodeForEdgeTraps(good, "src/sync.ts").filter((f) => f.id === "EB002");
  assert.equal(badHits.length, 1);
  assert.equal(badHits[0].severity, "high");
  assert.equal(goodHits.length, 0);
});

test("EB003 flags heavy top-level SDK init & Intl loop but allows lazy initialization inside handler", () => {
  const bad = `
const s3 = new S3Client({ region: "auto" });
for (const locale of locales) {
  formatters[locale] = new Intl.DateTimeFormat(locale);
}
export default {
  async fetch() {
    return new Response("ok");
  }
};
`;
  const good = `
let client;
export default {
  async fetch() {
    client ??= new S3Client({ region: "auto" });
    return new Response("ok");
  }
};
`;
  const badHits = scanCodeForEdgeTraps(bad, "src/storage.ts").filter((f) => f.id === "EB003");
  const goodHits = scanCodeForEdgeTraps(good, "src/storage.ts").filter((f) => f.id === "EB003");
  assert.equal(badHits.length, 2);
  assert.equal(goodHits.length, 0);
});

test("EB004 flags fire-and-forget fetch/KV writes in fetch() handler but allows await and ctx.waitUntil", () => {
  const code = `
export default {
  async fetch(request, env, ctx) {
    await fetch("https://ok.example.com");
    ctx.waitUntil(fetch("https://bg.example.com"));
    fetch("https://leaked.example.com/telemetry");
    env.AUDIT_KV.put("last", "1");
    return new Response("done");
  }
};
`;
  const hits = scanCodeForEdgeTraps(code, "src/worker.ts").filter((f) => f.id === "EB004");
  assert.equal(hits.length, 2);
  assert.equal(hits[0].line, 6);
  assert.equal(hits[1].line, 7);
});

test("EB005 detects heavyweight edge-hostile packages and unused nodejs_compat, respecting ignorePackages", () => {
  const code = `
import { ImageResponse } from "@vercel/og";
import _ from "lodash";
`;
  const hits = scanCodeForEdgeTraps(code, "src/og.ts", {
    ignorePackages: new Set(["lodash"])
  });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, "EB005");
  assert.equal(hits[0].packageName, "@vercel/og");

  // Unused nodejs_compat check
  const traps = scanEdgeTraps({
    cwd: process.cwd(),
    bundle: {
      sourcePath: "dist/metafile.json",
      usesNodeBuiltins: false,
      polyfillGzipBytes: 120_000,
      detectedPackages: ["sharp"],
      files: []
    },
    wrangler: {
      found: true,
      configPath: "wrangler.jsonc",
      hasNodejsCompat: true
    }
  });
  assert.ok(traps.some((t) => t.id === "EB005" && t.packageName === "sharp"));
  assert.ok(traps.some((t) => t.id === "EB005" && t.packageName === "nodejs_compat"));
});

test("F2 adversarial: nested template literals & ${...} interpolation preserve real code and blank static text", () => {
  const nestedSrc = [
    "const safeStatic = `<span>eval(x) new Function('a')</span>`;",
    "const html = `<body>${rows.map((r) => `<tr>${r.name}</tr>`).join('')}</body>`;",
    "const leaked = eval(userInput);",
    "const interpolated = `result=${eval(dynamicExpr)}`;"
  ].join("\n");

  const { codeOnly } = lexStripJs(nestedSrc);
  assert.equal(codeOnly.split("\n").length, 4);

  const hits = scanCodeForEdgeTraps(nestedSrc, "src/template.ts").filter((f) => f.id === "EB001");
  assert.equal(hits.length, 2);
  assert.equal(hits[0].line, 3);
  assert.equal(hits[1].line, 4);
});

test("F2 adversarial: regex literals with // or eval() neither swallow code nor trigger false positives", () => {
  const regexSrc = [
    "const reSafe = /eval\\(1\\)|new Function\\(/g;",
    "const hasProto = /^\\/\\//.test(url); const bad = eval(payload);",
    "const charClass = /[//]/.test(url); const bad2 = new Function('return 1');",
    "const divThenEval = total / count / eval(expr);"
  ].join("\n");

  const hits = scanCodeForEdgeTraps(regexSrc, "src/regex.ts").filter((f) => f.id === "EB001");
  assert.equal(hits.length, 3);
  assert.equal(hits[0].line, 2);
  assert.equal(hits[1].line, 3);
  assert.equal(hits[2].line, 4);
});

test("F3 adversarial: commented-out imports/requires, strings, and TS import type do not trigger EB005", () => {
  const cleanSrc = [
    '// import _ from "lodash";',
    '/* const s = require("sharp"); import { ImageResponse } from "@vercel/og"; */',
    'const example = "import _ from \\"lodash\\"; require(\\"moment\\")";',
    'const tpl = `import x from "aws-sdk"`;',
    'import type { S3Client } from "@aws-sdk/client-s3";',
    "export default { fetch() { return new Response(example); } };"
  ].join("\n");

  const cleanHits = scanCodeForEdgeTraps(cleanSrc, "src/clean.ts").filter((f) => f.id === "EB005");
  assert.equal(cleanHits.length, 0);

  const multilineReal = [
    "import {",
    "  ImageResponse",
    '} from "@vercel/og";',
    'const mod = require("lodash");'
  ].join("\n");
  const specs = extractModuleSpecifiers(multilineReal);
  assert.deepEqual(
    specs.map((s) => s.specifier),
    ["@vercel/og", "lodash"]
  );
  const realHits = scanCodeForEdgeTraps(multilineReal, "src/real.ts").filter((f) => f.id === "EB005");
  assert.equal(realHits.length, 2);
  assert.equal(realHits[0].packageName, "@vercel/og");
  assert.equal(realHits[1].packageName, "lodash");
});
