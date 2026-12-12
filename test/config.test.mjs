import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  classifyConfigFile,
  loadEdgebudgetConfig,
  loadWranglerConfig,
  parseJsonc,
  parseToml,
  PLANS,
  resolveBudget
} from "../src/config.mjs";
import { runCli } from "../src/cli.mjs";

test("parseJsonc strips line/block comments and trailing commas while preserving URLs in strings", () => {
  const raw = `{
    // Worker identity
    "name": "edge-app",
    "homepage": "https://example.com//not-a-comment/*still-string*/",
    /* compatibility flags */
    "compatibility_flags": [
      "nodejs_compat",
    ],
    "limits": {
      "cpu_ms": 50,
    },
  }`;
  const parsed = parseJsonc(raw);
  assert.equal(Object.getPrototypeOf(parsed), null);
  assert.equal(parsed.name, "edge-app");
  assert.equal(parsed.homepage, "https://example.com//not-a-comment/*still-string*/");
  assert.deepEqual(parsed.compatibility_flags, ["nodejs_compat"]);
  assert.equal(parsed.limits.cpu_ms, 50);
});

test("parseJsonc neutralizes __proto__ / constructor keys", () => {
  const parsed = parseJsonc('{"__proto__":{"polluted":true},"name":"safe"}');
  assert.equal(Object.getPrototypeOf(parsed), null);
  assert.equal(parsed.name, "safe");
  assert.equal(({}).polluted, undefined);
});

test("parseToml parses wrangler.toml sections, [[kv_namespaces]], multiline arrays, and inline tables", () => {
  const toml = `
# Top comment
name = "my-worker"
main = "src/index.ts"
compatibility_date = "2026-11-01"
compatibility_flags = [
  "nodejs_compat", # enable node compat
  "streams_enable_constructors"
]

[limits]
cpu_ms = 50

[assets]
directory = "./public"

[[kv_namespaces]]
binding = "CACHE"
id = "abc123"

[[kv_namespaces]]
binding = "SESSIONS"
id = "def456"

[vars]
meta = { env = "prod", retries = 3 }
`;
  const parsed = parseToml(toml);
  assert.equal(Object.getPrototypeOf(parsed), null);
  assert.equal(parsed.name, "my-worker");
  assert.equal(parsed.main, "src/index.ts");
  assert.deepEqual(parsed.compatibility_flags, ["nodejs_compat", "streams_enable_constructors"]);
  assert.equal(parsed.limits.cpu_ms, 50);
  assert.equal(parsed.assets.directory, "./public");
  assert.equal(parsed.kv_namespaces.length, 2);
  assert.equal(parsed.kv_namespaces[0].binding, "CACHE");
  assert.equal(parsed.kv_namespaces[1].id, "def456");
  assert.equal(parsed.vars.meta.env, "prod");
  assert.equal(parsed.vars.meta.retries, 3);
});

test("parseToml ignores prototype pollution keys safely", () => {
  const parsed = parseToml(`
[__proto__]
polluted = true
name = "ok"
`);
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.getPrototypeOf(parsed), null);
});

