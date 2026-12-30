import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createServer,
  request as httpRequest,
  type RequestOptions,
  type Server,
  type ServerResponse,
} from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { format } from "node:util";
import type { TestContext } from "node:test";
import type { AddressInfo } from "node:net";

import type { AdvancedModelEntry, Provider } from "../core/types.ts";
import { add as addProvider } from "../core/archive/providers/index.ts";
import { create as createProfile } from "../core/archive/profiles/index.ts";
import { claudePaths } from "../core/archive/paths/index.ts";
import { runGatewayRun } from "../scripts/gateway-run.ts";
import { loadSettings, saveSettings } from "../core/settings/index.ts";
import type { GatewayHooks } from "../core/gateway/hooks.ts";

// ---------- Windows 上 node 测试运行器的已知缺陷规避 ----------
//
// node 24.11 的测试运行器把子进程的 v8 序列化帧和普通 stdout 混在同一个管道里
// 解析，且帧长度按有符号 32 位读取（nodejs/node#64061，后续 24.x 已修复）。
// 一旦普通日志紧跟在某个协议帧之后，非 ASCII 字节（中文/emoji 的 UTF-8 首字节
// 均 >= 0x80）就会被当成负的帧长度，整个文件直接报
// 「Unable to deserialize cloned data due to invalid or unsupported version」，
// 表现为随机某个用例处中断，单跑本文件又可能通过。
//
// 网关启动横幅（core/gateway/0-server 的「网关已启动：…」）是中文且必然打印，
// 因此这里把 console.log 改道到 stderr：stderr 由运行器按行转发、不参与协议
// 解析，日志照常可见，用例断言不受影响。console.warn/error 本来就写 stderr。
console.log = (...args: unknown[]): void => {
  process.stderr.write(`${format(...args)}\n`);
};

// ---------- startGateway 接口面（与 scripts/gateway-run.ts 同一份结构类型） ----------

type StartGatewayFn = (opts: {
  readonly port: number;
  readonly token: string;
  readonly entries: readonly AdvancedModelEntry[];
  readonly resolveProvider: (providerId: string) => Provider | undefined;
  readonly customHeaders?: Record<string, string>;
  readonly hooks?: GatewayHooks;
}) => Promise<{ readonly port: number; reload(): unknown; close(): unknown }>;

  /** core/gateway/0-server 未导出 startGateway 时为 undefined。 */
let startGateway: StartGatewayFn | undefined;
try {
  const mod = (await import("../core/gateway/0-server/index.ts")) as Record<string, unknown>;
  if (typeof mod.startGateway === "function") startGateway = mod.startGateway as StartGatewayFn;
} catch {
  startGateway = undefined;
}

/** 用例入口：未就绪则 skip 并中断执行。 */
function needGateway(t: TestContext): StartGatewayFn {
  if (startGateway === undefined) {
    t.skip("内核不可用：core/gateway/0-server 未导出 startGateway");
    throw new Error("unreachable");
  }
  return startGateway;
}

// ---------- 假上游 ----------

interface RecordedReq {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, unknown>;
  readonly body: Buffer;
}

interface Upstream {
  readonly server: Server;
  readonly url: string;
  readonly requests: RecordedReq[];
  /** 累计关闭过的上游 socket 数（掐断检测用）。 */
  socketClosedCount(): number;
}

function startUpstream(onRequest: (rec: RecordedReq, res: ServerResponse) => void): Promise<Upstream> {
  const requests: RecordedReq[] = [];
  let closedSockets = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const rec: RecordedReq = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers as Record<string, unknown>,
        body: Buffer.concat(chunks),
      };
      requests.push(rec);
      onRequest(rec, res);
    });
  });
  server.on("connection", (socket) => {
    socket.on("close", () => {
      closedSockets += 1;
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      resolve({
        server,
        url: `http://127.0.0.1:${port}`,
        requests,
        socketClosedCount: () => closedSockets,
      });
    });
  });
}

async function closeUpstream(upstream: Upstream): Promise<void> {
  (upstream.server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
  await new Promise<void>((resolve) => upstream.server.close(() => resolve()));
}

// ---------- 客户端 ----------

interface RawResponse {
  readonly status: number;
  readonly headers: Record<string, unknown>;
  readonly body: Buffer;
}

function rawRequest(
  port: number,
  opts: { readonly method: string; readonly path: string; readonly headers?: Record<string, string>; readonly body?: string | Buffer },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: opts.path,
        method: opts.method,
        headers: opts.headers,
      } as RequestOptions,
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) });
        });
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

async function waitFor(cond: () => boolean, ms = 3000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return cond();
}

// ---------- 网关夹具 ----------

const TOKEN = "claudeharbor-local";

const ENTRIES: readonly AdvancedModelEntry[] = [
  {
    name: "claude-sonnet-main",
    labelOverride: "DeepSeek 主力",
    descriptionOverride: "DeepSeek · deepseek-chat",
    supports1m: true,
    provider: "p-deepseek",
    upstreamModel: "deepseek-chat",
  },
  {
    name: "claude-opus-kimi",
    labelOverride: "Kimi K2",
    provider: "p-kimi",
    upstreamModel: "kimi-k2",
  },
  {
    // ⑦ 用：引用的供应商 key 为空，启动构建路由时应被跳过。
    name: "claude-haiku-broken",
    provider: "p-nokey",
    upstreamModel: "some-model",
  },
];

const CUSTOM_HEADERS: Record<string, string> = { "x-harbor-pass": "yes" };

/** 供应商解析：key 为空的 p-nokey 模拟「供应商文件里 key 缺失」。 */
function makeResolveProvider(upstreamUrl: string) {
  return (providerId: string): Provider | undefined => {
    if (providerId === "p-deepseek") {
      return {
        version: 1,
        inferenceGatewayBaseUrl: upstreamUrl,
        inferenceGatewayApiKey: "sk-deepseek-test",
        inferenceGatewayAuthScheme: "x-api-key",
      };
    }
    if (providerId === "p-kimi") {
      return {
        version: 1,
        inferenceGatewayBaseUrl: upstreamUrl,
        inferenceGatewayApiKey: "sk-kimi-test",
        inferenceGatewayAuthScheme: "bearer",
      };
    }
    if (providerId === "p-nokey") {
      return {
        version: 1,
        inferenceGatewayBaseUrl: upstreamUrl,
        inferenceGatewayApiKey: "",
        inferenceGatewayAuthScheme: "x-api-key",
      };
    }
    return undefined;
  };
}

