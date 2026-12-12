// Realistic 60-second demo dataset reproducing a real OpenNext + Cloudflare Workers
// Free-tier 3 MiB breach caused by bundled `@vercel/og` (opennextjs-cloudflare#1376),
// `nodejs_compat` / `unenv` polyfill overhead, 438 ms cold-start `.cpuprofile`, and EB001-EB005 traps.

import { buildReport } from "./analyzer.mjs";
import { resolveBudget } from "./config.mjs";
import { round } from "./format.mjs";

export function buildDemoReport(options = {}) {
  const budget = resolveBudget({
    plan: options.plan || "free",
    maxGzipBytes: options.maxGzipBytes,
    maxStartupMs: options.maxStartupMs,
    maxTraps: options.maxTraps
  });

  const rawPackages = [
    {
      name: "next (opennext server)",
      category: "package",
      isPolyfill: false,
      rawBytes: 3_420_000,
      gzipBytes: 968_400,
      filesCount: 84,
      samplePaths: ["node_modules/next/dist/compiled/next-server/app-page.runtime.prod.js"]
    },
    {
      name: "@vercel/og",
      category: "wasm",
      isPolyfill: false,
      rawBytes: 1_486_000,
      gzipBytes: 754_200,
      filesCount: 4,
      samplePaths: [
        "node_modules/@vercel/og/dist/yoga.wasm",
        "node_modules/@vercel/og/dist/noto-sans-v27-latin-regular.ttf"
      ]
    },
    {
      name: "unenv (nodejs_compat)",
      category: "polyfill",
      isPolyfill: true,
      rawBytes: 1_512_000,
      gzipBytes: 428_600,
      filesCount: 62,
      samplePaths: ["node_modules/unenv/runtime/node/crypto/index.mjs"]
    },
    {
      name: "app code",
      category: "app",
      isPolyfill: false,
      rawBytes: 1_390_000,
      gzipBytes: 392_100,
      filesCount: 47,
      samplePaths: [".open-next/server-functions/default/index.mjs", "src/app/api/sync/route.ts"]
    },
    {
      name: "lucide-react",
      category: "package",
      isPolyfill: false,
      rawBytes: 1_140_000,
      gzipBytes: 298_500,
      filesCount: 19,
      samplePaths: ["node_modules/lucide-react/dist/esm/lucide-react.js"]
    },
    {
      name: "@aws-sdk/client-s3",
      category: "package",
      isPolyfill: false,
      rawBytes: 985_000,
      gzipBytes: 264_800,
      filesCount: 38,
      samplePaths: ["node_modules/@aws-sdk/client-s3/dist-es/S3Client.js"]
    },
    {
      name: "lodash",
      category: "package",
      isPolyfill: false,
      rawBytes: 724_000,
      gzipBytes: 218_400,
      filesCount: 1,
      samplePaths: ["node_modules/lodash/lodash.js"]
    },
    {
      name: "zod",
      category: "package",
      isPolyfill: false,
      rawBytes: 398_000,
      gzipBytes: 118_900,
      filesCount: 12,
      samplePaths: ["node_modules/zod/lib/index.mjs"]
    },
    {
      name: "react-dom",
      category: "package",
      isPolyfill: false,
      rawBytes: 312_000,
      gzipBytes: 96_400,
      filesCount: 6,
      samplePaths: ["node_modules/react-dom/cjs/react-dom-server.edge.production.js"]
    },
    {
      name: "intl-currency-map.json",
      category: "asset",
      isPolyfill: false,
      rawBytes: 184_000,
      gzipBytes: 45_820,
      filesCount: 1,
      samplePaths: ["src/data/intl-currency-map.json"]
    }
  ];

  const totalRawBytes = rawPackages.reduce((s, p) => s + p.rawBytes, 0);
  const totalGzipBytes = rawPackages.reduce((s, p) => s + p.gzipBytes, 0); // 3,586,120 bytes (3.42 MiB)

  const packages = rawPackages.map((p) => ({
    ...p,
    gzipSharePct: round((p.gzipBytes / totalGzipBytes) * 100, 2),
    compressionRatio: round(p.gzipBytes / p.rawBytes, 3)
  }));

  const categories = {
    package: { rawBytes: 0, gzipBytes: 0 },
    polyfill: { rawBytes: 0, gzipBytes: 0 },
    wasm: { rawBytes: 0, gzipBytes: 0 },
    asset: { rawBytes: 0, gzipBytes: 0 },
    app: { rawBytes: 0, gzipBytes: 0 }
  };
  for (const p of packages) {
    categories[p.category].rawBytes += p.rawBytes;
    categories[p.category].gzipBytes += p.gzipBytes;
  }

  const bundle = {
    mode: "demo-metafile",
    sourcePath: ".open-next/metafile.json",
    framework: "opennext",
    gzipMeasured: true,
    measuredOutputFiles: 2,
    estimatedOutputFiles: 0,
    totalRawBytes,
    totalGzipBytes,
    compressionRatio: round(totalGzipBytes / totalRawBytes, 3),
    polyfillGzipBytes: categories.polyfill.gzipBytes,
    wasmGzipBytes: categories.wasm.gzipBytes,
    assetGzipBytes: categories.asset.gzipBytes,
    appGzipBytes: categories.app.gzipBytes,
    packageGzipBytes: categories.package.gzipBytes,
    usesNodeBuiltins: true,
    categories,
    files: [
      {
        path: ".open-next/worker.js",
        resolvedPath: null,
        rawBytes: totalRawBytes - 1_486_000,
        gzipBytes: totalGzipBytes - 754_200,
        measured: true,
        category: "bundle"
      },
      {
        path: ".open-next/assets/yoga.wasm",
        resolvedPath: null,
        rawBytes: 1_486_000,
        gzipBytes: 754_200,
        measured: true,
        category: "wasm"
      }
    ],
    packages,
    detectedPackages: packages.filter((p) => p.category !== "app").map((p) => p.name)
  };

  const startup = {
    sourcePath: "worker-startup.cpuprofile",
    sampleCount: 412,
    totalStartupMs: 438.4,
    activeMs: 396.2,
    gcMs: 42.2,
    programMs: 14.5,
    idleMs: 28.0,
    maxStartupMs: budget.maxStartupMs,
    warnStartupMs: budget.warnStartupMs,
    budgetPct: round((438.4 / budget.maxStartupMs) * 100, 1),
    status: 438.4 > budget.maxStartupMs ? "fail" : "warn",
    topFunctions: [
      {
        functionName: "initYogaWasm",
        url: "node_modules/@vercel/og/dist/index.edge.js",
        line: 142,
        packageName: "@vercel/og",
        category: "wasm",
        selfMs: 118.4,
        totalMs: 142.6,
        sharePct: 27.0
      },
      {
        functionName: "bootstrapNodeCompat",
        url: "node_modules/unenv/runtime/node/crypto/index.mjs",
        line: 18,
        packageName: "unenv (nodejs_compat)",
        category: "polyfill",
        selfMs: 74.8,
        totalMs: 89.2,
        sharePct: 17.1
      },
      {
        functionName: "runInContext",
        url: "node_modules/lodash/lodash.js",
        line: 1455,
        packageName: "lodash",
        category: "package",
        selfMs: 56.2,
        totalMs: 64.1,
        sharePct: 12.8
      },
      {
        functionName: "new S3Client",
        url: "src/lib/storage.ts",
        line: 12,
        packageName: "@aws-sdk/client-s3",
        category: "package",
        selfMs: 48.6,
        totalMs: 59.8,
        sharePct: 11.1
      },
      {
        functionName: "(garbage collector)",
        url: "(native)",
        packageName: "v8 / runtime",
        category: "runtime",
        selfMs: 42.2,
        totalMs: 42.2,
        sharePct: 9.6
      },
      {
        functionName: "registerAppRoutes",
        url: "node_modules/next/dist/compiled/next-server/app-page.runtime.prod.js",
        line: 3102,
        packageName: "next (opennext server)",
        category: "package",
        selfMs: 36.4,
        totalMs: 52.0,
        sharePct: 8.3
      },
      {
        functionName: "compileIconTable",
        url: "node_modules/lucide-react/dist/esm/lucide-react.js",
        line: 44,
        packageName: "lucide-react",
        category: "package",
        selfMs: 28.9,
        totalMs: 31.5,
        sharePct: 6.6
      },
      {
        functionName: "parseCurrencyLocaleTable",
        url: "src/lib/i18n.ts",
        line: 27,
        packageName: "app code",
        category: "app",
        selfMs: 19.3,
        totalMs: 24.4,
        sharePct: 4.4
      },
      {
        functionName: "buildZodSchemas",
        url: "src/lib/schemas.ts",
        line: 8,
        packageName: "zod",
        category: "package",
        selfMs: 13.6,
        totalMs: 18.2,
        sharePct: 3.1
      }
    ],
    topPackages: [
      { name: "@vercel/og", category: "wasm", selfMs: 118.4, sharePct: 27.0, functionsCount: 3 },
      { name: "unenv (nodejs_compat)", category: "polyfill", selfMs: 74.8, sharePct: 17.1, functionsCount: 9 },
      { name: "lodash", category: "package", selfMs: 56.2, sharePct: 12.8, functionsCount: 2 },
      { name: "@aws-sdk/client-s3", category: "package", selfMs: 48.6, sharePct: 11.1, functionsCount: 4 },
      { name: "v8 / runtime", category: "runtime", selfMs: 42.2, sharePct: 9.6, functionsCount: 1 },
      { name: "next (opennext server)", category: "package", selfMs: 36.4, sharePct: 8.3, functionsCount: 7 },
      { name: "lucide-react", category: "package", selfMs: 28.9, sharePct: 6.6, functionsCount: 1 },
      { name: "app code", category: "app", selfMs: 19.3, sharePct: 4.4, functionsCount: 4 },
      { name: "zod", category: "package", selfMs: 13.6, sharePct: 3.1, functionsCount: 2 }
    ]
  };

  const traps = [
    {
      id: "EB001",
      severity: "high",
      title: "Dynamic code generation (`eval` / `new Function`)",
      file: "src/lib/template-engine.ts",
      line: 38,
      message:
        "Detected `new Function()` which triggers `EvalError: Code generation from strings disallowed` in Cloudflare Workers (opennextjs-cloudflare#1155).",
      fix: "Replace dynamic codegen with a precompiled template table; do not rely on `allow_eval_during_startup`.",
      reference: "https://github.com/opennextjs/opennextjs-cloudflare/issues/1155"
    },
    {
      id: "EB002",
      severity: "high",
      title: "Unbounded `Promise.all(.map(fetch))` subrequest fan-out",
      file: "src/app/api/sync/route.ts",
      line: 44,
      message:
        "Unbounded parallel `fetch()` fan-out inside `Promise.all` risks hitting Cloudflare Workers' subrequest limit (50 Free / 1,000 Paid per invocation).",
      fix: "Chunk requests into bounded batches (<= 10 concurrent) or cache catalog lookups in KV."
    },
    {
      id: "EB005",
      severity: "high",
      title: "Heavy / edge-hostile dependency in bundle: `@vercel/og`",
      file: ".open-next/metafile.json",
      line: null,
      packageName: "@vercel/og",
      message:
        "Bundles yoga.wasm + Noto Sans font (+736.5 KiB gzipped), pushing the Worker over the Free 3 MiB limit (opennextjs-cloudflare#1376, #1211).",
      fix: "Remove unused OG image routes from the Worker bundle, or offload OG rendering to a dedicated service."
    },
    {
      id: "EB003",
      severity: "medium",
      title: "Heavy top-level SDK client initialization",
      file: "src/lib/storage.ts",
      line: 12,
      message:
        "Instantiating `new S3Client()` unconditionally at module scope runs during Worker cold start (+48.6 ms CPU).",
      fix: "Lazily create and memoize the S3 client inside a `getStorageClient(env)` factory on first request."
    },
    {
      id: "EB004",
      severity: "medium",
      title: "Fire-and-forget async I/O without `await` or `ctx.waitUntil()`",
      file: "src/worker.ts",
      line: 67,
      message:
        "Unawaited `fetch()` telemetry call inside `fetch()` handler is silently aborted when the Response returns.",
      fix: "Wrap background telemetry calls in `ctx.waitUntil(sendTelemetry(...))`."
    },
    {
      id: "EB005",
      severity: "medium",
      title: "Heavy / edge-hostile dependency: `lodash`",
      file: "src/lib/formatters.ts",
      line: 3,
      packageName: "lodash",
      message:
        "CommonJS `lodash` resists tree-shaking (+213.3 KiB gzipped) and adds 56.2 ms cold-start parse cost.",
      fix: "Replace with native ES2024 methods or single-function imports from `es-toolkit` / `lodash-es`."
    }
  ];

  const wrangler = {
    found: true,
    configPath: "wrangler.jsonc",
    configFormat: "jsonc",
    name: "acme-storefront",
    compatibilityDate: "2026-11-15",
    compatibilityFlags: ["nodejs_compat"],
    hasNodejsCompat: true,
    bindingsCount: 3
  };

  return buildReport({
    project: {
      name: "acme-storefront",
      framework: "opennext"
    },
    wrangler,
    budget,
    bundle,
    startup,
    traps
  });
}
