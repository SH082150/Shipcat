import { test } from "node:test";
import assert from "node:assert/strict";

import { buildRoutes, planUpstream } from "../core/gateway/3-route-out/index.ts";
import type { RouteTable } from "../core/gateway/3-route-out/index.ts";
import { GatewayError, errorBody, sendError } from "../core/gateway/errors/index.ts";
import type { Provider } from "../core/types.ts";

function makeProvider(overrides: Partial<Provider> = {}): Provider {
  return {
    version: 1,
    inferenceGatewayBaseUrl: "https://api.deepseek.com/anthropic",
    inferenceGatewayApiKey: "sk-deepseek-xxxxxxxx",
    inferenceGatewayAuthScheme: "x-api-key",
    ...overrides,
  };
}

/** 默认解析器：u-1 → DeepSeek（x-api-key），u-2 → Kimi（bearer）。 */
function resolveProvider(uuid: string): Provider | null {
  if (uuid === "u-1") return makeProvider();
  if (uuid === "u-2") {
    return makeProvider({
      inferenceGatewayBaseUrl: "https://api.moonshot.cn/anthropic/",
      inferenceGatewayApiKey: "sk-kimi-yyyyyyyy",
      inferenceGatewayAuthScheme: "bearer",
    });
  }
  return null;
}

const ENTRIES = [
  { name: "claude-sonnet-main", provider: "u-1", upstreamModel: "deepseek-chat" },
  { name: "claude-opus-kimi", provider: "u-2", upstreamModel: "kimi-k2" },
] as const;

function makeTable(): RouteTable {
  return buildRoutes(ENTRIES, resolveProvider);
}

function msg(body: Record<string, unknown>): { body: Buffer } {
  return { body: Buffer.from(JSON.stringify(body), "utf8") };
}

const BASE_BODY = {
  model: "claude-sonnet-main",
  max_tokens: 8192,
  system: [{ type: "text", text: "你是助手" }],
  messages: [{ role: "user", content: "你好" }],
  stream: false,
  thinking: { type: "adaptive" },
};

test("假名命中：仅 model 改写为 upstreamModel，其余字段深等价", () => {
  const plan = planUpstream(
    makeTable(),
    msg(BASE_BODY),
    { "anthropic-version": "2023-06-01" },
    "/v1/messages",
    "",
  );
  const sent = JSON.parse(plan.body.toString("utf8")) as Record<string, unknown>;
  assert.equal(sent.model, "deepseek-chat");
  const { model: _sentModel, ...sentRest } = sent;
  const { model: _aliasModel, ...aliasRest } = BASE_BODY;
  assert.deepEqual(sentRest, aliasRest);
});

test("URL = baseUrl 去尾斜杠 + endpoint + query 原样保留", () => {
  const table = makeTable();
  const withQuery = planUpstream(
    table, msg(BASE_BODY), {}, "/v1/messages", "?beta=true",
  );
  assert.equal(withQuery.url, "https://api.deepseek.com/anthropic/v1/messages?beta=true");
  const kimi = planUpstream(
    table,
    msg({ ...BASE_BODY, model: "claude-opus-kimi" }),
    {},
    "/v1/messages/count_tokens",
    "",
  );
  assert.equal(kimi.url, "https://api.moonshot.cn/anthropic/v1/messages/count_tokens");
});

test("查无路由：404 not_found_error，中文消息带模型名", () => {
  assert.throws(
    () => planUpstream(makeTable(), msg({ ...BASE_BODY, model: "claude-unknown" }), {}, "/v1/messages", ""),
    (err: unknown) => {
      assert.ok(err instanceof GatewayError);
      assert.equal(err.status, 404);
      assert.equal(err.type, "not_found_error");
      assert.match(err.message, /claude-unknown/);
      return true;
    },
  );
});

