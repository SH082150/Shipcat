import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { add as addProvider } from "../core/archive/providers/index.ts";
import { create as createProfile, meta as profilesMeta, replaceEntry } from "../core/archive/profiles/index.ts";
import { harborPaths, claudePaths } from "../core/archive/paths/index.ts";
import { upsertEntry as upsertClaudeEntry } from "../core/archive/claude-meta/index.ts";
import { buildSyncPlan, applySyncPlan } from "../core/sync/index.ts";
import { gate } from "../core/check/gate.ts";

const PROVIDER = {
  name: "deepseek",
  inferenceGatewayBaseUrl: "https://api.deepseek.com/anthropic",
  inferenceGatewayApiKey: "sk-sync-test",
  inferenceGatewayAuthScheme: "x-api-key" as const,
};

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), "harbor-sync-"));
  mkdirSync(claudePaths(home).configLibrary, { recursive: true });
  return home;
}

function claudeFile(home: string, id: string): string {
  return join(claudePaths(home).configLibrary, `${id}.json`);
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function seedAdvanced(home: string) {
  const provider = addProvider(PROVIDER, { home });
  const profile = createProfile(
    {
      name: "同步测试",
      mode: "advanced",
      port: 9200,
      gatewayToken: "old-token",
      gatewayAuthScheme: "bearer",
      claude: { modelCatalogUrl: "https://catalog.local/v1", oldFlag: "x" },
      inferenceModels: [
        { name: "claude-m1", provider: provider.id, upstreamModel: "up-1", maxEffort: "high" },
        { name: "claude-m2", provider: provider.id, upstreamModel: "up-2" },
      ],
    },
    { home },
  );
  return { profile, provider };
}

test("plan：三项分类、四列数据与 importable 规则", () => {
  const home = makeHome();
  try {
    const { profile } = seedAdvanced(home);
    const raw = readJson(claudeFile(home, profile.id));
    raw.inferenceGatewayBaseUrl = "http://127.0.0.1:9201";
    raw.inferenceGatewayAuthScheme = "x-api-key";
    raw.inferenceGatewayApiKey = "claude-token";
    raw.modelCatalogUrl = "https://claude.local/v1";
    raw.addedFlag = "true";
    delete raw.oldFlag;
    const models = raw.inferenceModels as Record<string, unknown>[];
    models[0]!.maxEffort = "low";
    models.push({ name: "claude-added", labelOverride: "新增" });
    writeFileSync(claudeFile(home, profile.id), JSON.stringify(raw));
    upsertClaudeEntry({ id: profile.id, name: "Claude 改名" }, { home });

    const plan = buildSyncPlan(profile.id, { home });
    assert.equal(plan.fileMissing, false);

    const basicPaths = plan.basic.map((field) => field.path);
    assert.ok(basicPaths.includes("name"));
    assert.ok(basicPaths.includes("port"));
    assert.ok(basicPaths.includes("authScheme"));
    assert.ok(basicPaths.includes("gatewayToken"));
    assert.equal(plan.basic.find((field) => field.path === "port")?.importable, true);
    assert.equal(plan.basic.find((field) => field.path === "gatewayToken")?.kind, "secret");

    assert.deepEqual(
      plan.passthrough.map((field) => field.path),
      ["addedFlag", "modelCatalogUrl", "oldFlag"],
    );
    assert.equal(plan.passthrough.find((field) => field.path === "oldFlag")?.claude.present, false);
    assert.equal(plan.passthrough.find((field) => field.path === "addedFlag")?.local.present, false);

    assert.equal(plan.models.length, 2);
    assert.equal(plan.models[0]?.status, "changed");
    assert.deepEqual(
      plan.models[0]?.fields.map((field) => field.field),
      ["maxEffort"],
    );
    assert.equal(plan.models[1]?.status, "claude-only");
    assert.equal(plan.models[1]?.needsProvider, true);
    assert.equal(plan.models[1]?.needsUpstream, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("plan：standard 的 URL / 密钥只能 Shipcat 覆盖", () => {
  const home = makeHome();
  try {
    const provider = addProvider(PROVIDER, { home });
    const profile = createProfile(
      {
        name: "标准同步",
        mode: "standard",
        inferenceModels: [{ name: "claude-s1", provider: provider.id }],
      },
      { home },
    );
    const raw = readJson(claudeFile(home, profile.id));
    raw.inferenceGatewayBaseUrl = "https://changed.example/anthropic";
    raw.inferenceGatewayApiKey = "__sealed__:abc";
    writeFileSync(claudeFile(home, profile.id), JSON.stringify(raw));

    const plan = buildSyncPlan(profile.id, { home });
    const url = plan.basic.find((field) => field.path === "baseUrl");
    assert.ok(url);
    assert.equal(url.importable, false);
    assert.equal(plan.basic.find((field) => field.path === "apiKey"), undefined, "sealed 密钥不产生可比较行");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("apply：按最终值落 sidecar 并强同步 Claude 文件", () => {
  const home = makeHome();
  try {
    const { profile } = seedAdvanced(home);
    const raw = readJson(claudeFile(home, profile.id));
    raw.inferenceGatewayBaseUrl = "http://127.0.0.1:9201";
    raw.inferenceGatewayAuthScheme = "x-api-key";
    raw.inferenceGatewayApiKey = "claude-token";
    raw.modelCatalogUrl = "https://claude.local/v1";
    raw.addedFlag = "true";
    delete raw.oldFlag;
    const models = raw.inferenceModels as Record<string, unknown>[];
    models[0]!.maxEffort = "low";
    models.pop();
    writeFileSync(claudeFile(home, profile.id), JSON.stringify(raw));
    upsertClaudeEntry({ id: profile.id, name: "Claude 改名" }, { home });

    applySyncPlan(
      profile.id,
      {
        name: "Claude 改名",
        port: "9201",
        authScheme: "x-api-key",
        gatewayToken: "claude-token",
        passthrough: {
          modelCatalogUrl: "https://claude.local/v1",
          addedFlag: "true",
          oldFlag: null,
        },
        models: {
          0: { values: { maxEffort: "low" } },
          1: { delete: true },
        },
      },
      { home },
    );

    assert.equal(profilesMeta({ home }).entries.find((entry) => entry.id === profile.id)?.name, "Claude 改名");
    const sidecar = readJson(join(harborPaths(home).profilesDir, `${profile.id}.json`));
    assert.equal(sidecar.port, 9201);
    assert.equal(sidecar.gatewayToken, "claude-token");
    assert.equal(sidecar.gatewayAuthScheme, "x-api-key");
    assert.deepEqual(sidecar.claude, {
      modelDiscoveryEnabled: true,
      modelCatalogUrl: "https://claude.local/v1",
      addedFlag: true,
    });
    assert.equal((sidecar.inferenceModels as unknown[]).length, 1);

    const claude = readJson(claudeFile(home, profile.id));
    assert.equal(claude.inferenceGatewayBaseUrl, "http://127.0.0.1:9201");
    assert.equal(claude.modelCatalogUrl, "https://claude.local/v1");
    assert.equal(claude.addedFlag, true);
    assert.equal((claude.inferenceModels as unknown[]).length, 1);

    assert.deepEqual(buildSyncPlan(profile.id, { home }).basic, []);
    assert.deepEqual(buildSyncPlan(profile.id, { home }).models, []);
    assert.deepEqual(buildSyncPlan(profile.id, { home }).passthrough, []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("apply：Claude 新增模型按用户补充的供应商/上游模型入库", () => {
  const home = makeHome();
  try {
    const { profile, provider } = seedAdvanced(home);
    const raw = readJson(claudeFile(home, profile.id));
    (raw.inferenceModels as Record<string, unknown>[]).push({
      name: "claude-added",
      labelOverride: "新增",
      anthropicFamilyTier: "sonnet",
    });
    writeFileSync(claudeFile(home, profile.id), JSON.stringify(raw));

    applySyncPlan(
      profile.id,
      {
        models: {
          2: {
            values: {
              name: "claude-added",
              labelOverride: "新增",
              anthropicFamilyTier: "sonnet",
              provider: provider.id,
              upstreamModel: "up-added",
            },
          },
        },
      },
      { home },
    );

    const sidecar = readJson(join(harborPaths(home).profilesDir, `${profile.id}.json`));
    const models = sidecar.inferenceModels as Record<string, unknown>[];
    assert.equal(models.length, 3);
    assert.equal(models[2]?.name, "claude-added");
    assert.equal(models[2]?.provider, provider.id);
    assert.equal(models[2]?.upstreamModel, "up-added");
    assert.deepEqual(buildSyncPlan(profile.id, { home }).models, []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Fast 同步：gate 与 plan 比对 supportsFastMode 且完全不比对 fastUpstreamModel", () => {
  const home = makeHome();
  try {
    const provider = addProvider(PROVIDER, { home });
    const created = createProfile(
      {
        name: "Fast 同步门禁",
        mode: "advanced",
        port: 9211,
        gatewayToken: "tok",
        inferenceModels: [
          {
            name: "claude-f1",
            provider: provider.id,
            upstreamModel: "up-f1",
            supportsFastMode: true,
            fastUpstreamModel: "up-f1-fast",
          },
        ],
      },
      { home },
    );
    assert.deepEqual(gate(created.id, { home }), { ok: true }, "fastUpstreamModel 不进 Desktop profile，不触发门禁差异");

    const path = claudeFile(home, created.id);
    const raw = readJson(path);
    const models = raw.inferenceModels as Record<string, unknown>[];
    assert.equal(models[0]?.supportsFastMode, true, "supportsFastMode 写入 Claude profile");
    assert.ok(!("fastUpstreamModel" in (models[0] ?? {})));
    models[0]!.supportsFastMode = false;
    writeFileSync(path, JSON.stringify(raw));

    const gateResult = gate(created.id, { home });
    assert.equal(gateResult.ok, false);
    if (!gateResult.ok) {
      assert.ok(gateResult.diffs.some((diff) => diff.key === "inferenceModels[0].supportsFastMode"));
      assert.ok(!gateResult.diffs.some((diff) => diff.key.includes("fastUpstreamModel")));
    }

    const plan = buildSyncPlan(created.id, { home });
    assert.equal(plan.models.length, 1);
    assert.deepEqual(
      plan.models[0]?.fields.map((field) => ({ field: field.field, kind: field.kind, importable: field.importable })),
      [{ field: "supportsFastMode", kind: "boolean", importable: true }],
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Fast 同步：apply 把字符串布尔转回 boolean 落盘并保留 fastUpstreamModel（修改与新增）", () => {
  const home = makeHome();
  try {
    const { profile, provider } = seedAdvanced(home);
    replaceEntry(
      profile.id,
      "claude-m1",
      {
        name: "claude-m1",
        provider: provider.id,
        upstreamModel: "up-1",
        maxEffort: "high",
        supportsFastMode: false,
        fastUpstreamModel: "keep-fast-up",
      },
      { home },
    );

    const sidecarPath = join(harborPaths(home).profilesDir, `${profile.id}.json`);
    const readSidecarModels = (): Record<string, unknown>[] =>
      readJson(sidecarPath).inferenceModels as Record<string, unknown>[];

    const cPath = claudeFile(home, profile.id);
    const cRaw = readJson(cPath);
    (cRaw.inferenceModels as Record<string, unknown>[])[0]!.supportsFastMode = true;
    writeFileSync(cPath, JSON.stringify(cRaw));

    const beforePlan = buildSyncPlan(profile.id, { home });
    assert.deepEqual(
      beforePlan.models[0]?.fields.map((field) => field.field),
      ["supportsFastMode"],
    );

    applySyncPlan(
      profile.id,
      { models: { 0: { values: { supportsFastMode: "true" } } } },
      { home },
    );
    let first = readSidecarModels()[0]!;
    assert.strictEqual(first.supportsFastMode, true, "supportsFastMode 必须为布尔 true 而非字符串");
    assert.strictEqual(first.fastUpstreamModel, "keep-fast-up", "同步合并未提交字段时必须保留 fastUpstreamModel");
    assert.strictEqual(first.upstreamModel, "up-1");
    assert.strictEqual(first.maxEffort, "high");
    let cModel = (readJson(cPath).inferenceModels as Record<string, unknown>[])[0]!;
    assert.strictEqual(cModel.supportsFastMode, true);
    assert.ok(!("fastUpstreamModel" in cModel), "同步写回后 Claude profile 仍不含 fastUpstreamModel");

    applySyncPlan(
      profile.id,
      { models: { 0: { values: { supportsFastMode: "false" } } } },
      { home },
    );
    first = readSidecarModels()[0]!;
    assert.strictEqual(first.supportsFastMode, false, "字符串 false 转为布尔 false");
    assert.strictEqual(first.fastUpstreamModel, "keep-fast-up");

    const cRawAdd = readJson(cPath);
    (cRawAdd.inferenceModels as Record<string, unknown>[]).push({
      name: "claude-added-fast",
      supportsFastMode: true,
    });
    writeFileSync(cPath, JSON.stringify(cRawAdd));
    const addPlan = buildSyncPlan(profile.id, { home });
    const addedModel = addPlan.models.find((model) => model.name === "claude-added-fast");
    assert.ok(addedModel);
    assert.equal(addedModel.status, "claude-only");

    applySyncPlan(
      profile.id,
      {
        models: {
          [addedModel.index]: {
            values: {
              name: "claude-added-fast",
              provider: provider.id,
              upstreamModel: "up-added",
              supportsFastMode: "true",
            },
          },
        },
      },
      { home },
    );
    const afterModels = readSidecarModels();
    assert.equal(afterModels.length, 3);
    assert.strictEqual(afterModels[2]?.supportsFastMode, true, "entryFromValues 新增路径同样转布尔");
    assert.ok(!("fastUpstreamModel" in (afterModels[2] ?? {})));
    assert.deepEqual(buildSyncPlan(profile.id, { home }).models, []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Fast 同步：sync-modal 标签与 MODEL_FIELDS 白名单一致", () => {
  const modal = readFileSync(new URL("../ui/renderer/sync/sync-modal.ts", import.meta.url), "utf8");
  const labelStart = modal.indexOf("const FIELD_LABELS");
  const labelEnd = modal.indexOf("const SELECT_OPTIONS", labelStart);
  assert.ok(labelStart >= 0 && labelEnd > labelStart);
  const labels = modal.slice(labelStart, labelEnd);
  assert.match(labels, /supportsFastMode:\s*"支持 Fast mode"/);
  assert.doesNotMatch(labels, /fastUpstreamModel/);

  const planSource = readFileSync(new URL("../core/sync/plan.ts", import.meta.url), "utf8");
  const fieldsStart = planSource.indexOf("const MODEL_FIELDS");
  const fieldsEnd = planSource.indexOf("as const;", fieldsStart);
  assert.ok(fieldsStart >= 0 && fieldsEnd > fieldsStart);
  const modelFields = planSource.slice(fieldsStart, fieldsEnd);
  assert.match(modelFields, /"supportsFastMode"/);
  assert.doesNotMatch(modelFields, /fastUpstreamModel/);
});
