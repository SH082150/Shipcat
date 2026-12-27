import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { CHANNELS } from "../ui/shared/ipc.ts";
import { autoModeApi, CoreRequestError } from "../ui/renderer/api/core.ts";

test("Auto mode IPC channel、preload、主进程 handler 与供应商删除清理接线", () => {
  assert.deepEqual(CHANNELS.autoMode, {
    get: "claude-harbor:auto-mode:get",
    save: "claude-harbor:auto-mode:save",
  });
  const preload = readFileSync("ui/main/preload.ts", "utf8");
  assert.match(preload, /autoMode:\s*\{\s*get:\s*\(\)\s*=>\s*invoke\(CHANNELS\.autoMode\.get\)/);
  const mainIpc = readFileSync("ui/main/ipc.ts", "utf8");
  assert.match(mainIpc, /CHANNELS\.autoMode\.get/);
  assert.match(mainIpc, /CHANNELS\.autoMode\.save/);
  assert.match(mainIpc, /parseAutoModeInput\(input\)/);
  assert.match(mainIpc, /core\.providers\.getById\(next\.providerId\)/);
  assert.match(mainIpc, /clearRemovedProviderAutoMode\(current\.autoMode,\s*providerId\)/);
});

test("autoModeApi 经 unwrap 返回数据并在失败信封时抛 CoreRequestError", async () => {
  const value = { enabled: false, providerId: null, model: "", timeoutMs: 30000 };
  let savedInput: unknown;
  (globalThis as Record<string, unknown>).window = {
    claudeHarbor: {
      providers: {},
      profiles: {},
      autoMode: {
        get: async () => ({ ok: true, value }),
        save: async (input: unknown) => {
          savedInput = input;
          return { ok: false, error: { code: "INVALID_AUTO_MODE", message: "bad timeout" } };
        },
      },
    },
  };
  try {
    assert.deepEqual(await autoModeApi.get(), value);
    await assert.rejects(
      () => autoModeApi.save({ ...value, timeoutMs: 10 }),
      (err: unknown) => err instanceof CoreRequestError && err.code === "INVALID_AUTO_MODE",
    );
    assert.deepEqual(savedInput, { ...value, timeoutMs: 10 });
  } finally {
    delete (globalThis as Record<string, unknown>).window;
  }
});
import type { ProfileDetail, ProfileSummary } from "../ui/shared/ipc.ts";
import { collectAutoModeModelCandidates } from "../lab/automode/settings-panel.ts";

test("collectAutoModeModelCandidates：跳过 readOnly/失败档案，upstreamModel 优先并去重排序", async () => {
  const summaries: ProfileSummary[] = [
    { id: "p1", name: "a", mode: "advanced", applied: false, modelCount: 2 },
    { id: "p2", name: "ro", mode: "readOnly", applied: false, modelCount: 1 },
    { id: "p3", name: "bad", mode: "standard", applied: false, modelCount: 1 },
  ];
  const details: Record<string, ProfileDetail> = {
    p1: {
      ...summaries[0]!,
      models: [
        { name: "alias-1", provider: "prov-x", upstreamModel: "real-z" },
        { name: "alias-2", provider: "prov-x", upstreamModel: "real-a" },
        { name: "alias-3", provider: "prov-x", upstreamModel: "real-a" },
        { name: "fallback-name", provider: "prov-x", upstreamModel: "  " },
      ],
    },
    p2: {
      ...summaries[1]!,
      models: [{ name: "should-skip", provider: "prov-ro", upstreamModel: "skip" }],
    },
  };
  const map = await collectAutoModeModelCandidates(summaries, async (id) => {
    if (id === "p3") throw new Error("corrupt profile");
    return details[id]!;
  });
  assert.deepEqual(map, { "prov-x": ["fallback-name", "real-a", "real-z"] });
  const appSource = readFileSync("ui/renderer/app.ts", "utf8");
  assert.match(appSource, /await autoModeApi\.get\(\)/);
  assert.match(appSource, /collectAutoModeModelCandidates\(/);
  assert.match(appSource, /onSaveAutoMode:/);
});