/** 起网关：随机高位端口（30000+），EADDRINUSE 重试；返回实际端口。 */
async function startTestGateway(
  sg: StartGatewayFn,
  upstreamUrl: string,
): Promise<{ readonly gw: { readonly port: number; close(): unknown }; readonly port: number }> {
  let lastErr: unknown;
  for (let i = 0; i < 5; i += 1) {
    const port = 30000 + Math.floor(Math.random() * 20000);
    try {
      const gw = await sg({
        port,
        token: TOKEN,
        entries: ENTRIES,
        resolveProvider: makeResolveProvider(upstreamUrl),
        customHeaders: CUSTOM_HEADERS,
      });
      const actual = typeof gw?.port === "number" ? gw.port : port;
      return { gw, port: actual };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** §5.1 的非流式请求体（其余字段不动断言的基准）。 */
function chatBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "claude-sonnet-main",
    max_tokens: 8192,
    system: [{ type: "text", text: "你是 ClaudeHarbor 配置的助手。" }],
    messages: [{ role: "user", content: "你好，介绍下你自己" }],
    stream: false,
    thinking: { type: "adaptive" },
    ...overrides,
  };
}

const AUTH_HEADERS = {
  authorization: `Bearer ${TOKEN}`,
  "anthropic-version": "2023-06-01",
  "anthropic-beta": "context-management,effort-2025-11-24",
  "content-type": "application/json",
};

// ---------- 集成门槛 ----------

test("集成门槛：core/gateway/0-server 导出 startGateway", () => {
  assert.equal(typeof startGateway, "function", "内核不可用：core/gateway/0-server 未导出 startGateway");
});

// ---------- ① 鉴权双头 ----------

test("① 鉴权：Bearer 与 x-api-key 双头各放行一次，错 token 回 401 信封", async (t) => {
  const sg = needGateway(t);
  const upstream = await startUpstream((_rec, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  const { gw, port } = await startTestGateway(sg, upstream.url);
  t.after(async () => {
    await Promise.resolve(gw.close());
    await closeUpstream(upstream);
  });

  const body = JSON.stringify(chatBody());
  const viaBearer = await rawRequest(port, {
    method: "POST",
    path: "/v1/messages",
    headers: { ...AUTH_HEADERS },
    body,
  });
  assert.equal(viaBearer.status, 200);

  const viaApiKey = await rawRequest(port, {
    method: "POST",
    path: "/v1/messages",
    headers: {
      "x-api-key": TOKEN,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body,
  });
  assert.equal(viaApiKey.status, 200);

  const bad = await rawRequest(port, {
    method: "POST",
    path: "/v1/messages",
    headers: { ...AUTH_HEADERS, authorization: "Bearer wrong-token" },
    body,
  });
  assert.equal(bad.status, 401);
  const env = JSON.parse(bad.body.toString("utf8")) as {
    type: string;
    error: { type: string; message: string };
  };
  assert.equal(env.type, "error");
  assert.equal(env.error.type, "authentication_error");
  assert.equal(typeof env.error.message, "string");
  assert.equal(upstream.requests.length, 2);
});

// ---------- ② model 改写 ----------

test("② model 改写：假名→deepseek-chat、其余字段不动、?beta=true 保留到上游 path", async (t) => {
  const sg = needGateway(t);
  const upstream = await startUpstream((_rec, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "msg_01ABC", type: "message", model: "deepseek-chat" }));
  });
  const { gw, port } = await startTestGateway(sg, upstream.url);
  t.after(async () => {
    await Promise.resolve(gw.close());
    await closeUpstream(upstream);
  });

  const original = chatBody();
  const res = await rawRequest(port, {
    method: "POST",
    path: "/v1/messages?beta=true",
    headers: { ...AUTH_HEADERS },
    body: JSON.stringify(original),
  });
  assert.equal(res.status, 200);
  assert.equal(upstream.requests.length, 1);

  const rec = upstream.requests[0]!;
  assert.equal(rec.url, "/v1/messages?beta=true");
  const upstreamBody = JSON.parse(rec.body.toString("utf8")) as Record<string, unknown>;
  assert.equal(upstreamBody.model, "deepseek-chat");
  const rest = { ...upstreamBody };
  delete rest.model;
  const originalRest = { ...original };
  delete originalRest.model;
  assert.deepEqual(rest, originalRest);
  assert.equal(rec.headers["x-api-key"], "sk-deepseek-test");
  assert.equal(rec.headers.authorization, undefined);
  assert.equal(rec.headers["anthropic-beta"], "context-management,effort-2025-11-24");
  assert.equal(rec.headers["anthropic-version"], "2023-06-01");
  assert.equal(rec.headers["x-harbor-pass"], "yes");
  assert.equal(rec.headers["content-type"], "application/json");
  assert.equal(Number(rec.headers["content-length"]), rec.body.length);
});

test("供应商 Header 端到端：真实上游收到动态会话，reload 后立即使用新配置", async (t) => {
  const sg = needGateway(t);
  const upstream = await startUpstream((_rec, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "msg_headers", type: "message", model: "deepseek-chat" }));
  });
  let providerHeaders: Record<string, string> = {
    "x-conversation": "{{sessionId}}",
    "x-provider-version": "one",
  };
  const gw = await sg({
    port: 0,
    token: TOKEN,
    entries: [ENTRIES[0]!],
    resolveProvider: () => ({
      version: 1,
      inferenceGatewayBaseUrl: upstream.url,
      inferenceGatewayApiKey: "sk-test",
      inferenceGatewayAuthScheme: "x-api-key",
      inferenceGatewayHeaders: providerHeaders,
    }),
  });
  t.after(async () => {
    await Promise.resolve(gw.close());
    await closeUpstream(upstream);
  });

  const first = await rawRequest(gw.port, {
    method: "POST",
    path: "/v1/messages",
    headers: { ...AUTH_HEADERS, "x-claude-code-session-id": "cc-native-session" },
    body: JSON.stringify(chatBody()),
  });
  assert.equal(first.status, 200);
  assert.equal(upstream.requests[0]?.headers["x-conversation"], "cc-native-session");
  assert.equal(upstream.requests[0]?.headers["x-provider-version"], "one");

  providerHeaders = { "x-conversation": "{{sessionId}}", "x-provider-version": "two" };
  gw.reload();
  const second = await rawRequest(gw.port, {
    method: "POST",
    path: "/v1/messages",
    headers: AUTH_HEADERS,
    body: JSON.stringify(chatBody({ session_id: "metadata-fallback-session" })),
  });
  assert.equal(second.status, 200);
  assert.equal(upstream.requests[1]?.headers["x-conversation"], "metadata-fallback-session");
  assert.equal(upstream.requests[1]?.headers["x-provider-version"], "two");
});

