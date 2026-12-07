import { test } from "node:test";
import assert from "node:assert/strict";

import {
  computeTokenLimit,
  equivalentDesktopTokenCounter,
  windowUsedPercent,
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

test("等效额度：固定上限，达到预警线时按 5h 百分比写计数", () => {
  const resetAt = NOW + 2_360_000;
  const result = computeTokenLimit({
    outcome: outcome({ "5h": { remaining: 20, resetAt } }),
    warningPercent: 75,
  });

  assert.ok(result);
  assert.equal(result.maxTokens, TOKEN_LIMIT_MAX_TOKENS);
  assert.equal(result.usedTokens, TOKEN_LIMIT_MAX_TOKENS * 0.8);
  assert.equal(result.windowHours, 5);
  assert.equal(result.warningPercent, 75);
  assert.equal(result.windowStartMs, resetAt - 5 * HOUR);
});

test("等效额度：默认只取 5h，7d 更紧也不参与", () => {
  const result = computeTokenLimit({
    outcome: outcome({
      "5h": { remaining: 60, resetAt: NOW + HOUR },
      "7d": { remaining: 10, resetAt: NOW + 3 * 24 * HOUR },
    }),
    warningPercent: 25,
  });
  assert.ok(result);
  assert.equal(result.usedTokens, TOKEN_LIMIT_MAX_TOKENS * 0.4);
  assert.equal(result.windowHours, 5);
});

test("等效额度：选择 7d / 30d 时按对应窗口换算", () => {
  const windows = {
    "5h": { remaining: 90, resetAt: NOW + HOUR },
    "7d": { remaining: 70, resetAt: NOW + 3 * 24 * HOUR },
    "30d": { remaining: 30, resetAt: NOW + 12 * 24 * HOUR },
  };
  const sevenDays = computeTokenLimit({
    outcome: outcome(windows),
    warningPercent: 25,
    window: "7d",
  });
  assert.ok(sevenDays);
  assert.equal(sevenDays.usedTokens, TOKEN_LIMIT_MAX_TOKENS * 0.3);
  assert.equal(sevenDays.windowHours, 168, "7d 窗口是 168 小时");
  assert.equal(sevenDays.windowStartMs, windows["7d"].resetAt - 168 * HOUR);

  const thirtyDays = computeTokenLimit({
    outcome: outcome(windows),
    warningPercent: 25,
    window: "30d",
  });
  assert.ok(thirtyDays);
  assert.equal(thirtyDays.usedTokens, TOKEN_LIMIT_MAX_TOKENS * 0.7);
  assert.equal(thirtyDays.windowHours, 720, "30d 窗口是 720 小时（Desktop 上限）");
});

test("等效额度：选择 7d 但供应商只返回 5h 时返回 null", () => {
  assert.equal(
    computeTokenLimit({
      outcome: outcome({ "5h": { remaining: 50 } }),
      warningPercent: 25,
      window: "7d",
    }),
    null,
  );
});

test("等效额度：低于预警线也更新 Usage，达到预警线行为一致", () => {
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
    computeTokenLimit({
      outcome: outcome({ "5h": { remaining: 10 } }, false),
      warningPercent: 75,
    }),
    null,
    "查询失败",
  );
  assert.equal(
    computeTokenLimit({
      outcome: outcome({ "7d": { remaining: 10 } }),
      warningPercent: 75,
    }),
    null,
    "只有 7d，没有 5h",
  );
});

test("windowUsedPercent：只取 5h 窗口的已用百分比", () => {
  assert.equal(
    windowUsedPercent(
      outcome({
        "5h": { remaining: 80 },
        "7d": { remaining: 40 },
      }),
      "5h",
    ),
    20,
  );
  assert.equal(windowUsedPercent(outcome({ "7d": { remaining: 40 } }), "5h"), null);
  assert.equal(windowUsedPercent(outcome({}, true), "5h"), null);
  assert.equal(windowUsedPercent(outcome({ "5h": { remaining: 10 } }, false), "5h"), null);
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

test("等效计数：采用未过期的供应商起点；未来或过期起点回落到当前时刻", () => {
  const current = { windowStartMs: NOW - 6 * HOUR, inputTokens: 500, outputTokens: 300 };
  assert.deepEqual(
    equivalentDesktopTokenCounter(current, 100, NOW - 2 * HOUR, 5, NOW),
    { windowStartMs: NOW - 2 * HOUR, inputTokens: 100, outputTokens: 0 },
    "Desktop 旧窗口过期，但供应商当前窗口仍有效",
  );
  assert.deepEqual(
    equivalentDesktopTokenCounter(current, 100, NOW + HOUR, 5, NOW),
    { windowStartMs: NOW, inputTokens: 100, outputTokens: 0 },
    "未来起点且旧窗口过期",
  );
});