test("x-api-key scheme：换供应商 key，Desktop 的 token 被丢弃", () => {
  const plan = planUpstream(
    makeTable(),
    msg(BASE_BODY),
    { authorization: "Bearer claudeharbor-local", "x-api-key": "claudeharbor-local" },
    "/v1/messages",
    "",
  );
  assert.equal(plan.headers["x-api-key"], "sk-deepseek-xxxxxxxx");
  assert.equal(plan.headers["authorization"], undefined);
  assert.equal(plan.headers["host"], undefined);
});

test("bearer scheme：构 Authorization: Bearer <apiKey>", () => {
  const plan = planUpstream(
    makeTable(),
    msg({ ...BASE_BODY, model: "claude-opus-kimi" }),
    { authorization: "Bearer claudeharbor-local" },
    "/v1/messages",
    "",
  );
  assert.equal(plan.headers["authorization"], "Bearer sk-kimi-yyyyyyyy");
  assert.equal(plan.headers["x-api-key"], undefined);
});

test("customHeaders 透传且去重托管头与 hop-by-hop", () => {
  const plan = planUpstream(
    makeTable(),
    msg(BASE_BODY),
    {},
    "/v1/messages",
    "",
    {
      "x-foo": "bar",
      "X-API-Key": "should-be-dropped",
      "host": "evil.example",
      "connection": "keep-alive",
      "transfer-encoding": "chunked",
    },
  );
  assert.equal(plan.headers["x-foo"], "bar");
  assert.equal(plan.headers["x-api-key"], "sk-deepseek-xxxxxxxx"); // 未被透传块覆盖
  assert.equal(plan.headers["host"], undefined);
  assert.equal(plan.headers["connection"], undefined);
  assert.equal(plan.headers["transfer-encoding"], undefined);
});

test("供应商级 Header：仅当前路由生效、覆盖档案同名项且不能覆盖托管头", () => {
  const table = buildRoutes(
    [{ name: "claude-sonnet-main", provider: "u-header", upstreamModel: "upstream" }],
    () =>
      makeProvider({
        inferenceGatewayHeaders: {
          "X-Static": "provider",
          "X-Session": "prefix-{{sessionId}}",
          "Authorization": "must-not-override",
          "X-API-Key": "must-not-override",
        },
      }),
  );
  const plan = planUpstream(
    table,
    msg(BASE_BODY),
    { "x-claude-code-session-id": "cc-session-1" },
    "/v1/messages",
    "",
    { "x-static": "profile", "x-profile-only": "kept" },
  );
  assert.equal(plan.headers["x-static"], "provider");
  assert.equal(plan.headers["x-session"], "prefix-cc-session-1");
  assert.equal(plan.headers["x-profile-only"], "kept");
  assert.equal(plan.headers["authorization"], undefined);
  assert.equal(plan.headers["x-api-key"], "sk-deepseek-xxxxxxxx");

  const other = planUpstream(makeTable(), msg(BASE_BODY), {}, "/v1/messages", "");
  assert.equal(other.headers["x-static"], undefined);
  assert.equal(other.headers["x-session"], undefined);
});

test("通用 sessionId：显式头、会话字段与 metadata.user_id 依次解析", () => {
  const table = buildRoutes(
    [{ name: "claude-sonnet-main", provider: "u-session", upstreamModel: "upstream" }],
    () => makeProvider({ inferenceGatewayHeaders: { "x-conversation": "{{sessionId}}" } }),
  );
  const explicit = planUpstream(
    table,
    msg(BASE_BODY),
    { "x-conversation": "client-conversation" },
    "/v1/messages",
    "",
  );
  assert.equal(explicit.headers["x-conversation"], "client-conversation");

  const topLevel = planUpstream(
    table,
    msg({ ...BASE_BODY, session_id: "body-session" }),
    {},
    "/v1/messages",
    "",
  );
  assert.equal(topLevel.headers["x-conversation"], "body-session");

  const fromMetadata = planUpstream(
    table,
    msg({
      ...BASE_BODY,
      metadata: {
        user_id: "user_account__session_123e4567-e89b-12d3-a456-426614174000",
      },
    }),
    {},
    "/v1/messages",
    "",
  );
  assert.equal(
    fromMetadata.headers["x-conversation"],
    "123e4567-e89b-12d3-a456-426614174000",
  );
});