// ---------- ③ 非流式：模型回写 + 头透传 ----------

test("③ 非流式：响应 model 回写为客户端别名，其余字段与头不变", async (t) => {
  const sg = needGateway(t);
  const upstreamBody = JSON.stringify({
    id: "msg_01ABC",
    type: "message",
    role: "assistant",
    model: "deepseek-chat",
    content: [
      { type: "thinking", thinking: "用户在问..." },
      { type: "text", text: "你好！我是..." },
    ],
    stop_reason: "end_turn",
    usage: {
      input_tokens: 25,
      output_tokens: 42,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  });
  const upstream = await startUpstream((_rec, res) => {
    res.writeHead(200, {
      "content-type": "application/json",
      "request-id": "req_abc",
      "anthropic-ratelimit-unified-requests-limit": "1000",
      "anthropic-ratelimit-unified-requests-remaining": "999",
      "x-should-retry": "false",
    });
    res.end(upstreamBody);
  });
  const { gw, port } = await startTestGateway(sg, upstream.url);
  t.after(async () => {
    await Promise.resolve(gw.close());
    await closeUpstream(upstream);
  });

  const res = await rawRequest(port, {
    method: "POST",
    path: "/v1/messages",
    headers: { ...AUTH_HEADERS },
    body: JSON.stringify(chatBody()),
  });
  assert.equal(res.status, 200);
  const parsed = JSON.parse(res.body.toString("utf8")) as Record<string, unknown>;
  assert.equal(parsed.model, "claude-sonnet-main");
  const expected = JSON.parse(upstreamBody) as Record<string, unknown>;
  expected.model = "claude-sonnet-main";
  assert.deepEqual(parsed, expected, "除 model 外响应字段不得变化");
  assert.equal(Number(res.headers["content-length"]), res.body.length, "改写后必须重算 content-length");
  assert.equal(res.headers["request-id"], "req_abc");
  assert.equal(res.headers["anthropic-ratelimit-unified-requests-limit"], "1000");
  assert.equal(res.headers["anthropic-ratelimit-unified-requests-remaining"], "999");
  assert.equal(res.headers["x-should-retry"], "false");
});

// ---------- ④ SSE 逐字节透传 ----------

test("④ 流式：SSE 事件块与 ping 保留，message_start 的 model 回写", async (t) => {
  const sg = needGateway(t);
  // §5.2 的完整事件序列 + 长思考期间的 ping（网关不得剥离）。
  const ssePayload = [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"msg_01ABC","type":"message","role":"assistant","model":"deepseek-chat","content":[],"stop_reason":null,"usage":{"input_tokens":25,"output_tokens":0}}}',
    "",
    'event: content_block_start',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
    "",
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"用户"}}',
    "",
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"在问"}}',
    "",
    'event: ping',
    'data: {}',
    "",
    'event: content_block_stop',
    'data: {"type":"content_block_stop","index":0}',
    "",
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42}}',
    "",
    'event: message_stop',
    'data: {"type":"message_stop"}',
    "",
    "data: [DONE]",
    "",
  ].join("\n");
  const upstream = await startUpstream((_rec, res) => {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      "anthropic-ratelimit-unified-requests-remaining": "999",
    });
    // 分三块推：第一块切在 message_start 的 data JSON 中间，验证跨块缓冲。
    res.write(ssePayload.slice(0, 60));
    setTimeout(() => {
      res.write(ssePayload.slice(60, 900));
      setTimeout(() => {
        res.end(ssePayload.slice(900));
      }, 25);
    }, 25);
  });
  const { gw, port } = await startTestGateway(sg, upstream.url);
  t.after(async () => {
    await Promise.resolve(gw.close());
    await closeUpstream(upstream);
  });

  const res = await rawRequest(port, {
    method: "POST",
    path: "/v1/messages",
    headers: { ...AUTH_HEADERS },
    body: JSON.stringify(chatBody({ stream: true })),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers["content-type"], "text/event-stream");
  assert.equal(res.headers["anthropic-ratelimit-unified-requests-remaining"], "999");
  assert.deepEqual(
    res.body,
    Buffer.from(ssePayload.replace('"model":"deepseek-chat"', '"model":"claude-sonnet-main"'), "utf8"),
    "只允许 message_start 的 model 变化，其余事件字节一致",
  );
  assert.ok(res.body.includes("event: ping\r\ndata: {}\r\n") || res.body.includes("event: ping\ndata: {}\n"));
});

// ---------- ⑤ 客户端中断掐断上游 ----------

