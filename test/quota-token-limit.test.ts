import { test } from "node:test";
import assert from "node:assert/strict";

import {
  computeTokenLimit,
  equivalentDesktopTokenCounter,
  fiveHourUsedPercent,
  TOKEN_LIMIT_MAX_TOKENS,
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

test("等效额度：固定 1B 上限，按 5h 百分比写计数并对齐 5h 重置", () => {
  const resetAt = NOW + 2_360_000;
  const result = computeTokenLimit({
    outcome: outcome({ "5h": { remaining: 20, resetAt } }),
    warningPercent: 75,
  });

  assert.ok(result);
  assert.equal(result.maxTokens, TOKEN_LIMIT_MAX_TOKENS);
  assert.equal(result.windowHours, 5);
  assert.equal(result.usedTokens, TOKEN_LIMIT_MAX_TOKENS * 0.8);
  assert.equal(result.windowStartMs, resetAt - 5 * HOUR);
});

test("等效额度：只看 5h 窗口，7d 更紧也不参与", () => {
  const result = computeTokenLimit({
    outcome: outcome({
      "5h": { remaining: 60, resetAt: NOW + HOUR },
      "7d": { remaining: 10, resetAt: NOW + 3 * 24 * HOUR },
    }),
    warningPercent: 25,
  });
  assert.ok(result);
  assert.equal(result.usedTokens, TOKEN_LIMIT_MAX_TOKENS * 0.4);
});

test("等效额度：低于预警线也照常写计数，行为一致", () => {
  const below = computeTokenLimit({
    outcome: outcome({ "5h": { remaining: 60 } }),
    warningPercent: 75,
  });
  assert.ok(below);
  assert.equal(below.usedTokens, TOKEN_LIMIT_MAX_TOKENS * 0.4);

  const exact = computeTokenLimit({
    outcome: outcome({ "5h": { remaining: 75 } }),
    warningPercent: 25,
  });
  assert.ok(exact);
  assert.equal(exact.usedTokens, TOKEN_LIMIT_MAX_TOKENS * 0.25);
});

test("等效额度：查询失败或没有 5h 窗口时返回 null", () => {
  assert.equal(
    computeTokenLimit({ outcome: outcome({ "5h": { remaining: 10 } }, false), warningPercent: 75 }),
    null,
    "查询失败",
  );
  assert.equal(
    computeTokenLimit({ outcome: outcome({ "7d": { remaining: 10 } }), warningPercent: 75 }),
    null,
    "只有 7d",
  );
});

test("fiveHourUsedPercent：只取 5h 窗口的已用百分比", () => {
  assert.equal(
    fiveHourUsedPercent(outcome({ "5h": { remaining: 80 }, "7d": { remaining: 40 } })),
    20,
  );
  assert.equal(fiveHourUsedPercent(outcome({ "7d": { remaining: 40 } })), null);
  assert.equal(fiveHourUsedPercent(outcome({}, true)), null);
  assert.equal(fiveHourUsedPercent(outcome({ "5h": { remaining: 10 } }, false)), null);
});

test("等效额度：缺 resetAt 时窗口起点缺省", () => {
  const result = computeTokenLimit({
    outcome: outcome({ "5h": { remaining: 10 } }),
    warningPercent: 75,
  });
  assert.ok(result);
  assert.equal(result.windowHours, 5);
  assert.equal(result.windowStartMs, undefined);
});

test("等效计数：写入目标用量并保留有效的供应商窗口起点", () => {
  const start = NOW - 2 * HOUR;
  assert.deepEqual(
    equivalentDesktopTokenCounter(
      { windowStartMs: NOW - HOUR, inputTokens: 500, outputTokens: 300 },
      35_000_000,
      start,
      5,
      NOW,
    ),
    { windowStartMs: start, inputTokens: 35_000_000, outputTokens: 0 },
  );
});

test("等效计数：起点在未来或窗口已过期时回落到当前时刻", () => {
  const current = { windowStartMs: NOW - 6 * HOUR, inputTokens: 500, outputTokens: 300 };
  assert.deepEqual(
    equivalentDesktopTokenCounter(current, 100, NOW - 2 * HOUR, 5, NOW),
    { windowStartMs: NOW - 2 * HOUR, inputTokens: 100, outputTokens: 0 },
    "Desktop 旧窗口过期，但供应商 5h 窗口仍有效",
  );
  assert.deepEqual(
    equivalentDesktopTokenCounter(current, 100, NOW + HOUR, 5, NOW),
    { windowStartMs: NOW, inputTokens: 100, outputTokens: 0 },
    "未来起点且旧窗口过期",
  );
});
