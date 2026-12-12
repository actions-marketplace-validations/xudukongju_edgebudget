# edgebudget

**Zero-dependency Cloudflare Workers, OpenNext, and Vite bundle-size (level-9 gzip), `nodejs_compat` polyfill, V8 cold-start `.cpuprofile`, and static edge-trap budget gate.**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-339933.svg)](package.json)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-2f6f4e.svg)](package.json)

![edgebudget interactive offline HTML report](docs/preview.png)

## Why `edgebudget`?

Modern `wrangler` (`4.173+`) already bundles your Worker (`wrangler deploy --dry-run --outdir ... --metafile`) and captures raw V8 startup profiles (`wrangler check startup`). What is missing in day-to-day PRs and CI is an automated **Cloudflare-native budget gate**:

- **True level-9 gzip attribution**: Measures exact `zlib.gzipSync(buf, { level: 9 })` bytes against Cloudflare Workers **Free (3 MiB)** and **Paid (10 MiB)** script limits and attributes every byte to individual npm packages, `nodejs_compat` / `unenv` polyfills, WASM/fonts, and app code.
- **Works with or without an esbuild metafile**: Inspect `metafile.json` directly, scan `.open-next/`, `dist/`, or `@cloudflare/vite-plugin` output directories, traverse unbundled local relative Worker import graphs (with explicit warnings when unbundled npm imports require a bundler), or pass `--run-wrangler` to invoke local `wrangler deploy --dry-run` safely inside an auto-cleaned temporary directory.
- **V8 `.cpuprofile` cold-start hotspots**: Parses `worker-startup.cpuprofile` into self-time and inclusive total-time Top-10 functions/packages against Cloudflare's **400 ms startup CPU limit** (excluding `(idle)` / `(program)` wait).
- **Static Edge Runtime Traps (`EB001`–`EB005`)**: Catches `eval` / `new Function` (`EvalError`, `opennextjs-cloudflare#1155`), unbounded `Promise.all(.map(fetch))` subrequest fan-out (Free 50 / Paid 1,000 cap), heavy top-level SDK/Intl initialization, fire-and-forget async I/O missing `await` / `ctx.waitUntil()`, and edge-hostile dependencies (`@vercel/og`, `lodash`, `moment`, `aws-sdk`, `sharp`, `puppeteer`, unused `nodejs_compat`).
- **PR regression diff (`edgebudget diff`)**: Compares `before.json` vs `after.json` with per-package gzip deltas, startup CPU ms shifts, added/fixed traps, and `--fail-on-increase <kb>`.
- **Zero runtime dependencies**: Pure Node.js `>=20` ESM CLI + GitHub Marketplace Action (`using: "node24"`) + offline single-file SVG treemap HTML report.

---

## 60-Second Demo

Run a realistic OpenNext + Cloudflare Worker Free-tier breach scenario (`@vercel/og` + `nodejs_compat` bloat + 438 ms cold-start `.cpuprofile` + `EB001`–`EB005` traps) without installing anything:

```bash
npx edgebudget demo
npx edgebudget demo --html ./edgebudget-report.html
```

Sample terminal output:

```text
edgebudget v0.1.0  acme-storefront  [FAIL]
  Framework: opennext | Plan: Cloudflare Workers Free (3.00 MiB) | Mode: demo-metafile

  Gzipped Bundle : 3.42 MiB (level-9 gzip, raw 11.02 MiB)
  Budget Meter   : [##########################] 114.0%  (+430.1 KiB over cap)
  Plan Tiers     : Free 3 MiB = 114.0% | Paid 10 MiB = 34.2%
  Polyfills      : 418.6 KiB (12.0% of gzipped bundle)
  Startup CPU    : 438.4 ms / 400.0 ms  (active 396.2 ms, gc 42.2 ms, idle 28.0 ms)
  Edge Traps     : 6 total (3 high, 3 medium)
```

---

## CLI Usage

```bash
# 1. Inspect an esbuild metafile from wrangler dry-run (recommended for exact package attribution)
npx wrangler deploy --dry-run --outdir .edge-out --metafile .edge-out/metafile.json
npx edgebudget --metafile .edge-out/metafile.json --outdir .edge-out --plan free --html report.html
# (`--html-out <path>` is accepted as an alias for `--html <path>`)

# 2. Scan an OpenNext, Vite, or Pages build directory directly (no metafile required)
npx edgebudget --dir .open-next --plan free
npx edgebudget --dir dist --plan paid

# 3. Combine bundle attribution with a V8 startup .cpuprofile from `wrangler check startup`
npx edgebudget --metafile .edge-out/metafile.json --cpuprofile worker-startup.cpuprofile

# 4. One-command safe local wrangler dry-run (uses a temporary dir and cleans up automatically)
npx edgebudget --run-wrangler --plan free

# 5. Compare two builds in CI and fail if gzipped size grew by more than 50 KiB
npx edgebudget --dir dist --json-out before.json
# ... make changes & rebuild ...
npx edgebudget --dir dist --json-out after.json
npx edgebudget diff before.json after.json --fail-on-increase 50kb --format markdown
```