test("⑤ 客户端中断：上游 socket 被掐（防白烧 token）", async (t) => {
  const sg = needGateway(t);
  const upstream = await startUpstream((_rec, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('event: message_start\ndata: {"type":"message_start"}\n\n');
    const timer = setInterval(() => {
      try {
        res.write("event: ping\ndata: {}\n\n");
      } catch {
        // socket 已被掐
      }
    }, 100);
    res.on("close", () => clearInterval(timer));
    // 故意不 end：长思考流。
  });
  const { gw, port } = await startTestGateway(sg, upstream.url);
  t.after(async () => {
    await Promise.resolve(gw.close());
    await closeUpstream(upstream);
  });

  const closedBefore = upstream.socketClosedCount();
  await new Promise<void>((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: "/v1/messages",
        method: "POST",
        headers: { ...AUTH_HEADERS },
      } as RequestOptions,
      (res) => {
        res.once("data", () => {
          // Desktop 侧断开。
          req.destroy();
        });
        res.resume();
      },
    );
    req.on("error", () => resolve()); // destroy 触发的 ECONNRESET 属预期
    req.on("close", () => resolve());
    req.on("error", reject); // 占位：node 允许重复监听，首个 resolve 生效
    req.end(JSON.stringify(chatBody({ stream: true })));
  });

  const aborted = await waitFor(() => upstream.socketClosedCount() > closedBefore);
  assert.equal(aborted, true, "客户端断开后上游 socket 应被网关掐断");
});

// ---------- ⑥ 未知假名 404 ----------

test("⑥ 未知假名：404 not_found_error 信封，请求不抵达上游", async (t) => {
  const sg = needGateway(t);
  const upstream = await startUpstream((_rec, res) => {
    res.writeHead(200).end("{}");
  });
  const { gw, port } = await startTestGateway(sg, upstream.url);
  t.after(async () => {
    await Promise.resolve(gw.close());
    await closeUpstream(upstream);
  });

  const res = await rawRequest(port, {
    method: "POST",
    path: "/v1/messages",
    headers: { ...AUTH_HEADERS },
    body: JSON.stringify(chatBody({ model: "claude-unknown-model" })),
  });
  assert.equal(res.status, 404);
  const env = JSON.parse(res.body.toString("utf8")) as { type: string; error: { type: string } };
  assert.equal(env.type, "error");
  assert.equal(env.error.type, "not_found_error");
  assert.equal(upstream.requests.length, 0);
});

// ---------- ⑦ 供应商 key 缺失 → 路由被跳过 ----------

test("⑦ 供应商 key 缺失：buildRoutes 跳过该路由，请求它回 404", async (t) => {
  const sg = needGateway(t);
  const upstream = await startUpstream((_rec, res) => {
    res.writeHead(200).end("{}");
  });
  const { gw, port } = await startTestGateway(sg, upstream.url);
  t.after(async () => {
    await Promise.resolve(gw.close());
    await closeUpstream(upstream);
  });

  const res = await rawRequest(port, {
    method: "POST",
    path: "/v1/messages",
    headers: { ...AUTH_HEADERS },
    body: JSON.stringify(chatBody({ model: "claude-haiku-broken" })),
  });
  assert.equal(res.status, 404);
  const env = JSON.parse(res.body.toString("utf8")) as { type: string; error: { type: string } };
  assert.equal(env.type, "error");
  assert.equal(env.error.type, "not_found_error");
  assert.equal(upstream.requests.length, 0);
});

// ---------- ⑧ 模型发现本地包装 ----------

test("⑧ GET /v1/models：本地包装 id/display_name/description/supports1m，不触上游", async (t) => {
  const sg = needGateway(t);
  const upstream = await startUpstream((_rec, res) => {
    res.writeHead(200).end("{}");
  });
  const { gw, port } = await startTestGateway(sg, upstream.url);
  t.after(async () => {
    await Promise.resolve(gw.close());
    await closeUpstream(upstream);
  });

  const res = await rawRequest(port, {
    method: "GET",
    path: "/v1/models?limit=1000",
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(res.status, 200);
  const listing = JSON.parse(res.body.toString("utf8")) as {
    data: Array<Record<string, unknown>>;
    has_more: boolean;
    first_id: string;
    last_id: string;
  };
  // §11/gateway.md：清单来源 = inferenceModels 全部条目（含坏路由条目——
  // 路由是否有效是请求期的事，发现列表照实展示）。description 只写用户填的
  // descriptionOverride，没填的条目不带这个键（Desktop 回退到按 id 套官方文案）。
  assert.deepEqual(listing.data, [
    {
      type: "model",
      id: "claude-sonnet-main",
      display_name: "DeepSeek 主力",
      description: "DeepSeek · deepseek-chat",
      created_at: "2024-01-01T00:00:00Z",
      supports1m: true,
    },
    {
      type: "model",
      id: "claude-opus-kimi",
      display_name: "Kimi K2",
      created_at: "2024-01-01T00:00:00Z",
    },
    {
      type: "model",
      id: "claude-haiku-broken",
      display_name: "claude-haiku-broken",
      created_at: "2024-01-01T00:00:00Z",
    },
  ]);
  assert.equal(listing.has_more, false);
  assert.equal(listing.first_id, "claude-sonnet-main");
  assert.equal(listing.last_id, "claude-haiku-broken");
  assert.equal(upstream.requests.length, 0, "模型发现是纯本地包装，不请求上游");
});

test("⑧b modelsResponse：描述裁剪空白、超长截断，空白描述不带键", async () => {
  const { modelsResponse } = await import("../core/gateway/models/index.ts");
  const listing = modelsResponse([
    { name: "claude-a", descriptionOverride: "  Kimi · kimi-k2  " },
    { name: "claude-b", descriptionOverride: "x".repeat(150) },
    { name: "claude-c", descriptionOverride: "   " },
    { name: "claude-d" },
  ]) as { data: Array<Record<string, unknown>> };

  assert.equal(listing.data[0]?.description, "Kimi · kimi-k2", "首尾空白裁剪");
  assert.equal(
    listing.data[1]?.description,
    `${"x".repeat(100)}…`,
    "超过 100 字符截断并加省略号",
  );
  assert.ok(!("description" in (listing.data[2] ?? {})), "纯空白描述不带键");
  assert.ok(!("description" in (listing.data[3] ?? {})), "未填描述不带键");
});

// ---------- ⑨ 预热探针 ----------

test("⑨ HEAD /api/hello 回 200", async (t) => {
  const sg = needGateway(t);
  const upstream = await startUpstream((_rec, res) => {
    res.writeHead(200).end("{}");
  });
  const { gw, port } = await startTestGateway(sg, upstream.url);
  t.after(async () => {
    await Promise.resolve(gw.close());
    await closeUpstream(upstream);
  });

  const res = await rawRequest(port, { method: "HEAD", path: "/api/hello" });
  assert.equal(res.status, 200);
});

// ---------- ⑩ base 路径可达性 ----------

test("⑩ base 路径 GET/HEAD 回 200", async (t) => {
  const sg = needGateway(t);
  const upstream = await startUpstream((_rec, res) => {
    res.writeHead(200).end("{}");
  });
  const { gw, port } = await startTestGateway(sg, upstream.url);
  t.after(async () => {
    await Promise.resolve(gw.close());
    await closeUpstream(upstream);
  });

  const get = await rawRequest(port, { method: "GET", path: "/" });
  assert.equal(get.status, 200);
  const head = await rawRequest(port, { method: "HEAD", path: "/" });
  assert.equal(head.status, 200);
});

// ---------- ⑪ 未知路径 404 ----------

test("⑪ 未知路径回 404 not_found_error 信封", async (t) => {
  const sg = needGateway(t);
  const upstream = await startUpstream((_rec, res) => {
    res.writeHead(200).end("{}");
  });
  const { gw, port } = await startTestGateway(sg, upstream.url);
  t.after(async () => {
    await Promise.resolve(gw.close());
    await closeUpstream(upstream);
  });

  const res = await rawRequest(port, { method: "GET", path: "/no/such/path" });
  assert.equal(res.status, 404);
  const env = JSON.parse(res.body.toString("utf8")) as { type: string; error: { type: string } };
  assert.equal(env.type, "error");
  assert.equal(env.error.type, "not_found_error");
});

// ---------- ⑫ count_tokens ----------

test("⑫ count_tokens：端到端透传上游 {input_tokens}", async (t) => {
  const sg = needGateway(t);
  const upstream = await startUpstream((rec, res) => {
    // §12：第 2 步与聊天同款替换后转给上游（path 保留 count_tokens）。
    assert.ok(rec.url.startsWith("/v1/messages/count_tokens"));
    const body = JSON.parse(rec.body.toString("utf8")) as Record<string, unknown>;
    assert.equal(body.model, "deepseek-chat");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ input_tokens: 42 }));
  });
  const { gw, port } = await startTestGateway(sg, upstream.url);
  t.after(async () => {
    await Promise.resolve(gw.close());
    await closeUpstream(upstream);
  });

  const res = await rawRequest(port, {
    method: "POST",
    path: "/v1/messages/count_tokens",
    headers: { ...AUTH_HEADERS },
    body: JSON.stringify({
      model: "claude-sonnet-main",
      system: "你是一个 helpful 助手",
      messages: [{ role: "user", content: "用一句话解释量子纠缠" }],
    }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body.toString("utf8")), { input_tokens: 42 });
  assert.equal(upstream.requests.length, 1);
});