test("通用 sessionId：没有任何会话信息时进程内稳定，账号标识不原样泄露", () => {
  const table = buildRoutes(
    [{ name: "claude-sonnet-main", provider: "u-session", upstreamModel: "upstream" }],
    () => makeProvider({ inferenceGatewayHeaders: { "x-conversation": "{{sessionId}}" } }),
  );
  const first = planUpstream(table, msg(BASE_BODY), {}, "/v1/messages", "");
  const second = planUpstream(table, msg(BASE_BODY), {}, "/v1/messages", "");
  assert.match(first.headers["x-conversation"] ?? "", /^process-[0-9a-f-]{36}$/);
  assert.equal(second.headers["x-conversation"], first.headers["x-conversation"]);

  const account = planUpstream(
    table,
    msg({ ...BASE_BODY, metadata: { user_id: "private-account-id" } }),
    {},
    "/v1/messages",
    "",
  );
  assert.match(account.headers["x-conversation"] ?? "", /^user-[0-9a-f]{32}$/);
  assert.doesNotMatch(account.headers["x-conversation"] ?? "", /private-account-id/);
});

test("anthropic-version 缺省补 2023-06-01，anthropic-beta 有则透传", () => {
  const defaulted = planUpstream(makeTable(), msg(BASE_BODY), {}, "/v1/messages", "");
  assert.equal(defaulted.headers["anthropic-version"], "2023-06-01");
  assert.equal(defaulted.headers["anthropic-beta"], undefined);

  const passed = planUpstream(
    makeTable(),
    msg(BASE_BODY),
    { "anthropic-version": "2023-06-01", "anthropic-beta": "context-management,effort-2025-11-24" },
    "/v1/messages",
    "",
  );
  assert.equal(passed.headers["anthropic-version"], "2023-06-01");
  assert.equal(passed.headers["anthropic-beta"], "context-management,effort-2025-11-24");
});

test("固定头：accept / accept-encoding / content-type，content-length 重算", () => {
  const plan = planUpstream(makeTable(), msg(BASE_BODY), {}, "/v1/messages", "");
  assert.equal(plan.headers["accept"], "application/json");
  assert.equal(plan.headers["accept-encoding"], "identity");
  assert.equal(plan.headers["content-type"], "application/json");
  assert.equal(plan.headers["content-length"], String(plan.body.length));
});

test("Desktop 其余 anthropic-* / x-claude-code-* 头原样透传，其余头丢弃", () => {
  const plan = planUpstream(
    makeTable(),
    msg(BASE_BODY),
    {
      "x-claude-code-session-id": "sess-1",
      "x-claude-code-request-class": "main",
      "anthropic-organization": "org-xxx",
      "user-agent": "claude-desktop/1.0",
      "cookie": "secret",
    },
    "/v1/messages",
    "",
  );
  assert.equal(plan.headers["x-claude-code-session-id"], "sess-1");
  assert.equal(plan.headers["x-claude-code-request-class"], "main");
  assert.equal(plan.headers["anthropic-organization"], "org-xxx");
  assert.equal(plan.headers["user-agent"], undefined);
  assert.equal(plan.headers["cookie"], undefined);
});

test("buildRoutes：查不到的供应商与空 apiKey 跳过并汇总 warn", () => {
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (line: string) => warnings.push(line);
  try {
    const table = buildRoutes(
      [
        ...ENTRIES,
        { name: "claude-broken", provider: "u-missing", upstreamModel: "m" },
        { name: "claude-nokey", provider: "u-3", upstreamModel: "m" },
      ],
      (uuid: string) => {
        if (uuid === "u-3") return makeProvider({ inferenceGatewayApiKey: "" });
        return resolveProvider(uuid);
      },
    );
    assert.equal(table.size, 2);
    assert.equal(table.has("claude-broken"), false);
    assert.equal(table.has("claude-nokey"), false);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /2 条模型路由失效/);
  } finally {
    console.warn = origWarn;
  }
});

