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