// ---------- ⑬ 健康检查 ----------

test("⑬ GET /health：免鉴权 200，routes = 路由表有效路由数", async (t) => {
  const sg = needGateway(t);
  const upstream = await startUpstream((_rec, res) => {
    res.writeHead(200).end("{}");
  });
  const { gw, port } = await startTestGateway(sg, upstream.url);
  t.after(async () => {
    await Promise.resolve(gw.close());
    await closeUpstream(upstream);
  });

  const res = await rawRequest(port, { method: "GET", path: "/health" });
  assert.equal(res.status, 200);
  assert.equal(res.headers["content-type"], "application/json; charset=utf-8");
  const body = JSON.parse(res.body.toString("utf8")) as { status: string; routes: number };
  assert.equal(body.status, "ok");
  // ENTRIES 共 3 条，其中 p-nokey 的 key 为空被构建跳过：有效路由 2 条。
  assert.equal(body.routes, 2);
});

test("reload：供应商更新后不重开端口即可重建路由快照", async (t) => {
  const start = needGateway(t);
  let current: Provider | undefined = {
    version: 1,
    inferenceGatewayBaseUrl: "https://example.com/anthropic",
    inferenceGatewayApiKey: "sk-test",
    inferenceGatewayAuthScheme: "x-api-key",
    inferenceGatewayHeaders: { "x-session": "{{sessionId}}" },
  };
  const handle = await start({
    port: 0,
    token: "tok",
    entries: [{ name: "claude-reload", provider: "provider", upstreamModel: "model" }],
    resolveProvider: () => current,
  });
  t.after(() => handle.close());

  const routes = async (): Promise<number> => {
    const response = await rawRequest(handle.port, { method: "GET", path: "/health" });
    return (JSON.parse(response.body.toString("utf8")) as { routes: number }).routes;
  };
  assert.equal(await routes(), 1);
  current = undefined;
  handle.reload();
  assert.equal(await routes(), 0);
  current = {
    version: 1,
    inferenceGatewayBaseUrl: "https://example.com/anthropic",
    inferenceGatewayApiKey: "sk-new",
    inferenceGatewayAuthScheme: "bearer",
  };
  handle.reload();
  assert.equal(await routes(), 1);
});

// ---------- scripts/gateway-run.ts 可测面 ----------

test("gateway-run：参数缺失回 2", async () => {
  assert.equal(await runGatewayRun([], {}), 2);
  assert.equal(await runGatewayRun(["a", "b"], {}), 2);
});