test("手动构造的表里 apiKey 为空：502 api_error", () => {
  const table: RouteTable = new Map([
    ["claude-sonnet-main", {
      providerName: "u-1",
      baseUrl: "https://api.deepseek.com/anthropic",
      authScheme: "x-api-key",
      apiKey: "",
      upstreamModel: "deepseek-chat",
    }],
  ]);
  assert.throws(
    () => planUpstream(table, msg(BASE_BODY), {}, "/v1/messages", ""),
    (err: unknown) => {
      assert.ok(err instanceof GatewayError);
      assert.equal(err.status, 502);
      assert.equal(err.type, "api_error");
      return true;
    },
  );
});

test("非法 JSON body：400 invalid_request_error", () => {
  assert.throws(
    () => planUpstream(makeTable(), { body: Buffer.from("not-json") }, {}, "/v1/messages", ""),
    (err: unknown) => {
      assert.ok(err instanceof GatewayError);
      assert.equal(err.status, 400);
      return true;
    },
  );
});

test("GatewayError 走 errors 模块的信封出口（§6 格式）", () => {
  const err = new GatewayError(404, "not_found_error", "没有模型 X 的路由");
  assert.deepEqual(errorBody(err.type, err.message), {
    type: "error",
    error: { type: "not_found_error", message: "没有模型 X 的路由" },
  });

  // sendError：writeHead + JSON body，可直接 end 给客户端。
  const statusCodes: number[] = [];
  const bodies: string[] = [];
  const fakeRes = {
    writeHead(status: number, headers: Record<string, string>) {
      statusCodes.push(status);
      assert.equal(headers["content-type"], "application/json");
    },
    end(body: string) {
      bodies.push(body);
    },
  } as never;
  sendError(fakeRes, err);
  assert.deepEqual(statusCodes, [404]);
  assert.equal(bodies[0], JSON.stringify({
    type: "error",
    error: { type: "not_found_error", message: "没有模型 X 的路由" },
  }));
});

test("Fast 去程：原生 speed=fast 且无映射时透传 upstreamModel 与 speed，requestModel 仍为别名", () => {
  const plan = planUpstream(
    makeTable(),
    msg({ ...BASE_BODY, speed: "fast" }),
    { "anthropic-beta": "fast-mode-2026-02-01" },
    "/v1/messages",
    "",
  );
  const sent = JSON.parse(plan.body.toString("utf8")) as Record<string, unknown>;
  assert.equal(sent.model, "deepseek-chat");
  assert.equal(sent.speed, "fast");
  assert.equal(plan.requestModel, "claude-sonnet-main");
  assert.equal(plan.headers["anthropic-beta"], "fast-mode-2026-02-01");
});