### Configuration (`.edgebudget.json` & `wrangler.jsonc` / `wrangler.toml`)

`edgebudget` automatically reads `wrangler.jsonc`, `wrangler.json`, or `wrangler.toml` (with a zero-dependency null-prototype parser) and optional `.edgebudget.json` overrides:

```json
{
  "plan": "free",
  "maxGzipBytes": 2800000,
  "warnPct": 80,
  "maxStartupMs": 400,
  "maxTraps": 0,
  "ignorePackages": []
}
```

### Static Edge Runtime Trap Rules

| Rule | Severity | What It Catches | Why It Matters on Cloudflare Workers |
| --- | --- | --- | --- |
| `EB001` | High | `eval(`, `new Function(`, bare `Function(` | Triggers `EvalError: Code generation from strings disallowed` (`opennextjs-cloudflare#1155`). |
| `EB002` | High | Unbounded `Promise.all(.map(fetch))` | Risks hitting Cloudflare's per-invocation subrequest cap (50 Free / 1,000 Paid). |
| `EB003` | Medium | Top-level SDK clients (`new S3Client`, `new OpenAI`) or `Intl`/regex loops at module scope | Runs synchronously during cold start against the 400 ms startup CPU limit. |
| `EB004` | Medium | Unawaited `fetch()` or KV/D1/Queue writes inside `fetch()` handler | Silently aborted as soon as the `Response` returns unless wrapped in `await` or `ctx.waitUntil()`. |
| `EB005` | High / Med | Heavyweight / native-addon deps (`@vercel/og`, `aws-sdk`, `lodash`, `moment`, `sharp`, `puppeteer`) or unused `nodejs_compat` | Breaks the 3 MiB Free cap or crashes in V8 isolates; reports lightweight edge-native replacements. |

---

## GitHub Marketplace Action (`using: "node24"`)

Add `edgebudget` to any pull request workflow to post a Markdown budget summary + Mermaid breakdown chart in `$GITHUB_STEP_SUMMARY`, compare against a baseline JSON, and enforce Free/Paid caps:

```yaml
name: Worker Budget Gate

on:
  pull_request:
    branches: [main]

permissions:
  contents: read

jobs:
  edgebudget:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "24"
      - run: npm ci
      - run: npx wrangler deploy --dry-run --outdir .edge-out --metafile .edge-out/metafile.json

      - name: Run edgebudget
        id: budget
        uses: xudukongju/edgebudget@v0.1.0
        with:
          plan: free
          metafile: .edge-out/metafile.json
          cpuprofile: worker-startup.cpuprofile
          baseline-path: .github/edgebudget-baseline.json
          fail-on-budget: "true"
          post-summary: "true"
          html-out: edgebudget-report.html
```

**Action Outputs**: `gzip-bytes`, `budget-pct`, `status` (`pass`/`warn`/`fail`), `trap-count`, `report-path`.

---

## 中文简介

`edgebudget` 是面向 **Cloudflare Workers / OpenNext / `@cloudflare/vite-plugin`** 的零依赖包体与冷启动预算门禁工具（纯 Node.js `>=20` ESM，包含 CLI、GitHub Marketplace Action 与离线交互式 SVG Treemap HTML 报告）。

它直接建立在 `wrangler` 原生产物（`--dry-run --metafile`、`wrangler check startup` `.cpuprofile`）与构建输出目录（`.open-next/`、`dist/`）之上，补齐官方未内置的 CI 预算闭环：

1. **真实 level-9 gzip 归因**：对照 Cloudflare Free（3 MiB）/ Paid（10 MiB）上限，将每一字节归因到具体 npm 包、`nodejs_compat` / `unenv` polyfill、WASM/字体资源与业务代码。
2. **冷启动 `.cpuprofile` 热点排名**：解析 V8 `.cpuprofile`，按函数和包统计 self-time / total-time，对照 400 ms 启动 CPU 上限。
3. **5 类边缘运行时静态陷阱检查（`EB001`–`EB005`）**：拦截 `eval`/`new Function`、`Promise.all(.map(fetch))` 无界并发扇出、顶层重型 SDK 初始化、缺少 `ctx.waitUntil()` 的悬空异步写入，以及 `@vercel/og` / `lodash` / `sharp` 等重型或不兼容依赖。
4. **PR 回归对比（`edgebudget diff`）**：输出包体增减、启动耗时变化与新增/修复陷阱，支持 `--fail-on-increase 50kb` 门禁。

```bash
# 零配置 60 秒体验（OpenNext + Cloudflare Workers 3.42 MiB 超限示例）
npx edgebudget demo --html ./edgebudget-report.html

# 扫描本地构建产物目录
npx edgebudget --dir dist --plan free
```

---

## License

MIT © 2026 [xudukongju](LICENSE)