test("gateway-run：profile 不存在回 1", async () => {
  const home = mkdtempSync(join(tmpdir(), "harbor-gwrun-"));
  try {
    assert.equal(await runGatewayRun(["不存在的profile"], { home }), 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("gateway-run：standard/readOnly 拒绝（仅 advanced 需要网关）", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "harbor-gwrun-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const provider = addProvider(
    {
      name: "p1",
      inferenceGatewayBaseUrl: "https://example.com/anthropic",
      inferenceGatewayApiKey: "sk-x",
      inferenceGatewayAuthScheme: "x-api-key",
    },
    { home },
  );
  createProfile(
    {
      name: "std",
      mode: "standard",
      inferenceModels: [{ name: "claude-sonnet-main", provider: provider.id }],
    },
    { home },
  );
  assert.equal(await runGatewayRun(["std"], { home }), 1);
});

test("gateway-run：一致性门禁不过 → 拒绝启动（退出 1，提示两侧必须一致）", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "harbor-gwrun-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const provider = addProvider(
    {
      name: "p1",
      inferenceGatewayBaseUrl: "https://example.com/anthropic",
      inferenceGatewayApiKey: "sk-x",
      inferenceGatewayAuthScheme: "x-api-key",
    },
    { home },
  );
  const entry = createProfile(
    {
      name: "adv-gate",
      mode: "advanced",
      port: 45679,
      gatewayToken: "tok",
      inferenceModels: [{ name: "claude-sonnet-main", provider: provider.id, upstreamModel: "deepseek-chat" }],
    },
    { home },
  );
  // 造差异：覆写 Claude 侧 profile 文件（创建即同步的产物被改乱）。
  const libDir = claudePaths(home).configLibrary;
  writeFileSync(
    join(libDir, `${entry.id}.json`),
    JSON.stringify({ inferenceProvider: "gateway", inferenceGatewayApiKey: "tampered" }),
  );

  const errors: string[] = [];
  const origError = console.error;
  console.error = (...a: unknown[]) => {
    errors.push(a.map(String).join(" "));
  };
  let code: number;
  try {
    code = await runGatewayRun(["adv-gate"], { home });
  } finally {
    console.error = origError;
  }
  assert.equal(code, 1);
  assert.ok(
    errors.some((e) => e.includes("网关启动前两侧必须一致")),
    `stderr 应含门禁拒绝语，实际：${errors.join(" | ")}`,
  );
});

test("gateway-run：advanced 而 core 缺 gateway 命名空间 → 中文提示回 0（不阻塞 activate）", async (t) => {
  if (startGateway !== undefined) {
    t.skip("gateway 已交付后此分支不可达（见 gateway-run 的启动路径，需人工联调）");
    return;
  }
  const home = mkdtempSync(join(tmpdir(), "harbor-gwrun-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const provider = addProvider(
    {
      name: "p1",
      inferenceGatewayBaseUrl: "https://example.com/anthropic",
      inferenceGatewayApiKey: "sk-x",
      inferenceGatewayAuthScheme: "x-api-key",
    },
    { home },
  );
  createProfile(
    {
      name: "adv",
      mode: "advanced",
      port: 45678,
      gatewayToken: "tok",
      inferenceModels: [{ name: "claude-sonnet-main", provider: provider.id, upstreamModel: "deepseek-chat" }],
    },
    { home },
  );
  assert.equal(await runGatewayRun(["adv"], { home }), 0);
});


test("gateway-run：启动时快照注入 autoMode hooks，未重启不随磁盘变更，重启后生效", async (t) => {
  const blocker = createServer((_req, res) => { res.end(); });
  await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => blocker.close(() => resolve())));
  const occupiedPort = (blocker.address() as AddressInfo).port;
  const home = mkdtempSync(join(tmpdir(), "harbor-gwrun-hooks-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const provider = addProvider(
    {
      name: "p-auto",
      inferenceGatewayBaseUrl: "https://example.com/anthropic",
      inferenceGatewayApiKey: "sk-x",
      inferenceGatewayAuthScheme: "x-api-key",
    },
    { home },
  );
  const profile = createProfile(
    {
      name: "adv-auto-hooks",
      mode: "advanced",
      port: occupiedPort,
      gatewayToken: "tok",
      inferenceModels: [{ name: "claude-sonnet-main", provider: provider.id, upstreamModel: "deepseek-chat" }],
    },
    { home },
  );
  saveSettings({
    ...loadSettings(home),
    autoMode: { enabled: true, providerId: provider.id, model: "deepseek-classifier", timeoutMs: 12345 },
  }, home);

  const captured: Array<{ readonly hooks?: GatewayHooks }> = [];
  const fakeStart: StartGatewayFn = async (opts) => {
    captured.push(opts);
    return { port: occupiedPort, reload() {}, close() {} };
  };
  const hookInput = {
    endpoint: "/v1/messages" as const,
    search: "",
    headers: { "anthropic-beta": "dangerous-tool-use-2026-09-03" },
    rawBody: Buffer.from(JSON.stringify({
      model: "claude-sonnet-main",
      messages: [{ role: "user", content: "hi" }],
      safeguards: [{ type: "dangerous_tool_use", classifier_context: { rules: { deny: [] } } }],
    }), "utf8"),
    signal: new AbortController().signal,
  };

  const code = await runGatewayRun([profile.id], {
    home,
    startGateway: fakeStart,
    waitForShutdown: async () => {},
  });
  assert.equal(code, 0);
  const hooks1 = captured[0]?.hooks;
  assert.equal(typeof hooks1?.interceptRequest, "function");
  const first = hooks1!.interceptRequest!(hookInput);
  assert.ok(first !== null);
  assert.equal("safeguards" in JSON.parse(first!.body.toString("utf8")), false);

  saveSettings({ ...loadSettings(home), autoMode: { ...loadSettings(home).autoMode, enabled: false } }, home);
  assert.ok(hooks1!.interceptRequest!(hookInput) !== null, "旧 hooks 仍使用启动期快照");

  await runGatewayRun([profile.id], { home, startGateway: fakeStart, waitForShutdown: async () => {} });
  const hooks2 = captured[1]?.hooks;
  assert.ok(hooks2?.interceptRequest !== undefined);
  assert.equal(hooks2.interceptRequest(hookInput), null, "重启读取关闭态快照后不再拦截");
});