test("Fast 去程：命中 fastUpstreamModel 时换模型、删 speed，保留其余字段/beta/query 并重算 content-length", () => {
  const entries = [
    {
      name: "claude-sonnet-main",
      provider: "u-1",
      upstreamModel: "deepseek-chat",
      fastUpstreamModel: "  deepseek-fast  ",
      supportsFastMode: false,
    },
  ];
  const table = buildRoutes(entries, resolveProvider);
  const target = table.get("claude-sonnet-main");
  assert.equal(target?.fastUpstreamModel, "deepseek-fast", "buildRoutes 统一存 trim 后的值");
  assert.ok(!("supportsFastMode" in (target ?? {})), "RouteTarget 不携带 supportsFastMode");

  const plan = planUpstream(
    table,
    msg({ ...BASE_BODY, speed: "fast" }),
    { "anthropic-beta": "fast-mode-2026-02-01,other-beta", "content-length": "1" },
    "/v1/messages",
    "?beta=true",
  );
  assert.equal(plan.url, "https://api.deepseek.com/anthropic/v1/messages?beta=true");
  assert.equal(plan.requestModel, "claude-sonnet-main");
  const sent = JSON.parse(plan.body.toString("utf8")) as Record<string, unknown>;
  assert.equal(sent.model, "deepseek-fast");
  assert.ok(!("speed" in sent), "命中 Fast ID 映射后 speed 键必须不存在");
  const { model: _m, ...sentRest } = sent;
  const { model: _a, ...baseRest } = BASE_BODY;
  assert.deepEqual(sentRest, baseRest, "messages/max_tokens/system/stream/thinking 等全部保留");
  assert.equal(Number(plan.headers["content-length"]), plan.body.length);
  assert.equal(Number(plan.headers["content-length"]), Buffer.byteLength(JSON.stringify(sent)));
  assert.equal(plan.headers["anthropic-beta"], "fast-mode-2026-02-01,other-beta");

  const countTokens = planUpstream(
    table,
    msg({ ...BASE_BODY, speed: "fast" }),
    {},
    "/v1/messages/count_tokens",
    "",
  );
  const countSent = JSON.parse(countTokens.body.toString("utf8")) as Record<string, unknown>;
  assert.equal(countTokens.url, "https://api.deepseek.com/anthropic/v1/messages/count_tokens");
  assert.equal(countSent.model, "deepseek-fast");
  assert.ok(!("speed" in countSent), "count_tokens 与 messages 共用同一去程规则");
  assert.equal(countTokens.requestModel, "claude-sonnet-main");
});

test("Fast 去程：非 fast speed、非精确 fast 值、空/空白映射均不触发替换", () => {
  const fastTable = buildRoutes(
    [
      {
        name: "claude-sonnet-main",
        provider: "u-1",
        upstreamModel: "deepseek-chat",
        fastUpstreamModel: "deepseek-fast",
      },
    ],
    resolveProvider,
  );

  for (const value of ["standard", "other", "FAST", " fast", true]) {
    const plan = planUpstream(
      fastTable,
      msg({ ...BASE_BODY, speed: value }),
      {},
      "/v1/messages",
      "",
    );
    const sent = JSON.parse(plan.body.toString("utf8")) as Record<string, unknown>;
    assert.equal(sent.model, "deepseek-chat", `speed=${String(value)} 不应换 Fast 模型`);
    assert.equal(sent.speed, value, "未命中映射时 speed 原值保留");
  }

  const noSpeed = planUpstream(fastTable, msg(BASE_BODY), {}, "/v1/messages", "");
  const noSpeedBody = JSON.parse(noSpeed.body.toString("utf8")) as Record<string, unknown>;
  assert.equal(noSpeedBody.model, "deepseek-chat");
  assert.ok(!("speed" in noSpeedBody), "原本无 speed 时不因配置 fastUpstreamModel 而补写");

  const emptyTarget = {
    providerName: "u-1",
    baseUrl: "https://api.deepseek.com/anthropic",
    authScheme: "x-api-key" as const,
    apiKey: "sk-key",
    upstreamModel: "deepseek-chat",
    fastUpstreamModel: "",
  };
  const emptyTable: RouteTable = new Map([["claude-sonnet-main", emptyTarget]]);
  const emptyPlan = planUpstream(emptyTable, msg({ ...BASE_BODY, speed: "fast" }), {}, "/v1/messages", "");
  const emptyBody = JSON.parse(emptyPlan.body.toString("utf8")) as Record<string, unknown>;
  assert.equal(emptyBody.model, "deepseek-chat", "直接构造 RouteTarget 空字符串不触发映射");
  assert.equal(emptyBody.speed, "fast");

  const wsTable = buildRoutes(
    [{ name: "claude-sonnet-main", provider: "u-1", upstreamModel: "deepseek-chat", fastUpstreamModel: "   " }],
    resolveProvider,
  );
  assert.ok(!("fastUpstreamModel" in (wsTable.get("claude-sonnet-main") ?? {})), "buildRoutes 忽略纯空白映射");
});
