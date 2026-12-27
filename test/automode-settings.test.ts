import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  AUTO_MODE_TIMEOUT_DEFAULT_MS,
  defaultSettings,
  loadSettings,
  normalizeSettings,
  saveSettings,
} from "../core/settings/index.ts";
import { settingsFile } from "../core/settings/paths.ts";
import {
  clearRemovedProviderAutoMode,
  parseAutoModeInput,
} from "../lab/automode/settings.ts";
import { ServiceError } from "../ui/main/services/errors.ts";

test("autoMode 归一化：默认值、严格布尔、trim 与超时越界回默认而非 clamp", () => {
  assert.deepEqual(normalizeSettings({}).autoMode, {
    enabled: false,
    providerId: null,
    model: "",
    timeoutMs: 30_000,
  });
  for (const bad of [499, 60_001, 300.5, "30000", Number.NaN]) {
    assert.equal(normalizeSettings({ autoMode: { timeoutMs: bad } }).autoMode.timeoutMs, 30_000);
  }
  assert.equal(normalizeSettings({ autoMode: { timeoutMs: 500 } }).autoMode.timeoutMs, 500);
  assert.equal(normalizeSettings({ autoMode: { timeoutMs: 60_000 } }).autoMode.timeoutMs, 60_000);
  const normalized = normalizeSettings({
    autoMode: { enabled: "true", providerId: "  uuid-1  ", model: " deepseek-chat " },
  });
  assert.deepEqual(normalized.autoMode, {
    enabled: false,
    providerId: "uuid-1",
    model: "deepseek-chat",
    timeoutMs: AUTO_MODE_TIMEOUT_DEFAULT_MS,
  });
  assert.equal(normalizeSettings({ autoMode: { enabled: true, providerId: "  ", model: 1 } }).autoMode.providerId, null);
  assert.equal(defaultSettings().autoMode.timeoutMs, 30_000);
});

test("settings.json 持久化：损坏备份、0600 权限与跨章节往返保留 autoMode", () => {
  const home = mkdtempSync(join(tmpdir(), "shipcat-automode-settings-"));
  try {
    const file = settingsFile(home);
    saveSettings(defaultSettings(), home);
    writeFileSync(file, "{broken json");
    const recovered = loadSettings(home);
    assert.equal(recovered.autoMode.enabled, false);
    assert.ok(readdirSync(join(home, ".claudeharbor")).some((name) => name.startsWith("settings.json.bak-")));

    const providerId = "11111111-1111-4111-8111-111111111111";
    const saved = saveSettings({
      ...recovered,
      autoMode: { enabled: true, providerId, model: "deepseek-chat", timeoutMs: 12_345 },
    }, home);
    assert.equal(saved.autoMode.timeoutMs, 12_345);
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);

    const current = loadSettings(home);
    saveSettings({ ...current, tokenLimit: { enabled: true, warningPercent: 80 } }, home);
    assert.deepEqual(loadSettings(home).autoMode, {
      enabled: true,
      providerId,
      model: "deepseek-chat",
      timeoutMs: 12_345,
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("parseAutoModeInput：严格校验、开启态完整性、错误码 INVALID_AUTO_MODE", () => {
  const valid = { enabled: true, providerId: " uuid ", model: " model-x ", timeoutMs: 500 };
  assert.deepEqual(parseAutoModeInput(valid), { enabled: true, providerId: "uuid", model: "model-x", timeoutMs: 500 });
  assert.deepEqual(
    parseAutoModeInput({ enabled: false, providerId: null, model: "", timeoutMs: 60_000 }),
    { enabled: false, providerId: null, model: "", timeoutMs: 60_000 },
  );
  const invalidInputs: unknown[] = [
    null,
    [],
    "x",
    { ...valid, timeoutMs: 499 },
    { ...valid, timeoutMs: 60_001 },
    { ...valid, timeoutMs: 500.5 },
    { ...valid, timeoutMs: "500" },
    { ...valid, enabled: "true" },
    { ...valid, providerId: 123 },
    { ...valid, model: 42 },
    { enabled: true, providerId: null, model: "m", timeoutMs: 30_000 },
    { enabled: true, providerId: "p", model: "   ", timeoutMs: 30_000 },
  ];
  for (const input of invalidInputs) {
    assert.throws(
      () => parseAutoModeInput(input),
      (error: unknown) => error instanceof ServiceError && error.code === "INVALID_AUTO_MODE",
    );
  }
});

test("clearRemovedProviderAutoMode：匹配时关闭并清空 UUID 保留草稿，不匹配保持引用", () => {
  const original = { enabled: true, providerId: "p1", model: "m1", timeoutMs: 5000 };
  assert.equal(clearRemovedProviderAutoMode(original, "other"), original);
  const cleared = clearRemovedProviderAutoMode(original, "p1");
  assert.deepEqual(cleared, { enabled: false, providerId: null, model: "m1", timeoutMs: 5000 });
});