test("Fast 模型发现：modelsResponse 仅在 true 时输出 supportsFastMode，不泄漏也不派生 fastUpstreamModel", async () => {
  const { modelsResponse } = await import("../core/gateway/models/index.ts");
  const entries: AdvancedModelEntry[] = [
    {
      name: "claude-fast-on",
      labelOverride: "Fast On",
      descriptionOverride: "Fast 模型描述",
      supports1m: true,
      supportsFastMode: true,
      provider: "p-deepseek",
      upstreamModel: "up-on",
      fastUpstreamModel: "real-fast-on",
    },
    {
      name: "claude-fast-off",
      supportsFastMode: false,
      provider: "p-deepseek",
      upstreamModel: "up-off",
      fastUpstreamModel: "real-fast-off",
    },
    {
      name: "claude-fast-unset",
      provider: "p-kimi",
      upstreamModel: "up-unset",
    },
  ];
  const listing = modelsResponse(entries) as {
    data: Array<Record<string, unknown>>;
    first_id: string | null;
    last_id: string | null;
    has_more: boolean;
  };

  assert.equal(listing.data.length, 3, "不额外派生 fastUpstreamModel 模型项");
  assert.equal(listing.first_id, "claude-fast-on");
  assert.equal(listing.last_id, "claude-fast-unset");
  assert.deepEqual(listing.data[0], {
    type: "model",
    id: "claude-fast-on",
    display_name: "Fast On",
    description: "Fast 模型描述",
    created_at: "2024-01-01T00:00:00Z",
    supports1m: true,
    supportsFastMode: true,
  });
  assert.ok(!("supportsFastMode" in (listing.data[1] ?? {})), "false 不输出 supportsFastMode");
  assert.ok(!("supportsFastMode" in (listing.data[2] ?? {})), "未设置不输出 supportsFastMode");
  for (const item of listing.data) {
    assert.ok(!("fastUpstreamModel" in item), "响应条目不得含 fastUpstreamModel");
    assert.notEqual(item.id, "real-fast-on");
    assert.notEqual(item.id, "real-fast-off");
  }
});

