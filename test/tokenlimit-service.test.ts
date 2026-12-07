import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { writeEquivalentTokenUsage } from "../ui/main/services/tokenlimit.ts";

test("保险解锁：清零 Desktop 计数，保留窗口和其他设置字段", () => {
  const dir = mkdtempSync(join(tmpdir(), "shipcat-token-limit-"));
  const file = join(dir, "cowork_account_settings.json");
  const counter = {
    windowStartMs: Date.now() - 3_600_000,
    inputTokens: 465_000_000,
    outputTokens: 0,
  };
  writeFileSync(
    file,
    JSON.stringify({ __token_usage: counter, unrelatedSetting: "keep" }),
    "utf8",
  );

  writeEquivalentTokenUsage({ file, counter }, 0, undefined, 5);

  const data = JSON.parse(readFileSync(file, "utf8")) as {
    __token_usage: { windowStartMs: number; inputTokens: number; outputTokens: number };
    unrelatedSetting: string;
  };
  assert.equal(data.__token_usage.inputTokens, 0);
  assert.equal(data.__token_usage.outputTokens, 0);
  assert.equal(data.__token_usage.windowStartMs, counter.windowStartMs);
  assert.equal(data.unrelatedSetting, "keep");
});
