import assert from "node:assert/strict";
import test from "node:test";
import { analyzeCpuProfile } from "../src/startup-profile.mjs";

test("analyzeCpuProfile attributes self/total ms, excludes (idle)/(program) from startup CPU, and flags >400ms", () => {
  const profile = {
    nodes: [
      { id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: -1 }, children: [2, 3, 4, 5] },
      { id: 2, callFrame: { functionName: "(idle)", url: "", lineNumber: -1 } },
      { id: 3, callFrame: { functionName: "(program)", url: "", lineNumber: -1 } },
      { id: 4, callFrame: { functionName: "(garbage collector)", url: "", lineNumber: -1 } },
      {
        id: 5,
        callFrame: {
          functionName: "bootWorker",
          url: "file:///repo/src/index.ts",
          lineNumber: 10
        },
        children: [6, 7]
      },
      {
        id: 6,
        callFrame: {
          functionName: "initYogaWasm",
          url: "file:///repo/node_modules/@vercel/og/dist/index.js",
          lineNumber: 42
        }
      },
      {
        id: 7,
        callFrame: {
          functionName: "initCryptoPolyfill",
          url: "file:///repo/node_modules/unenv/runtime/node/crypto.mjs",
          lineNumber: 5
        }
      }
    ],
    // Microseconds: idle 90ms, program 10ms, GC 50ms, initYogaWasm 260ms, initCryptoPolyfill 120ms, bootWorker 30ms
    // Startup CPU = active (260 + 120 + 30 = 410ms) + GC (50ms) = 460ms -> FAIL (>400ms)
    samples: [2, 3, 4, 6, 7, 5],
    timeDeltas: [90_000, 10_000, 50_000, 260_000, 120_000, 30_000]
  };

  const res = analyzeCpuProfile(profile);
  assert.equal(res.idleMs, 90);
  assert.equal(res.programMs, 10);
  assert.equal(res.gcMs, 50);
  assert.equal(res.activeMs, 410);
  assert.equal(res.totalStartupMs, 460);
  assert.equal(res.status, "fail");
  assert.equal(res.topFunctions[0].functionName, "initYogaWasm");
  assert.equal(res.topFunctions[0].packageName, "@vercel/og");
  assert.equal(res.topFunctions[0].selfMs, 260);

  const boot = res.topFunctions.find((f) => f.functionName === "bootWorker");
  assert.equal(boot.selfMs, 30);
  assert.equal(boot.totalMs, 410); // 30 self + 260 child + 120 child
});

test("analyzeCpuProfile handles missing timeDeltas cleanly using startTime/endTime span", () => {
  const profile = {
    startTime: 1_000_000,
    endTime: 1_300_000, // 300ms span across 3 samples = 100ms each
    nodes: [
      { id: 1, callFrame: { functionName: "(root)", url: "" }, children: [2] },
      { id: 2, callFrame: { functionName: "initRouter", url: "src/router.ts", lineNumber: 4 } }
    ],
    samples: [2, 2, 2]
  };

  const res = analyzeCpuProfile(profile);
  assert.equal(res.totalStartupMs, 300);
  assert.equal(res.status, "warn"); // >= 250ms warn, <= 400ms fail
  assert.equal(res.topFunctions[0].selfMs, 300);
});

test("analyzeCpuProfile handles hitCount-only profiles without samples array", () => {
  const profile = {
    startTime: 0,
    endTime: 100_000, // 100ms
    nodes: [
      { id: 1, callFrame: { functionName: "(root)", url: "" }, hitCount: 0, children: [2] },
      { id: 2, callFrame: { functionName: "parseSchema", url: "node_modules/zod/index.js", lineNumber: 1 }, hitCount: 10 }
    ]
  };

  const res = analyzeCpuProfile(profile);
  assert.equal(res.totalStartupMs, 100);
  assert.equal(res.status, "pass");
  assert.equal(res.topPackages[0].name, "zod");
});

test("analyzeCpuProfile handles cyclic node references safely without infinite loops", () => {
  const profile = {
    nodes: [
      { id: 1, callFrame: { functionName: "a", url: "src/a.js", lineNumber: 1 }, children: [2] },
      { id: 2, callFrame: { functionName: "b", url: "src/b.js", lineNumber: 2 }, children: [1] }
    ],
    samples: [2],
    timeDeltas: [25_000]
  };
  const res = analyzeCpuProfile(profile);
  assert.equal(res.totalStartupMs, 25);
  assert.equal(res.topFunctions.length, 2);
});