test("Fast 模型发现：真实 HTTP GET /v1/models 发布 supportsFastMode 且不泄漏 fastUpstreamModel", async (t) => {
  const upstream = await startUpstream((_rec, res) => {
    res.writeHead(500).end("must not be called");
  });
  const fastEntries: readonly AdvancedModelEntry[] = [
    {
      name: "claude-disc-fast",
      labelOverride: "Fast 发现",
      supportsFastMode: true,
      provider: "p-deepseek",
      upstreamModel: "up-disc",
      fastUpstreamModel: "up-disc-fast",
    },
    {
      name: "claude-disc-plain",
      supportsFastMode: false,
      provider: "p-kimi",
      upstreamModel: "up-disc-plain",
      fastUpstreamModel: "up-disc-plain-fast",
    },
  ];
  const sg = needGateway(t);
  const gw = await sg({
    port: 0,
    token: TOKEN,
    entries: fastEntries,
    resolveProvider: makeResolveProvider(upstream.url),
  });
  t.after(async () => {
    await Promise.resolve(gw.close());
    await closeUpstream(upstream);
  });

  const res = await rawRequest(gw.port, {
    method: "GET",
    path: "/v1/models",
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(res.status, 200);
  const listing = JSON.parse(res.body.toString("utf8")) as { data: Array<Record<string, unknown>> };
  assert.equal(listing.data.length, 2);
  assert.equal(listing.data[0]?.id, "claude-disc-fast");
  assert.equal(listing.data[0]?.supportsFastMode, true);
  assert.ok(!("fastUpstreamModel" in (listing.data[0] ?? {})));
  assert.equal(listing.data[1]?.id, "claude-disc-plain");
  assert.ok(!("supportsFastMode" in (listing.data[1] ?? {})));
  assert.ok(!("fastUpstreamModel" in (listing.data[1] ?? {})));
  assert.equal(upstream.requests.length, 0, "模型发现不打上游");
});

async function startFastHttpGateway(
  t: TestContext,
  upstream: Upstream,
  entries: readonly AdvancedModelEntry[],
): Promise<{ readonly port: number }> {
  const sg = needGateway(t);
  const gw = await sg({
    port: 0,
    token: TOKEN,
    entries,
    resolveProvider: makeResolveProvider(upstream.url),
  });
  t.after(async () => {
    await Promise.resolve(gw.close());
    await closeUpstream(upstream);
  });
  return { port: gw.port };
}

test("Fast HTTP：独立 Fast ID 换模型删 speed、beta 与 query 透传，响应恢复别名且保留 usage.speed", async (t) => {
  const upstream = await startUpstream((_rec, res) => {
    res.writeHead(200, {
      "content-type": "application/json",
      "anthropic-fast-output-tokens-remaining": "88",
    });
    res.end(
      JSON.stringify({
        id: "msg_fast_http",
        type: "message",
        role: "assistant",
        model: "real-upstream-fast-id",
        content: [{ type: "text", text: "fast ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 11, output_tokens: 22, speed: "fast" },
      }),
    );
  });
  const { port } = await startFastHttpGateway(t, upstream, [
    {
      name: "claude-fast-map",
      provider: "p-deepseek",
      upstreamModel: "up-normal",
      fastUpstreamModel: "up-fast-deploy",
      supportsFastMode: true,
    },
  ]);

  const res = await rawRequest(port, {
    method: "POST",
    path: "/v1/messages?beta=true",
    headers: { ...AUTH_HEADERS, "anthropic-beta": "fast-mode-2026-02-01" },
    body: JSON.stringify(chatBody({ model: "claude-fast-map", speed: "fast" })),
  });
  assert.equal(res.status, 200);
  assert.equal(upstream.requests.length, 1);
  const rec = upstream.requests[0]!;
  assert.equal(rec.url, "/v1/messages?beta=true");
  const upstreamBody = JSON.parse(rec.body.toString("utf8")) as Record<string, unknown>;
  assert.equal(upstreamBody.model, "up-fast-deploy");
  assert.ok(!("speed" in upstreamBody), "独立 Fast 上游收到换后的模型且无 speed");
  assert.equal(upstreamBody.max_tokens, 8192);
  assert.equal(rec.headers["anthropic-beta"], "fast-mode-2026-02-01");
  assert.equal(Number(rec.headers["content-length"]), rec.body.length);

  const parsed = JSON.parse(res.body.toString("utf8")) as Record<string, unknown>;
  assert.equal(parsed.model, "claude-fast-map", "响应顶层 model 恢复为客户端别名");
  assert.deepEqual(parsed.usage, { input_tokens: 11, output_tokens: 22, speed: "fast" });
  assert.equal(res.headers["anthropic-fast-output-tokens-remaining"], "88");
});

test("Fast HTTP：未配 fastUpstreamModel 的原生 Fast 透传 upstreamModel 与 speed", async (t) => {
  const upstream = await startUpstream((_rec, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "msg_native",
        type: "message",
        role: "assistant",
        model: "up-native",
        content: [{ type: "text", text: "native ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 2, output_tokens: 3, speed: "fast" },
      }),
    );
  });
  const { port } = await startFastHttpGateway(t, upstream, [
    {
      name: "claude-fast-native",
      provider: "p-deepseek",
      upstreamModel: "up-native",
      supportsFastMode: true,
    },
  ]);

  const res = await rawRequest(port, {
    method: "POST",
    path: "/v1/messages",
    headers: { ...AUTH_HEADERS },
    body: JSON.stringify(chatBody({ model: "claude-fast-native", speed: "fast" })),
  });
  assert.equal(res.status, 200);
  assert.equal(upstream.requests.length, 1);
  const upstreamBody = JSON.parse(upstream.requests[0]!.body.toString("utf8")) as Record<string, unknown>;
  assert.equal(upstreamBody.model, "up-native");
  assert.equal(upstreamBody.speed, "fast");
  const parsed = JSON.parse(res.body.toString("utf8")) as Record<string, unknown>;
  assert.equal(parsed.model, "claude-fast-native");
  assert.deepEqual(parsed.usage, { input_tokens: 2, output_tokens: 3, speed: "fast" });
});

test("Fast HTTP：SSE message_start 模型名恢复别名且不补写缺失的 usage.speed", async (t) => {
  const ssePayload = [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"msg_fast_sse","type":"message","role":"assistant","model":"real-sse-fast","content":[],"stop_reason":null,"usage":{"input_tokens":5,"output_tokens":0}}}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":9}}',
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
    'data: [DONE]',
    '',
  ].join("\n");
  const upstream = await startUpstream((_rec, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(ssePayload);
  });
  const { port } = await startFastHttpGateway(t, upstream, [
    {
      name: "claude-fast-sse",
      provider: "p-deepseek",
      upstreamModel: "up-sse-normal",
      fastUpstreamModel: "up-sse-fast",
      supportsFastMode: false,
    },
  ]);

  const res = await rawRequest(port, {
    method: "POST",
    path: "/v1/messages",
    headers: { ...AUTH_HEADERS },
    body: JSON.stringify(chatBody({ model: "claude-fast-sse", speed: "fast", stream: true })),
  });
  assert.equal(res.status, 200);
  assert.equal(upstream.requests.length, 1);
  const upstreamBody = JSON.parse(upstream.requests[0]!.body.toString("utf8")) as Record<string, unknown>;
  assert.equal(upstreamBody.model, "up-sse-fast", "supportsFastMode: false 不影响路由映射");
  assert.ok(!("speed" in upstreamBody));

  const text = res.body.toString("utf8");
  assert.ok(text.includes('"model":"claude-fast-sse"'), "SSE message_start 模型名恢复为请求别名");
  assert.ok(!text.includes("real-sse-fast"));
  const deltaLine = text.split("\n").find((line) => line.startsWith("data: ") && line.includes('"message_delta"'));
  assert.ok(deltaLine);
  const delta = JSON.parse(deltaLine.slice(6)) as { usage: Record<string, unknown> };
  assert.deepEqual(delta.usage, { output_tokens: 9 }, "上游未返回 usage.speed 时网关不补写");
});

test("Fast HTTP：上游 429 限流原样透传状态/响应头/错误体且只打上游 1 次（不重试不降级）", async (t) => {
  const errText = JSON.stringify({
    type: "error",
    error: { type: "rate_limit_error", message: "fast capacity exhausted" },
  });
  const upstream = await startUpstream((_rec, res) => {
    res.writeHead(429, {
      "content-type": "application/json",
      "retry-after": "17",
      "anthropic-fast-output-tokens-remaining": "0",
    });
    res.end(errText);
  });
  const { port } = await startFastHttpGateway(t, upstream, [
    {
      name: "claude-fast-429",
      provider: "p-deepseek",
      upstreamModel: "up-429-normal",
      fastUpstreamModel: "up-429-fast",
      supportsFastMode: true,
    },
  ]);

  const res = await rawRequest(port, {
    method: "POST",
    path: "/v1/messages",
    headers: { ...AUTH_HEADERS },
    body: JSON.stringify(chatBody({ model: "claude-fast-429", speed: "fast" })),
  });
  assert.equal(res.status, 429);
  assert.equal(res.headers["retry-after"], "17");
  assert.equal(res.headers["anthropic-fast-output-tokens-remaining"], "0");
  assert.equal(res.body.toString("utf8"), errText, "错误体不被改写");
  assert.equal(upstream.requests.length, 1, "网关不得自动重试或降级普通模型");
  const sent = JSON.parse(upstream.requests[0]!.body.toString("utf8")) as Record<string, unknown>;
  assert.equal(sent.model, "up-429-fast");
  assert.ok(!("speed" in sent));
});

test("Fast HTTP：上游 400 错误原样透传且只打上游 1 次（不剥 speed 重发）", async (t) => {
  const errText = JSON.stringify({
    type: "error",
    error: { type: "invalid_request_error", message: "model does not support speed or not found" },
  });
  const upstream = await startUpstream((_rec, res) => {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(errText);
  });
  const { port } = await startFastHttpGateway(t, upstream, [
    {
      name: "claude-fast-400",
      provider: "p-deepseek",
      upstreamModel: "up-400-normal",
      fastUpstreamModel: "up-400-fast",
    },
  ]);

  const res = await rawRequest(port, {
    method: "POST",
    path: "/v1/messages",
    headers: { ...AUTH_HEADERS },
    body: JSON.stringify(chatBody({ model: "claude-fast-400", speed: "fast" })),
  });
  assert.equal(res.status, 400);
  assert.equal(res.body.toString("utf8"), errText);
  assert.equal(upstream.requests.length, 1);
  const sent = JSON.parse(upstream.requests[0]!.body.toString("utf8")) as Record<string, unknown>;
  assert.equal(sent.model, "up-400-fast");
  assert.ok(!("speed" in sent));
});
