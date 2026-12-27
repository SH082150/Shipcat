import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import * as core from "../core/index.ts";
import { loadSettings, saveSettings } from "../core/settings/index.ts";
import type { GatewayHooks } from "../core/gateway/hooks.ts";
import type { GatewayInterceptInput } from "../core/gateway/hooks.ts";
import { GatewayService } from "../ui/main/services/gateway.ts";
import type { GatewayServiceDeps } from "../ui/main/services/gateway.ts";

function interceptInput(): GatewayInterceptInput {
  return {
    endpoint: "/v1/messages",
    search: "",
    headers: {},
    rawBody: Buffer.from(JSON.stringify({
      model: "claude-sonnet-main",
      messages: [{ role: "user", content: "hi" }],
      safeguards: [{ type: "dangerous_tool_use", classifier_context: {} }],
    }), "utf8"),
    signal: new AbortController().signal,
  };
}

function makeHome(port: number): { home: string; profileId: string } {
  const home = mkdtempSync(join(tmpdir(), "shipcat-gw-service-"));
  const provider = core.providers.add(
    {
      name: "p",
      inferenceGatewayBaseUrl: "https://example.com/anthropic",
      inferenceGatewayApiKey: "sk-x",
      inferenceGatewayAuthScheme: "x-api-key",
    },
    { home },
  );
  const profile = core.profiles.create(
    {
      name: "adv-gw-service",
      mode: "advanced",
      port,
      gatewayToken: "tok",
      inferenceModels: [{ name: "claude-sonnet-main", provider: provider.id, upstreamModel: "deepseek-chat" }],
    },
    { home },
  );
  saveSettings({
    ...loadSettings(home),
    autoMode: { enabled: true, providerId: provider.id, model: "cls-model", timeoutMs: 5000 },
  }, home);
  return { home, profileId: profile.id };
}

async function occupyPort(t: { after(fn: () => Promise<void>): void }): Promise<number> {
  const blocker = createServer((_req, res) => { res.end(); });
  await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => blocker.close(() => resolve())));
  return (blocker.address() as AddressInfo).port;
}

test("GatewayService 组合根：DI 快照精确传给 createHooks 并原样传给 startGateway", async (t) => {
  const port = await occupyPort(t);
  const { home, profileId } = makeHome(port);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const expectedSettings = loadSettings(home).autoMode;
  const sentinelHooks: GatewayHooks = { interceptRequest: () => null };
  const seenConfigs: unknown[] = [];
  const seenStart: unknown[] = [];
  const deps: GatewayServiceDeps = {
    checkGate: () => ({ ok: true }),
    createHooks: (config) => {
      seenConfigs.push(config);
      return sentinelHooks;
    },
    startGateway: async (opts) => {
      seenStart.push(opts);
      return { port: opts.port, reload() {}, async close() {} };
    },
  };
  const service = new GatewayService(deps);
  t.after(() => service.dispose());
  await service.start(profileId, home);
  assert.equal(seenConfigs.length, 1);
  assert.deepEqual((seenConfigs[0] as { settings: unknown }).settings, expectedSettings);
  assert.equal((seenStart[0] as { hooks: GatewayHooks }).hooks, sentinelHooks);
});

test("GatewayService 真实 createHooks：磁盘修改未重启不生效，重启后生效", async (t) => {
  const port = await occupyPort(t);
  const { home, profileId } = makeHome(port);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const startedHooks: Array<GatewayHooks | undefined> = [];
  const service = new GatewayService({
    checkGate: () => ({ ok: true }),
    startGateway: async (opts) => {
      startedHooks.push(opts.hooks);
      return { port: opts.port, reload() {}, async close() {} };
    },
  });
  t.after(() => service.dispose());

  await service.start(profileId, home);
  const hooks1 = startedHooks[0]!;
  assert.ok(hooks1.interceptRequest!(interceptInput()) !== null);

  saveSettings({ ...loadSettings(home), autoMode: { ...loadSettings(home).autoMode, enabled: false } }, home);
  assert.ok(hooks1.interceptRequest!(interceptInput()) !== null, "运行中旧快照不受磁盘修改影响");

  await service.start(profileId, home);
  const hooks2 = startedHooks[1]!;
  assert.notEqual(hooks2, hooks1);
  assert.equal(hooks2.interceptRequest!(interceptInput()), null, "重启后使用新关闭态快照");
});