test("loadWranglerConfig prefers wrangler.jsonc over wrangler.toml and extracts nodejs_compat", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eb-cfg-"));
  try {
    fs.writeFileSync(path.join(tmp, "wrangler.toml"), 'name = "toml-worker"\n', "utf8");
    fs.writeFileSync(
      path.join(tmp, "wrangler.jsonc"),
      '{\n  "name": "jsonc-worker",\n  "compatibility_flags": ["nodejs_compat"],\n  "kv_namespaces": [{"binding":"KV","id":"1"}]\n}\n',
      "utf8"
    );
    const cfg = loadWranglerConfig(tmp);
    assert.equal(cfg.found, true);
    assert.equal(cfg.configFormat, "jsonc");
    assert.equal(cfg.name, "jsonc-worker");
    assert.equal(cfg.hasNodejsCompat, true);
    assert.equal(cfg.bindingsCount, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("resolveBudget applies Free (3 MiB) and Paid (10 MiB) presets plus .edgebudget.json and CLI overrides", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eb-budget-"));
  try {
    fs.writeFileSync(
      path.join(tmp, ".edgebudget.json"),
      JSON.stringify({
        plan: "paid",
        warnPct: 75,
        maxStartupMs: 350,
        maxTraps: 2,
        ignorePackages: ["lodash"]
      }),
      "utf8"
    );
    const fileConfig = loadEdgebudgetConfig(tmp);
    assert.equal(fileConfig.found, true);

    const fromFile = resolveBudget({ fileConfig });
    assert.equal(fromFile.plan, "paid");
    assert.equal(fromFile.maxGzipBytes, PLANS.paid.maxGzipBytes);
    assert.equal(fromFile.maxGzipBytes, 10_485_760);
    assert.equal(fromFile.maxStartupMs, 350);
    assert.equal(fromFile.maxTraps, 2);
    assert.deepEqual(fromFile.ignorePackages, ["lodash"]);

    const overridden = resolveBudget({
      plan: "free",
      maxGzipBytes: 2_000_000,
      fileConfig
    });
    assert.equal(overridden.plan, "free");
    assert.equal(overridden.maxGzipBytes, 2_000_000);
    assert.equal(overridden.freeMaxGzipBytes, 3_145_728);
    assert.equal(overridden.subrequestLimit, 50);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("M2: parseToml throws controlled syntax error (never TypeError) on invalid table/scalar/array conflicts", () => {
  const badCases = [
    "nums = [1, 2]\n[nums.x]\nv = 1\n",
    'name = "worker"\n[name.sub]\nk = 1\n',
    'kv_namespaces = "not-an-array"\n[[kv_namespaces]]\nbinding = "KV"\n'
  ];

  for (const raw of badCases) {
    assert.throws(
      () => parseToml(raw),
      (err) => {
        assert.ok(err instanceof Error);
        assert.ok(!(err instanceof TypeError), `Expected controlled Error, got TypeError: ${err.message}`);
        assert.match(err.message, /TOML parse error at line \d+/);
        return true;
      }
    );
  }
});

test("M3: classifyConfigFile routes by extension and schema keys (not filename substring)", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "eb-classify-"));
  try {
    const weirdWrangler = path.join(tmp, "edgebudget-wrangler.toml");
    fs.writeFileSync(weirdWrangler, 'name = "edgebudget-named-worker"\nmain = "worker.js"\n', "utf8");
    fs.writeFileSync(path.join(tmp, "worker.js"), "export default { fetch() { return new Response('ok'); } };\n", "utf8");

    const customBudget = path.join(tmp, "budget-rules.json");
    fs.writeFileSync(customBudget, JSON.stringify({ plan: "paid", maxGzipBytes: 5000000 }), "utf8");

    const customWranglerJson = path.join(tmp, "cf-deploy.jsonc");
    fs.writeFileSync(customWranglerJson, '{ "name": "w", "compatibility_date": "2026-11-01" }', "utf8");

    assert.equal(classifyConfigFile(weirdWrangler), "wrangler");
    assert.equal(classifyConfigFile(customBudget), "edgebudget");
    assert.equal(classifyConfigFile(customWranglerJson), "wrangler");

    // End-to-end CLI check with `--config edgebudget-wrangler.toml`
    let out = "";
    let err = "";
    const code = await runCli(
      ["check", "--config", weirdWrangler, "--json", "--no-fail"],
      {
        cwd: tmp,
        stdout: { write: (s) => { out += s; } },
        stderr: { write: (s) => { err += s; } }
      }
    );
    assert.equal(code, 0, `stderr was: ${err}`);
    const parsed = JSON.parse(out);
    assert.equal(parsed.project.name, "edgebudget-named-worker");
    assert.equal(parsed.project.configFormat, "toml");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
