import { test } from "node:test";
import assert from "node:assert/strict";

import {
  alignDesktopTokenCounter,
  computeTokenLimit,
  fiveHourUsedPercent,
  TOKEN_LIMIT_IDLE_MAX_TOKENS,
} from "../core/quota/tokenlimit.ts";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

function outcome(
  windows: Record<string, { used?: number; remaining?: number; resetAt?: number; unit?: string }>,
  ok = true,
) {
  return {
    queryId: "lp",
    providerId: "p1",
    ok,
    fetchedAt: NOW,
    ...(ok
      ? {
          result: {
            windows: Object.fromEntries(
              Object.entries(windows).map(([key, reading]) => [
                key,
                { unit: "percent", ...reading },
              ]),
            ),
          },
        }
      : { error: "boom" }),
  } as unknown as Parameters<typeof computeTokenLimit>[0]["outcome"];
}

const usage = (used: number) => ({ used, windowStartMs: NOW - HOUR });

test("等效额度：按 Desktop 计数器 / 5h 已用比例反推", () => {
  const resetAt = NOW + 2_360_000;
  const result = computeTokenLimit({
    outcome: outcome({
      "5h": { remaining: 20, resetAt }, // 已用 80
      "7d": { remaining: 53, resetAt: NOW + 3 * 24 * HOUR },
    }),
    desktopUsage: usage(2_808_189),
    warningPercent: 75,
  });

  assert.ok(result);
  assert.equal(result.windowHours, 5);
  assert.equal(result.warningPercent, 75);
  // 窗口起点 = 供应商 resetAt − 5h（写进 Desktop 计数器文件做精确对齐）
  assert.equal(result.windowStartMs, resetAt - 5 * HOUR);
  // cap = 2,808,189 / 0.8 × 1.05 ≈ 3,685,748 — Desktop 显示 ≈ 95%
  assert.equal(result.maxTokens, Math.ceil((2_808_189 / 0.8) * 1.05));
});

test("等效额度：只看 5h 窗口，7d 更紧也不参与", () => {
  const resetAt = NOW + HOUR;
  const result = computeTokenLimit({
    outcome: outcome({
      "5h": { remaining: 60, resetAt }, // 已用 40
      "7d": { remaining: 10, resetAt: NOW + 3 * 24 * HOUR }, // 已用 90，忽略
    }),
    desktopUsage: usage(1_000_000),
    warningPercent: 25,
  });
  assert.ok(result);
  assert.equal(result.windowHours, 5);
  assert.equal(result.windowStartMs, resetAt - 5 * HOUR);
  assert.equal(result.maxTokens, Math.ceil((1_000_000 / 0.4) * 1.05));
});

test("等效额度：未达到预警线时注入极大上限，不按计数器换算", () => {
  const resetAt = NOW + HOUR;
  const result = computeTokenLimit({
    outcome: outcome({ "5h": { remaining: 60, resetAt } }), // 已用 40 < 75
    desktopUsage: usage(2_808_189),
    warningPercent: 75,
  });
  assert.ok(result);
  assert.equal(result.maxTokens, TOKEN_LIMIT_IDLE_MAX_TOKENS);
  assert.equal(result.windowHours, 5);
  assert.equal(result.windowStartMs, resetAt - 5 * HOUR);
  assert.equal(result.warningPercent, 75);
});

test("等效额度：低于预警线时无需计数器也注入极大上限", () => {
  const result = computeTokenLimit({
    outcome: outcome({ "5h": { remaining: 60, resetAt: NOW + HOUR } }),
    desktopUsage: null,
    warningPercent: 75,
  });
  assert.ok(result);
  assert.equal(result.maxTokens, TOKEN_LIMIT_IDLE_MAX_TOKENS);
});

test("等效额度：查询失败、无 5h 窗口、无计数器、计数器为零时均返回 null", () => {
  const base = { warningPercent: 75 };
  assert.equal(
    computeTokenLimit({
      ...base,
      outcome: outcome({ "5h": { remaining: 10 } }, false),
      desktopUsage: usage(1000),
    }),
    null,
    "查询失败",
  );
  assert.equal(
    computeTokenLimit({
      ...base,
      outcome: outcome({ "7d": { remaining: 10, resetAt: NOW + HOUR } }),
      desktopUsage: usage(1000),
    }),
    null,
    "没有 5h 窗口（只有 7d）",
  );
  assert.equal(
    computeTokenLimit({
      ...base,
      outcome: outcome({ "5h": { remaining: 10, resetAt: NOW + HOUR } }),
      desktopUsage: null,
    }),
    null,
    "无计数器",
  );
  assert.equal(
    computeTokenLimit({
      ...base,
      outcome: outcome({ "5h": { remaining: 10, resetAt: NOW + HOUR } }),
      desktopUsage: usage(0),
    }),
    null,
    "计数为零（新窗口）",
  );
});

test("fiveHourUsedPercent：只取 5h 窗口的已用百分比", () => {
  assert.equal(
    fiveHourUsedPercent(
      outcome({
        "5h": { remaining: 80 },
        "7d": { remaining: 40 },
      }),
    ),
    20,
  );
  assert.equal(fiveHourUsedPercent(outcome({ "7d": { remaining: 40 } })), null, "无 5h 数据");
  assert.equal(fiveHourUsedPercent(outcome({}, true)), null);
  assert.equal(fiveHourUsedPercent(outcome({ "5h": { remaining: 10 } }, false)), null);
});

test("等效额度：5h 窗口缺 resetAt 时窗口起点缺省、小时数为周期", () => {
  const result = computeTokenLimit({
    outcome: outcome({ "5h": { remaining: 10 } }),
    desktopUsage: usage(1_000_000),
    warningPercent: 75,
  });
  assert.ok(result);
  assert.equal(result.windowHours, 5);
  assert.equal(result.windowStartMs, undefined);
});

test("计数器对齐：旧窗口已过期时计数归零，未过期保留", () => {
  const desired = NOW - 2 * HOUR;
  // 旧窗口起点在 6 小时前 → 起点 + 5h 已过期 → 归零
  assert.deepEqual(
    alignDesktopTokenCounter(
      { windowStartMs: NOW - 6 * HOUR, inputTokens: 500, outputTokens: 300 },
      desired,
      5,
      NOW,
    ),
    { windowStartMs: desired, inputTokens: 0, outputTokens: 0 },
  );
  // 旧窗口起点在 1 小时前 → 未过期 → 保留计数
  assert.deepEqual(
    alignDesktopTokenCounter(
      { windowStartMs: NOW - HOUR, inputTokens: 500, outputTokens: 300 },
      desired,
      5,
      NOW,
    ),
    { windowStartMs: desired, inputTokens: 500, outputTokens: 300 },
  );
});
