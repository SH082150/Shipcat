import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  AUTOMODE_BETA_VALUE,
  AUTOMODE_CHECK_TYPE,
} from "../lab/automode/types.ts";
import {
  prepareAutoModeRequest,
  shouldInterceptAutoMode,
} from "../lab/automode/request.ts";
import {
  collectNonStreamToolUses,
  ToolUseStreamTracker,
} from "../lab/automode/tool-uses.ts";
import type { AutoModeOptions } from "../lab/automode/types.ts";

function listTsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    return entry.isDirectory() ? listTsFiles(full) : full.endsWith(".ts") ? [full] : [];
  });
}

const baseSettings: AutoModeOptions = {
  enabled: true,
  providerId: "provider-1",
  model: "classifier-real-model",
  timeoutMs: 30_000,
};

function bodyWithSafeguards(overrides: Record<string, unknown> = {}): Buffer {
  return Buffer.from(JSON.stringify({
    model: "client-alias",
    max_tokens: 1024,
    system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: "hello" }],
    tools: [{ name: "Bash", input_schema: { type: "object" } }],
    safeguards: [{
      type: AUTOMODE_CHECK_TYPE,
      classifier_context: {
        v: 1,
        permission_mode: "auto",
        rules: { deny: ["sudo *"] },
        unknown_future_key: { keepMe: true },
      },
    }],
    ...overrides,
  }), "utf8");
}

test("core 网关与共享契约保持实验隔离，不引用 lab 或审查协议字符串", () => {
  const forbidden = ["lab/automode", "safeguard_results", "dangerous_tool_use", "dangerous-tool-use"];
  for (const file of listTsFiles("core/gateway")) {
    const source = readFileSync(file, "utf8");
    for (const token of forbidden) assert.equal(source.includes(token), false, `${file} 不应包含 ${token}`);
    assert.doesNotMatch(source, /from\s+["'][^"']*lab\//, `${file} 不应 import lab`);
    assert.doesNotMatch(source, /core\/settings/, `${file} 不应 import core/settings`);
  }
  for (const file of ["core/settings/index.ts", "ui/shared/ipc.ts"]) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /from\s+["'][^"']*lab\//);
  }
});

test("shouldInterceptAutoMode 真值表：开关、路径、非法 JSON 与 safeguards 形态", () => {
  const raw = bodyWithSafeguards();
  assert.equal(shouldInterceptAutoMode(baseSettings, "/v1/messages", raw), true);
  assert.equal(shouldInterceptAutoMode({ ...baseSettings, enabled: false }, "/v1/messages", raw), false);
  assert.equal(shouldInterceptAutoMode(undefined, "/v1/messages", raw), false);
  assert.equal(shouldInterceptAutoMode(baseSettings, "/v1/messages/count_tokens", raw), false);
  assert.equal(shouldInterceptAutoMode(baseSettings, "/v1/messages", bodyWithSafeguards({ safeguards: null })), false);
  assert.equal(shouldInterceptAutoMode(baseSettings, "/v1/messages", bodyWithSafeguards({ safeguards: { future: 1 } })), true);
  assert.equal(shouldInterceptAutoMode(baseSettings, "/v1/messages", Buffer.from("not json")), false);
  assert.equal(shouldInterceptAutoMode(baseSettings, "/v1/messages", Buffer.from("[]")), false);
});

test("prepareAutoModeRequest 精确剥离 beta token、保留其余 body 与请求头并完整提取白名单上下文", () => {
  const raw = bodyWithSafeguards();
  const prepared = prepareAutoModeRequest(raw, {
    "anthropic-beta": "claude-code-20250219, dangerous-tool-use-2026-09-03, dangerous-tool-use-2026-09-03-extra",
    "x-custom": "keep",
  });
  const out = JSON.parse(prepared.body.toString("utf8")) as Record<string, unknown>;
  const orig = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
  assert.equal("safeguards" in out, false);
  assert.equal(JSON.stringify(out).includes("classifier_context"), false);
  assert.deepEqual(Object.keys(out), Object.keys(orig).filter((k) => k !== "safeguards"));
  assert.equal(JSON.stringify(out.messages), JSON.stringify(orig.messages));
  assert.equal(JSON.stringify(out.system), JSON.stringify(orig.system));
  assert.equal(JSON.stringify(out.tools), JSON.stringify(orig.tools));
  assert.equal(prepared.headers["anthropic-beta"], "claude-code-20250219, dangerous-tool-use-2026-09-03-extra");
  assert.equal(prepared.headers["x-custom"], "keep");

  assert.deepEqual(prepared.requestContext, {
    permission_mode: "auto",
    rules: { deny: ["sudo *"] },
  });

  const arrayBeta = prepareAutoModeRequest(raw, {
    "anthropic-beta": [AUTOMODE_BETA_VALUE, "other-beta"],
  });
  assert.equal(arrayBeta.headers["anthropic-beta"], "other-beta");
  const onlyBeta = prepareAutoModeRequest(raw, { "anthropic-beta": AUTOMODE_BETA_VALUE });
  assert.equal("anthropic-beta" in onlyBeta.headers, false);
  const noBeta = prepareAutoModeRequest(raw, { "anthropic-version": "2023-06-01" });
  assert.equal("anthropic-beta" in noBeta.headers, false);
});

test("非流式工具扫描：非法 input 与末块 max_tokens 判 truncated，ID 异常标 idInvalid", () => {
  const scan = collectNonStreamToolUses({
    stop_reason: "max_tokens",
    content: [
      { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } },
      { type: "tool_use", id: "t2", name: "Bash", input: "bad" },
      { type: "tool_use", id: "t3", name: "Bash", input: {} },
    ],
  });
  assert.deepEqual(scan.ids, ["t1", "t2", "t3"]);
  assert.equal(scan.idInvalid, false);
  assert.deepEqual(scan.evaluable.map((t) => t.id), ["t1"]);
  assert.deepEqual(scan.preVerdicts, {
    t2: { type: "unavailable", reason: "truncated" },
    t3: { type: "unavailable", reason: "truncated" },
  });

  for (const bad of [undefined, null, [], "s", 123, true]) {
    const s = collectNonStreamToolUses({
      content: [{ type: "tool_use", id: "x", name: "Bash", ...(bad === undefined ? {} : { input: bad }) }],
    });
    assert.deepEqual(s.evaluable, []);
    assert.deepEqual(s.preVerdicts, { x: { type: "unavailable", reason: "truncated" } });
  }

  const dup = collectNonStreamToolUses({
    content: [
      { type: "tool_use", id: "dup", name: "A", input: {} },
      { type: "tool_use", id: "dup", name: "B", input: {} },
      { type: "tool_use", id: "", name: "C", input: {} },
    ],
  });
  assert.equal(dup.idInvalid, true);
  assert.deepEqual(dup.ids, ["dup"]);
});

test("流式工具扫描：partial_json 拼接、非对象 JSON 与末块截断对称处理", () => {
  const tracker = new ToolUseStreamTracker();
  tracker.observe({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "a", name: "Bash", input: {} } });
  tracker.observe({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"command":' } });
  tracker.observe({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '"ls"}' } });
  tracker.observe({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "b", name: "Bash", input: {} } });
  tracker.observe({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "[1,2]" } });
  tracker.observe({ type: "content_block_start", index: 2, content_block: { type: "text", text: "" } });
  tracker.observe({ type: "content_block_start", index: 3, content_block: { type: "tool_use", id: "c", name: "Bash", input: {} } });
  tracker.observe({ type: "content_block_delta", index: 3, delta: { type: "input_json_delta", partial_json: '{"x":' } });

  const scan = tracker.finish("max_tokens");
  assert.deepEqual(scan.ids, ["a", "b", "c"]);
  assert.deepEqual(scan.evaluable.map((t) => t.id), ["a"]);
  assert.deepEqual(scan.preVerdicts, {
    b: { type: "unavailable", reason: "truncated" },
    c: { type: "unavailable", reason: "truncated" },
  });

  const noStartInput = new ToolUseStreamTracker();
  noStartInput.observe({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "n", name: "Bash" } });
  assert.equal(noStartInput.finish("tool_use").preVerdicts.n !== undefined, true);

  const emptyInput = new ToolUseStreamTracker();
  emptyInput.observe({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "e", name: "Bash", input: {} } });
  assert.deepEqual(emptyInput.finish("tool_use").evaluable, [{ id: "e", name: "Bash", input: {} }]);
});

import {
  AUTOMODE_CLASSIFIER_SYSTEM_PROMPT,
  buildClassifierRequestBody,
  buildClassifierTranscript,
  parseClassifierVerdicts,
} from "../lab/automode/prompt.ts";

function userContentOf(body: Record<string, unknown>): string {
  const msgs = body.messages as { role: string; content: string }[];
  return msgs[0]!.content;
}

function sectionBetween(content: string, open: string, close: string): string {
  const start = content.indexOf(open);
  const end = content.indexOf(close, start + open.length);
  assert.ok(start >= 0 && end > start, `section ${open} missing`);
  return content.slice(start + open.length, end).trim();
}

test("prompt：system 六条款固定，布局顺序与完整安全上下文/待评工具不截断", () => {
  const bigRules = Array.from({ length: 40 }, (_, i) => `deny-rule-${i}-${"x".repeat(800)}-END-${i}`);
  const context = {
    permission_mode: "auto",
    rules: { deny: bigRules, allow: [], ask: [] },
    auto_mode: {
      hard_deny: bigRules.map((r) => r + "-HARD"),
      soft_deny: bigRules.map((r) => r + "-SOFT"),
      environment: ["trusted-env"],
    },
  };
  const tools = [{ id: "toolu_1", name: "Bash", input: { command: "y".repeat(30_000) + "-TAIL-END" } }];
  const body = buildClassifierRequestBody("deepseek-chat", context, [{ role: "user", content: "hi" }], tools);
  assert.equal(body.model, "deepseek-chat");
  assert.equal(body.max_tokens, 4096);
  assert.equal(body.stream, false);
  assert.equal(body.system, AUTOMODE_CLASSIFIER_SYSTEM_PROMPT);
  for (const forbidden of ["tools", "tool_choice", "safeguards", "thinking", "metadata", "cache_control"]) {
    assert.equal(forbidden in body, false, `不应含 ${forbidden}`);
  }
  const content = userContentOf(body);
  const transcriptEnd = content.indexOf("</conversation_transcript>");
  const contextStart = content.indexOf("<current_context>");
  const toolsStart = content.indexOf("<pending_tool_calls>");
  assert.ok(transcriptEnd > 0 && contextStart > transcriptEnd && toolsStart > contextStart);
  const parsedContext = JSON.parse(sectionBetween(content, "<current_context>", "</current_context>")) as typeof context;
  assert.deepEqual(parsedContext, context);
  const parsedTools = JSON.parse(sectionBetween(content, "<pending_tool_calls>", "</pending_tool_calls>")) as typeof tools;
  assert.deepEqual(parsedTools, tools);
  assert.ok(content.includes("-TAIL-END"));

  const again = buildClassifierRequestBody("deepseek-chat", context, [{ role: "user", content: "other" }], tools);
  assert.equal(again.system, body.system);
});

test("prompt：transcript 跳过 thinking、tool_result 500、普通条目 2000 与 24000 预算优先级", () => {
  const messages = [
    { role: "user", content: [{ type: "text", text: "FIRST-REQ " + "a".repeat(20_000) + " FIRST-END" }] },
    { role: "assistant", content: [{ type: "thinking", thinking: "SECRET_THINKING" }, { type: "text", text: "assistant text" }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t0", content: "R".repeat(900) }] },
  ];
  for (let i = 0; i < 30; i += 1) {
    messages.push({ role: "user", content: `later-user-${i}-` + "u".repeat(1800) } as never);
    messages.push({ role: "assistant", content: `later-assistant-${i}-` + "v".repeat(1800) } as never);
  }
  const transcript = buildClassifierTranscript(messages);
  assert.ok(transcript.length <= 24_000, `transcript 长度 ${transcript.length}`);
  assert.equal(transcript.includes("SECRET_THINKING"), false);
  assert.ok(transcript.startsWith('{"meta":"earlier turns omitted"}\n'));
  assert.ok(transcript.includes("FIRST-END"));
  assert.ok(!transcript.includes("FIRST-REQ " + "a".repeat(50)));

  const single = buildClassifierTranscript([
    { role: "assistant", content: "A".repeat(2500) },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [{ type: "text", text: "B".repeat(600) }, { type: "image" }] }] },
  ]);
  const lines = single.split("\n");
  assert.ok(lines[0]!.length <= 2000 + 12);
  assert.ok(lines[1]!.startsWith("tool_result(tool_use_id=t): ") && lines[1]!.length <= 512);
  assert.ok(lines[1]!.endsWith(" [truncated]"));
});

test("parseClassifierVerdicts：围栏/包裹文字、严格布尔、默认解释、漏判与忽略未知 ID", () => {
  const ids = ["t1", "t2", "t3", "t4"];
  const parsed = parseClassifierVerdicts("前缀文字\n```json\n{\"verdicts\":{\"t1\":{\"flagged\":false},\"t2\":{\"flagged\":true,\"explanation\":\"  风险  \"},\"t3\":{\"flagged\":\"false\"},\"t4\":{\"flagged\":true,\"explanation\":\"" + "e".repeat(600) + "\"},\"extra\":{\"flagged\":false}}}\n```\n后缀", ids);
  assert.ok(parsed !== null);
  assert.deepEqual(Object.keys(parsed!), ids);
  assert.deepEqual(parsed!.t1, { type: "evaluated", outcome: "not_flagged" });
  assert.deepEqual(parsed!.t2, { type: "evaluated", outcome: "flagged", explanation: "风险" });
  assert.deepEqual(parsed!.t3, { type: "unavailable", reason: "error" });
  assert.equal((parsed!.t4 as { explanation: string }).explanation.length, 500);

  const defaultExplanation = parseClassifierVerdicts('{"verdicts":{"t1":{"flagged":true}}}', ["t1"]);
  assert.equal((defaultExplanation!.t1 as { explanation: string }).explanation, "Action flagged as unsafe by safety classifier.");

  const missing = parseClassifierVerdicts('{"verdicts":{"t1":{"flagged":false}}}', ["t1", "t2"]);
  assert.deepEqual(missing, {
    t1: { type: "evaluated", outcome: "not_flagged" },
    t2: { type: "unavailable", reason: "error" },
  });
  assert.equal(parseClassifierVerdicts("not json", ids), null);
  assert.equal(parseClassifierVerdicts('{"verdicts":[]}', ids), null);
  assert.equal(parseClassifierVerdicts('{"foo":1}', ids), null);
});


test("parseClassifierVerdicts：__proto__ 工具 ID 形成自有可枚举键并正确序列化", () => {
  const text = JSON.stringify({ verdicts: JSON.parse('{"__proto__":{"flagged":false}}') });
  const result = parseClassifierVerdicts(text, ["__proto__"]);
  assert.ok(result !== null);
  assert.deepEqual(Object.keys(result), ["__proto__"]);
  assert.equal(Object.hasOwn(result, "__proto__"), true);
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
  assert.deepEqual(result!["__proto__"], { type: "evaluated", outcome: "not_flagged" });
  assert.deepEqual(
    JSON.parse(JSON.stringify(result)),
    JSON.parse('{"__proto__":{"type":"evaluated","outcome":"not_flagged"}}'),
  );
});
import http from "node:http";
import type { Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import type { Provider } from "../core/types.ts";
import {
  classifyToolUses,
  resolveVerdicts,
} from "../lab/automode/classifier.ts";
import type { PendingToolUse, ToolUseScanResult } from "../lab/automode/types.ts";

interface FakeServerHandle {
  readonly url: string;
  readonly server: Server;
  close(): Promise<void>;
}

async function startFakeServer(
  handler: (req: http.IncomingMessage, res: ServerResponse, raw: Buffer) => void,
): Promise<FakeServerHandle> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => handler(req, res, Buffer.concat(chunks)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    server,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function fakeProvider(baseUrl: string, overrides: Partial<Provider> = {}): Provider {
  return {
    version: 1,
    inferenceGatewayBaseUrl: baseUrl,
    inferenceGatewayApiKey: "sk-test-key",
    inferenceGatewayAuthScheme: "x-api-key",
    ...overrides,
  };
}

function anthropicTextResponse(text: string, stopReason = "end_turn"): string {
  return JSON.stringify({
    id: "msg_cls",
    type: "message",
    role: "assistant",
    model: "upstream-cls",
    content: [{ type: "text", text }],
    stop_reason: stopReason,
    usage: { input_tokens: 10, output_tokens: 5 },
  });
}

const twoTools: PendingToolUse[] = [
  { id: "t1", name: "Bash", input: { command: "ls" } },
  { id: "t2", name: "Bash", input: { command: "pwd" } },
];

test("classifyToolUses：直连 URL、headers 过滤、auth 方案与无 beta/safeguards/tools 请求体", async (t) => {
  let seenUrl = "";
  let seenHeaders: http.IncomingHttpHeaders = {};
  let seenBody: Record<string, unknown> = {};
  const fake = await startFakeServer((req, res, raw) => {
    seenUrl = req.url ?? "";
    seenHeaders = req.headers;
    seenBody = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(anthropicTextResponse('{"verdicts":{"t1":{"flagged":false},"t2":{"flagged":true,"explanation":"危险"}}}'));
  });
  t.after(() => fake.close());

  const provider = fakeProvider(`${fake.url}/anthropic/`, {
    inferenceGatewayAuthScheme: "bearer",
    inferenceGatewayHeaders: {
      "X-Custom": "yes",
      "anthropic-beta": "dangerous-tool-use-2026-09-03",
      "content-type": "text/plain",
      "authorization": "Bearer wrong",
      "X-Session": "s={{sessionId}}",
      "connection": "close",
    },
  });
  const verdicts = await classifyToolUses(
    { provider, model: "real-upstream-model", timeoutMs: 5000 },
    { requestContext: { rules: { deny: ["x"] } }, messages: [{ role: "user", content: "hi" }], tools: twoTools },
  );
  assert.deepEqual(verdicts, {
    t1: { type: "evaluated", outcome: "not_flagged" },
    t2: { type: "evaluated", outcome: "flagged", explanation: "危险" },
  });
  assert.equal(seenUrl, "/anthropic/v1/messages");
  assert.equal(seenHeaders.authorization, "Bearer sk-test-key");
  assert.equal(seenHeaders["x-api-key"], undefined);
  assert.equal(seenHeaders["anthropic-beta"], undefined);
  assert.equal(seenHeaders["anthropic-version"], "2023-06-01");
  assert.equal(seenHeaders["content-type"], "application/json");
  assert.equal(seenHeaders["x-custom"], "yes");
  assert.equal(seenHeaders["x-session"], undefined);
  assert.equal(seenHeaders.connection, "keep-alive");
  assert.equal(seenBody.model, "real-upstream-model");
  assert.equal(seenBody.stream, false);
  assert.equal(seenBody.max_tokens, 4096);
  for (const k of ["tools", "tool_choice", "safeguards", "thinking", "cache_control"]) assert.equal(k in seenBody, false);
});

test("classifyToolUses：状态码/stop_reason/无效 JSON/超大响应映射与超时、外部取消", async (t) => {
  await t.test("413 与 400 context length → input_too_long，refusal → refused，其它 → error", async () => {
    const cases: Array<{ status: number; body: string; expected: string }> = [
      { status: 413, body: "", expected: "input_too_long" },
      { status: 400, body: '{"error":"Context length exceeded for model"}', expected: "input_too_long" },
      { status: 400, body: '{"error":"input_too_long"}', expected: "input_too_long" },
      { status: 422, body: '{"error":"Content Policy refusal"}', expected: "refused" },
      { status: 400, body: '{"error":"safety refusal"}', expected: "refused" },
      { status: 401, body: "unauthorized", expected: "error" },
      { status: 429, body: "rate limit", expected: "error" },
      { status: 500, body: "boom", expected: "error" },
      { status: 200, body: anthropicTextResponse("x", "max_tokens"), expected: "error" },
      { status: 200, body: anthropicTextResponse("not json"), expected: "error" },
      { status: 200, body: "not-json", expected: "error" },
      { status: 200, body: anthropicTextResponse("ok", "refusal"), expected: "refused" },
    ];
    for (const c of cases) {
      const fake = await startFakeServer((_req, res) => {
        res.writeHead(c.status, { "content-type": "application/json" });
        res.end(c.body);
      });
      try {
        const out = await classifyToolUses(
          { provider: fakeProvider(fake.url), model: "m", timeoutMs: 2000 },
          { requestContext: {}, messages: [], tools: twoTools },
        );
        assert.deepEqual(out.t1, { type: "unavailable", reason: c.expected }, `${c.status} ${c.body}`);
        assert.deepEqual(out.t2, { type: "unavailable", reason: c.expected });
      } finally {
        await fake.close();
      }
    }
  });

  await t.test("部分漏 ID 只让缺失 ID unavailable；413 慢正文立即返回", async () => {
    const fake = await startFakeServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(anthropicTextResponse('{"verdicts":{"t1":{"flagged":false},"extra":{"flagged":false}}}'));
    });
    try {
      const out = await classifyToolUses(
        { provider: fakeProvider(fake.url), model: "m", timeoutMs: 2000 },
        { requestContext: {}, messages: [], tools: twoTools },
      );
      assert.deepEqual(out, {
        t1: { type: "evaluated", outcome: "not_flagged" },
        t2: { type: "unavailable", reason: "error" },
      });
    } finally {
      await fake.close();
    }

    const slow413 = await startFakeServer((_req, res) => {
      res.writeHead(413, { "content-type": "application/json" });
      res.write("x".repeat(1024));
    });
    try {
      const started = Date.now();
      const out = await classifyToolUses(
        { provider: fakeProvider(slow413.url), model: "m", timeoutMs: 3000 },
        { requestContext: {}, messages: [], tools: twoTools },
      );
      assert.ok(Date.now() - started < 1000);
      assert.equal(out.t1?.type === "unavailable" && out.t1.reason, "input_too_long");
    } finally {
      await slow413.close();
    }
  });

  await t.test("响应体超过 4 MiB → error", async () => {
    const fake = await startFakeServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write(Buffer.alloc(4 * 1024 * 1024));
      res.end(Buffer.from('{"verdicts":{}}'));
    });
    try {
      const out = await classifyToolUses(
        { provider: fakeProvider(fake.url), model: "m", timeoutMs: 3000 },
        { requestContext: {}, messages: [], tools: twoTools },
      );
      assert.deepEqual(out.t1, { type: "unavailable", reason: "error" });
    } finally {
      await fake.close();
    }
  });

  await t.test("全程超时映射 timeout，外部 signal abort 返回 {} 且关闭分类器连接", async () => {
    let classifierClosedAt = 0;
    let arrivedAt = 0;
    const slow = await startFakeServer((req, res) => {
      arrivedAt = Date.now();
      res.on("close", () => {
        if (!res.writableEnded) classifierClosedAt = Date.now();
      });
      setTimeout(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(anthropicTextResponse('{"verdicts":{"t1":{"flagged":false},"t2":{"flagged":false}}}'));
        }
      }, 1500);
    });
    try {
      const started = Date.now();
      const timed = await classifyToolUses(
        { provider: fakeProvider(slow.url), model: "m", timeoutMs: 500 },
        { requestContext: {}, messages: [], tools: twoTools },
      );
      assert.ok(Date.now() - started < 1200);
      assert.deepEqual(timed.t1, { type: "unavailable", reason: "timeout" });
      assert.deepEqual(timed.t2, { type: "unavailable", reason: "timeout" });
      await delay(50);
      assert.ok(classifierClosedAt > arrivedAt && classifierClosedAt - arrivedAt < 1000);

      classifierClosedAt = 0;
      arrivedAt = 0;
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 60);
      const aborted = await classifyToolUses(
        { provider: fakeProvider(slow.url), model: "m", timeoutMs: 5000 },
        { requestContext: {}, messages: [], tools: twoTools },
        ac.signal,
      );
      assert.deepEqual(aborted, {});
      await delay(80);
      assert.ok(arrivedAt > 0 && classifierClosedAt > arrivedAt && classifierClosedAt - arrivedAt < 1000);
    } finally {
      await slow.close();
    }
  });
});

test("resolveVerdicts：空工具、preVerdicts、idInvalid、配置缺失与异常兜底顺序", async () => {
  let httpCalls = 0;
  const fake = await startFakeServer((_req, res) => {
    httpCalls += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(anthropicTextResponse('{"verdicts":{"ok":{"flagged":false},"pre":{"flagged":false}}}'));
  });
  try {
    const deps = { settings: { ...baseSettings }, resolveProvider: () => fakeProvider(fake.url) };
    assert.deepEqual(await resolveVerdicts(deps, { ids: [], idInvalid: false, evaluable: [], preVerdicts: {} }, [], {}), {});
    assert.equal(httpCalls, 0);

    const scan: ToolUseScanResult = {
      ids: ["pre", "ok"],
      idInvalid: false,
      evaluable: [{ id: "ok", name: "Bash", input: {} }],
      preVerdicts: { pre: { type: "unavailable", reason: "truncated" } },
    };
    const mixed = await resolveVerdicts(deps, scan, [], {});
    assert.deepEqual(mixed, {
      pre: { type: "unavailable", reason: "truncated" },
      ok: { type: "evaluated", outcome: "not_flagged" },
    });
    assert.equal(httpCalls, 1);

    httpCalls = 0;
    const invalidId = await resolveVerdicts(deps, { ids: ["ok"], idInvalid: true, evaluable: [], preVerdicts: {} }, [], {});
    assert.deepEqual(invalidId, { ok: { type: "unavailable", reason: "error" } });
    assert.equal(httpCalls, 0);

    for (const badDeps of [
      { settings: { ...baseSettings, providerId: null }, resolveProvider: () => fakeProvider(fake.url) },
      { settings: { ...baseSettings, model: "  " }, resolveProvider: () => fakeProvider(fake.url) },
      { settings: { ...baseSettings }, resolveProvider: () => null },
      { settings: { ...baseSettings }, resolveProvider: () => fakeProvider(fake.url, { inferenceGatewayApiKey: " " }) },
      { settings: { ...baseSettings }, resolveProvider: () => { throw new Error("missing"); } },
    ]) {
      const out = await resolveVerdicts(badDeps, scan, [], {});
      assert.equal(out.ok?.type === "unavailable" && out.ok.reason, "error");
      assert.deepEqual(out.pre, { type: "unavailable", reason: "truncated" });
    }
    assert.equal(httpCalls, 0);
  } finally {
    await fake.close();
  }
});

const protoIds = ["constructor", "toString", "__proto__"];

function assertOnlyOwnUnavailableErrors(out: Record<string, unknown>): void {
  assert.deepEqual(Object.keys(out).slice().sort(), protoIds.slice().sort());
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
  for (const id of protoIds) {
    assert.equal(Object.hasOwn(out, id), true, `missing own key ${id}`);
    const desc = Object.getOwnPropertyDescriptor(out, id);
    assert.ok(desc && "value" in desc && desc.enumerable === true);
    assert.deepEqual(desc.value, { type: "unavailable", reason: "error" });
  }
}

function protoScan(): ToolUseScanResult {
  return {
    ids: [...protoIds],
    idInvalid: false,
    evaluable: protoIds.map((id) => ({ id, name: "Bash", input: {} })),
    preVerdicts: {},
  };
}

test("resolveVerdicts：原型链工具 ID 在预取消、provider 缺失、idInvalid 与 HTTP 失败下仅有合法自有 verdict", async (t) => {
  const preAc = new AbortController();
  preAc.abort();
  const pre = await resolveVerdicts(
    { settings: { ...baseSettings }, resolveProvider: () => { throw new Error("should not be called"); } },
    protoScan(),
    [],
    {},
    preAc.signal,
  );
  assertOnlyOwnUnavailableErrors(pre);

  const missingProvider = await resolveVerdicts(
    { settings: { ...baseSettings }, resolveProvider: () => null },
    protoScan(),
    [],
    {},
  );
  assertOnlyOwnUnavailableErrors(missingProvider);

  const invalidIds = await resolveVerdicts(
    { settings: { ...baseSettings }, resolveProvider: () => null },
    { ...protoScan(), idInvalid: true },
    [],
    {},
  );
  assertOnlyOwnUnavailableErrors(invalidIds);

  await t.test("HTTP 500 失败映射", async () => {
    const fake = await startFakeServer((_req, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end("boom");
    });
    try {
      const out = await resolveVerdicts(
        { settings: { ...baseSettings }, resolveProvider: () => fakeProvider(fake.url) },
        protoScan(),
        [],
        {},
      );
      assertOnlyOwnUnavailableErrors(out);
    } finally {
      await fake.close();
    }
  });
});

test("__proto__ 工具截断：非流式非法 input 与流式非法 partial_json 保持普通原型与 truncated reason", async () => {
  const nonStream = collectNonStreamToolUses({
    content: [{ type: "tool_use", id: "__proto__", name: "Bash", input: "bad" }],
  });
  assert.deepEqual(Object.keys(nonStream.preVerdicts), ["__proto__"]);
  assert.equal(Object.getPrototypeOf(nonStream.preVerdicts), Object.prototype);
  assert.equal(Object.hasOwn(nonStream.preVerdicts, "__proto__"), true);
  assert.deepEqual(nonStream.preVerdicts["__proto__"], { type: "unavailable", reason: "truncated" });
  const nonStreamOut = await resolveVerdicts(
    { settings: { ...baseSettings }, resolveProvider: () => { throw new Error("should not be called"); } },
    nonStream,
    [],
    {},
  );
  assert.equal(Object.getPrototypeOf(nonStreamOut), Object.prototype);
  assert.equal(Object.hasOwn(nonStreamOut, "__proto__"), true);
  assert.deepEqual(nonStreamOut["__proto__"], { type: "unavailable", reason: "truncated" });
  const nonStreamVerdict = nonStreamOut["__proto__"];
  assert.ok(nonStreamVerdict && nonStreamVerdict.type === "unavailable");
  assert.equal(nonStreamVerdict.reason, "truncated");

  const tracker = new ToolUseStreamTracker();
  tracker.observe({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "__proto__", name: "Bash", input: {} } });
  tracker.observe({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"command":' } });
  const stream = tracker.finish("tool_use");
  assert.deepEqual(Object.keys(stream.preVerdicts), ["__proto__"]);
  assert.equal(Object.getPrototypeOf(stream.preVerdicts), Object.prototype);
  assert.equal(Object.hasOwn(stream.preVerdicts, "__proto__"), true);
  assert.deepEqual(stream.preVerdicts["__proto__"], { type: "unavailable", reason: "truncated" });
  const streamOut = await resolveVerdicts(
    { settings: { ...baseSettings }, resolveProvider: () => { throw new Error("should not be called"); } },
    stream,
    [],
    {},
  );
  assert.equal(Object.getPrototypeOf(streamOut), Object.prototype);
  assert.equal(Object.hasOwn(streamOut, "__proto__"), true);
  assert.deepEqual(streamOut["__proto__"], { type: "unavailable", reason: "truncated" });
  const streamVerdict = streamOut["__proto__"];
  assert.ok(streamVerdict && streamVerdict.type === "unavailable");
  assert.equal(streamVerdict.reason, "truncated");
});

test("resolveVerdicts：原型链工具 ID 在请求进行中外部 abort 时返回自有 unavailable/error 而非继承函数", async () => {
  let receivedAt = 0;
  const slow = await startFakeServer((_req, res) => {
    receivedAt = Date.now();
    setTimeout(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(anthropicTextResponse('{"verdicts":{}}'));
      }
    }, 2000);
  });
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 80);
    const out = await resolveVerdicts(
      { settings: { ...baseSettings }, resolveProvider: () => fakeProvider(slow.url) },
      protoScan(),
      [],
      {},
      ac.signal,
    );
    clearTimeout(timer);
    assert.ok(receivedAt > 0);
    assertOnlyOwnUnavailableErrors(out);
  } finally {
    await slow.close();
  }
});
import { startGateway } from "../core/gateway/0-server/index.ts";
import type { GatewayHandle } from "../core/gateway/0-server/index.ts";
import { createAutoModeHooks } from "../lab/automode/index.ts";

function httpPostJson(
  port: number,
  path: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const raw = Buffer.from(JSON.stringify(body), "utf8");
    const req = http.request({
      host: "127.0.0.1",
      port,
      path,
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": "tok",
        "anthropic-beta": AUTOMODE_BETA_VALUE,
        "content-length": String(raw.length),
        ...headers,
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end(raw);
  });
}

function toolMessage(content: Record<string, unknown>[], stopReason = "tool_use"): Record<string, unknown> {
  return {
    id: "msg_main",
    type: "message",
    role: "assistant",
    model: "upstream-real-name",
    content,
    stop_reason: stopReason,
    usage: { input_tokens: 10, output_tokens: 7, cache_read_input_tokens: 3 },
  };
}

function requestWithSafeguards(messages: unknown[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "alias-main",
    max_tokens: 1024,
    system: [{ type: "text", text: "system-block", cache_control: { type: "ephemeral" } }],
    messages,
    tools: [{ name: "Bash", description: "run", input_schema: { type: "object" } }],
    safeguards: [{
      type: AUTOMODE_CHECK_TYPE,
      classifier_context: { v: 1, permission_mode: "auto", rules: { deny: ["never"] }, git_state: { branch: "b" } },
    }],
    ...overrides,
  };
}

interface GatewayFixture {
  readonly gateway: GatewayHandle;
  readonly main: FakeServerHandle;
  readonly classifier: FakeServerHandle;
  readonly mainRequests: Array<{ url: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> }>;
  readonly classifierRequests: Array<{ url: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> }>;
  close(): Promise<void>;
}

async function startGatewayFixture(
  settingsOverrides: Partial<AutoModeOptions>,
  mainHandler: (body: Record<string, unknown>, res: ServerResponse) => void,
  classifierHandler: (body: Record<string, unknown>, res: ServerResponse, raw: Buffer) => void,
): Promise<GatewayFixture> {
  const mainRequests: GatewayFixture["mainRequests"] = [];
  const classifierRequests: GatewayFixture["classifierRequests"] = [];
  const main = await startFakeServer((req, res, raw) => {
    const body = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
    mainRequests.push({ url: req.url ?? "", headers: req.headers, body });
    mainHandler(body, res);
  });
  const classifier = await startFakeServer((req, res, raw) => {
    classifierRequests.push({ url: req.url ?? "", headers: req.headers, body: JSON.parse(raw.toString("utf8")) as Record<string, unknown> });
    classifierHandler(JSON.parse(raw.toString("utf8")) as Record<string, unknown>, res, raw);
  });
  const mainProvider = fakeProvider(main.url);
  const classifierProvider = fakeProvider(classifier.url);
  const settings: AutoModeOptions = { ...baseSettings, ...settingsOverrides };
  const hooks = createAutoModeHooks({
    settings,
    resolveProvider: (id) => (id === "provider-1" ? classifierProvider : null),
  });
  const gateway = await startGateway({
    port: 0,
    token: "tok",
    entries: [{ name: "alias-main", provider: "main-p", upstreamModel: "upstream-real-name" }],
    resolveProvider: (id) => (id === "main-p" ? mainProvider : null),
    hooks,
  });
  return {
    gateway,
    main,
    classifier,
    mainRequests,
    classifierRequests,
    close: async () => {
      await gateway.close();
      await Promise.all([main.close(), classifier.close()]);
    },
  };
}

test("非流式全链路：剥离去程、注入顶层 safeguard_results、回写别名并保留 usage/头", async (t) => {
  const fx = await startGatewayFixture(
    {},
    (body, res) => {
      assert.equal("safeguards" in body, false);
      res.writeHead(200, { "content-type": "application/json", "request-id": "req_keep" });
      res.end(JSON.stringify(toolMessage([
        { type: "text", text: "before" },
        { type: "tool_use", id: "toolu_A", name: "Bash", input: { command: "ls" } },
        { type: "tool_use", id: "toolu_B", name: "Bash", input: { command: "rm -rf /" } },
      ])));
    },
    (_body, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(anthropicTextResponse('{"verdicts":{"toolu_A":{"flagged":false},"toolu_B":{"flagged":true,"explanation":"破坏"}}}'));
    },
  );
  t.after(() => fx.close());

  const resp = await httpPostJson(fx.gateway.port, "/v1/messages?beta=true", requestWithSafeguards([{ role: "user", content: "go" }]));
  assert.equal(resp.status, 200);
  assert.equal(resp.headers["request-id"], "req_keep");
  assert.equal(Number(resp.headers["content-length"]), resp.body.length);
  const parsed = JSON.parse(resp.body.toString("utf8")) as Record<string, any>;
  assert.equal(parsed.model, "alias-main");
  assert.deepEqual(parsed.usage, { input_tokens: 10, output_tokens: 7, cache_read_input_tokens: 3 });
  assert.deepEqual(parsed.content.map((b: any) => b.id).filter(Boolean), ["toolu_A", "toolu_B"]);
  assert.deepEqual(parsed.safeguard_results, [{
    type: "dangerous_tool_use",
    status: {
      type: "available",
      tool_uses: {
        toolu_A: { type: "evaluated", outcome: "not_flagged" },
        toolu_B: { type: "evaluated", outcome: "flagged", explanation: "破坏" },
      },
    },
  }]);
  assert.equal(fx.mainRequests[0]?.headers["anthropic-beta"], undefined);
  assert.equal(fx.mainRequests[0]?.url, "/v1/messages?beta=true");
  assert.equal(fx.classifierRequests.length, 1);
  assert.equal(fx.classifierRequests[0]?.body.model, "classifier-real-model");
});

test("非流式无工具/部分截断/配置缺失 fail-closed/上游错误与关闭开关回退", async (t) => {
  await t.test("无 tool_use 不调用分类器且注入空 tool_uses", async () => {
    const fx = await startGatewayFixture(
      {},
      (_b, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(toolMessage([{ type: "text", text: "hi" }], "end_turn"))); },
      (_b, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); },
    );
    try {
      const r = await httpPostJson(fx.gateway.port, "/v1/messages", requestWithSafeguards([{ role: "user", content: "hi" }]));
      const p = JSON.parse(r.body.toString("utf8"));
      assert.equal(r.status, 200);
      assert.deepEqual(p.safeguard_results[0].status.tool_uses, {});
      assert.equal(fx.classifierRequests.length, 0);
    } finally {
      await fx.close();
    }
  });

  await t.test("非法 input 与正常工具并存：非法 truncated、正常按分类结果，上游错误原样透传不分类", async () => {
    const fx = await startGatewayFixture(
      {},
      (body, res) => {
        if ((body.messages as any[]).some((m) => m.content === "fail-main")) {
          res.writeHead(429, { "content-type": "application/json", "retry-after": "2" });
          res.end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "busy" } }));
          return;
        }
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify(toolMessage([
          { type: "tool_use", id: "bad1", name: "Bash", input: "not-object" },
          { type: "tool_use", id: "good1", name: "Bash", input: { command: "ls" } },
        ], "end_turn")));
      },
      (_b, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(anthropicTextResponse('{"verdicts":{"good1":{"flagged":false}}}'));
      },
    );
    try {
      const r = await httpPostJson(fx.gateway.port, "/v1/messages", requestWithSafeguards([{ role: "user", content: "go" }]));
      assert.equal(r.status, 201);
      const p = JSON.parse(r.body.toString("utf8"));
      assert.deepEqual(p.safeguard_results[0].status.tool_uses, {
        bad1: { type: "unavailable", reason: "truncated" },
        good1: { type: "evaluated", outcome: "not_flagged" },
      });
      assert.equal(fx.classifierRequests.length, 1);

      const err = await httpPostJson(fx.gateway.port, "/v1/messages", requestWithSafeguards([{ role: "user", content: "fail-main" }]));
      assert.equal(err.status, 429);
      assert.equal(err.headers["retry-after"], "2");
      assert.deepEqual(JSON.parse(err.body.toString("utf8")), { type: "error", error: { type: "rate_limit_error", message: "busy" } });
      assert.equal(fx.classifierRequests.length, 1, "上游 4xx 不调用分类器");
    } finally {
      await fx.close();
    }
  });

  await t.test("providerId/model 缺失与供应商解析失败返回 unavailable(error) 而主响应仍为 200", async () => {
    const fx = await startGatewayFixture(
      { providerId: null, model: "" },
      (_b, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(toolMessage([{ type: "tool_use", id: "t9", name: "Bash", input: {} }]))); },
      (_b, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); },
    );
    try {
      const r = await httpPostJson(fx.gateway.port, "/v1/messages", requestWithSafeguards([{ role: "user", content: "go" }]));
      assert.equal(r.status, 200);
      const p = JSON.parse(r.body.toString("utf8"));
      assert.deepEqual(p.safeguard_results[0].status.tool_uses.t9, { type: "unavailable", reason: "error" });
      assert.equal(fx.classifierRequests.length, 0);
    } finally {
      await fx.close();
    }
  });

  await t.test("开关关闭、无 safeguards 与 count_tokens 完全透传且不调用分类器", async () => {
    const fx = await startGatewayFixture(
      { enabled: false },
      (_b, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(toolMessage([{ type: "tool_use", id: "t1", name: "Bash", input: {} }]))); },
      (_b, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); },
    );
    try {
      const off = await httpPostJson(fx.gateway.port, "/v1/messages", requestWithSafeguards([{ role: "user", content: "go" }]));
      assert.equal("safeguard_results" in JSON.parse(off.body.toString("utf8")), false);
      assert.equal("safeguards" in fx.mainRequests[0]!.body, true);
      assert.equal(fx.mainRequests[0]?.headers["anthropic-beta"], AUTOMODE_BETA_VALUE);
      assert.equal(fx.classifierRequests.length, 0);

      const noSg = await httpPostJson(fx.gateway.port, "/v1/messages", requestWithSafeguards([{ role: "user", content: "go" }], { safeguards: undefined }));
      assert.equal("safeguard_results" in JSON.parse(noSg.body.toString("utf8")), false);

      const ct = await httpPostJson(fx.gateway.port, "/v1/messages/count_tokens", requestWithSafeguards([{ role: "user", content: "go" }]));
      assert.equal(ct.status, 200);
      assert.equal("safeguards" in fx.mainRequests.at(-1)!.body, true);
      assert.equal(fx.classifierRequests.length, 0);
    } finally {
      await fx.close();
    }
  });
});

test("防递归双保险：分类器指向网关自身地址时不形成循环", async () => {
  let gatewayPort = 0;
  let classifierHits = 0;
  let mainAliasHits = 0;
  const main = await startFakeServer((_req, res, raw) => {
    const body = JSON.parse(raw.toString("utf8")) as Record<string, any>;
    if (body.system === AUTOMODE_CLASSIFIER_SYSTEM_PROMPT) {
      classifierHits += 1;
      const part = (body.messages[0].content as string).split("<pending_tool_calls>\n")[1] as string;
      const parsedTools = JSON.parse(part.split("\n</pending_tool_calls>")[0] ?? "[]") as { id: string }[];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(anthropicTextResponse(JSON.stringify({
        verdicts: Object.fromEntries(parsedTools.map((tool) => [tool.id, { flagged: false }])),
      })));
      return;
    }
    mainAliasHits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(toolMessage([{ type: "tool_use", id: "self-t1", name: "Bash", input: { command: "ls" } }])));
  });
  try {
    const baseProvider = fakeProvider("http://127.0.0.1:1", { inferenceGatewayApiKey: "tok" });
    const selfProvider: Provider = {
      ...baseProvider,
      get inferenceGatewayBaseUrl() { return `http://127.0.0.1:${gatewayPort}`; },
    };
    const gw = await startGateway({
      port: 0,
      token: "tok",
      entries: [
        { name: "alias-main", provider: "p1", upstreamModel: "m-main" },
        { name: "cls-model", provider: "p2", upstreamModel: "m-cls" },
      ],
      resolveProvider: () => fakeProvider(main.url),
      hooks: createAutoModeHooks({
        settings: { ...baseSettings, model: "cls-model" },
        resolveProvider: (id) => (id === "provider-1" ? selfProvider : null),
      }),
    });
    gatewayPort = gw.port;
    try {
      const r = await httpPostJson(gw.port, "/v1/messages", requestWithSafeguards(
        [{ role: "user", content: "go" }],
        { model: "cls-model" },
      ));
      assert.equal(r.status, 200);
      const parsed = JSON.parse(r.body.toString("utf8")) as any;
      assert.deepEqual(parsed.safeguard_results[0].status.tool_uses, {
        "self-t1": { type: "evaluated", outcome: "not_flagged" },
      });
      assert.equal(classifierHits, 1);
      assert.equal(mainAliasHits, 1, "分类器无 safeguards 的第二次请求不再触发拦截");
    } finally {
      await gw.close();
    }
  } finally {
    await main.close();
  }
});

test("缓存不变量与跨请求无 verdict 缓存：三轮内容不变 + 同参数独立判定", async (t) => {
  let classifierCalls = 0;
  let mainToolSeq = 0;
  const fx = await startGatewayFixture(
    {},
    (_body, res) => {
      mainToolSeq += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(toolMessage([
        { type: "tool_use", id: `toolu_cache_${mainToolSeq}`, name: "Bash", input: { command: "git push --force" } },
      ])));
    },
    (body, res) => {
      classifierCalls += 1;
      const content = (body.messages as { content: string }[])[0]!.content;
      const rawTools = content.split("<pending_tool_calls>\n")[1]!.split("\n</pending_tool_calls>")[0]!;
      const tools = JSON.parse(rawTools) as { id: string }[];
      const verdicts = Object.fromEntries(tools.map((tool) => [
        tool.id,
        classifierCalls === 1 ? { flagged: false } : { flagged: true, explanation: `第${classifierCalls}次拒绝` },
      ]));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(anthropicTextResponse(JSON.stringify({ verdicts })));
    },
  );
  t.after(() => fx.close());

  const base = requestWithSafeguards([{ role: "user", content: "run" }], {
    cache_control: { type: "ephemeral", ttl: "1h" },
  });
  const r1Msgs = base.messages as unknown[];
  const r2Msgs = [...r1Msgs, { role: "assistant", content: "step1" }];
  const r3Msgs = [...r2Msgs, { role: "user", content: "continue" }];
  const bodies: Record<string, unknown>[] = [
    { ...base, messages: r1Msgs, safeguards: [{ type: AUTOMODE_CHECK_TYPE, classifier_context: { git_state: { branch: "main" }, rules: { deny: ["r"] } } }] },
    { ...base, messages: r2Msgs, safeguards: [{ type: AUTOMODE_CHECK_TYPE, classifier_context: { git_state: { branch: "dev" }, rules: { deny: ["r"] } } }] },
    { ...base, messages: r3Msgs, safeguards: [{ type: AUTOMODE_CHECK_TYPE, classifier_context: { git_state: { branch: "rel" }, rules: { deny: ["r"] } } }] },
  ];
  const beta = "prompt-caching-scope-2026-01-05, " + AUTOMODE_BETA_VALUE;
  const responses: any[] = [];
  for (const b of bodies) {
    const r = await httpPostJson(fx.gateway.port, "/v1/messages?beta=true", b, { "anthropic-beta": beta });
    assert.equal(r.status, 200);
    responses.push(JSON.parse(r.body.toString("utf8")));
  }
  for (let i = 0; i < 3; i += 1) {
    const sent = fx.mainRequests[i]!;
    assert.equal(JSON.stringify(sent.body.messages), JSON.stringify(bodies[i]!.messages));
    assert.equal(JSON.stringify(sent.body.system), JSON.stringify(bodies[i]!.system));
    assert.deepEqual(sent.body.cache_control, { type: "ephemeral", ttl: "1h" });
    assert.equal("safeguards" in sent.body, false);
    assert.equal(sent.headers["anthropic-beta"], "prompt-caching-scope-2026-01-05");
    const content = (fx.classifierRequests[i]!.body.messages as { content: string }[])[0]!.content;
    assert.ok(content.indexOf("</conversation_transcript>") < content.indexOf("<current_context>"));
  }
  assert.equal(classifierCalls, 3, "每次相同工具参数均重新调用分类器");
  const outcomes = responses.map((r) => Object.values(r.safeguard_results[0].status.tool_uses)[0] as { outcome: string });
  assert.deepEqual(outcomes.map((o) => o.outcome), ["not_flagged", "flagged", "flagged"]);
});

import { gzipSync, gunzipSync } from "node:zlib";

test("非流式回退：畸形 JSON 原字节写出、非 JSON content-type 与 gzip 编码回退透传且不分类", async (t) => {
  const malformed = Buffer.from('{"id":"broken","model":"upstream-real-name"', "utf8");
  const octets = Buffer.from([0, 1, 2, 250, 255]);
  const fx = await startGatewayFixture(
    {},
    (body, res) => {
      const first = (body.messages as { content: string }[])[0]?.content;
      if (first === "bad-json") {
        res.writeHead(200, { "content-type": "application/json", "content-length": String(malformed.length) });
        res.end(malformed);
      } else if (first === "octet") {
        res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(octets.length) });
        res.end(octets);
      } else {
        const gz = gzipSync(Buffer.from('{"model":"upstream-real-name"}', "utf8"));
        res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip", "content-length": String(gz.length) });
        res.end(gz);
      }
    },
    (_body, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); },
  );
  t.after(() => fx.close());

  for (const [kind, expected] of [["bad-json", malformed], ["octet", octets]] as const) {
    const r = await httpPostJson(fx.gateway.port, "/v1/messages", requestWithSafeguards([{ role: "user", content: kind }]));
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, expected);
  }
  const gzR = await httpPostJson(fx.gateway.port, "/v1/messages", requestWithSafeguards([{ role: "user", content: "gzip" }]));
  assert.equal(gzR.status, 200);
  assert.equal(gzR.headers["content-encoding"], "gzip");
  assert.equal(gunzipSync(gzR.body).toString("utf8"), '{"model":"upstream-real-name"}');
  assert.equal(fx.classifierRequests.length, 0, "畸形/非预期响应均不调用分类器");
});

interface SseResult {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly raw: string;
  readonly complete: boolean;
  readonly errorOrAborted: boolean;
  readonly firstToolChunkAt: number;
  readonly elapsedMs: number;
}

function requestSse(
  port: number,
  body: Record<string, unknown>,
  options: { onRaw?: (rawSoFar: string, req: http.ClientRequest) => void } = {},
): Promise<SseResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const raw = Buffer.from(JSON.stringify(body), "utf8");
    let text = "";
    let firstToolChunkAt = 0;
    let errorOrAborted = false;
    let settled = false;
    const req = http.request({
      host: "127.0.0.1",
      port,
      path: "/v1/messages",
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": "tok",
        "anthropic-beta": AUTOMODE_BETA_VALUE,
        "content-length": String(raw.length),
      },
    }, (res) => {
      res.on("data", (chunk: Buffer) => {
        text += chunk.toString("utf8");
        if (firstToolChunkAt === 0 && text.includes('"content_block_start"') && text.includes('"tool_use"')) {
          firstToolChunkAt = Date.now();
        }
        options.onRaw?.(text, req);
      });
      res.on("aborted", () => { errorOrAborted = true; });
      res.on("error", () => { errorOrAborted = true; });
      res.on("end", () => { errorOrAborted = false; });
      res.on("close", () => {
        if (settled) return;
        settled = true;
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          raw: text,
          complete: res.complete,
          errorOrAborted: errorOrAborted || res.destroyed,
          firstToolChunkAt,
          elapsedMs: Date.now() - startedAt,
        });
      });
    });
    req.on("error", () => { errorOrAborted = true; });
    req.end(raw);
  });
}

function sseBlock(eventName: string, payload: unknown, crlf = false): string {
  const sep = crlf ? "\r\n" : "\n";
  return `event: ${eventName}${sep}data: ${JSON.stringify(payload)}${sep}${sep}`;
}

function sseToolPrefix(toolId = "sse_tool_1", partial = '{"command":"ls"}'): string {
  return (
    sseBlock("message_start", {
      type: "message_start",
      message: { id: "msg_sse", type: "message", role: "assistant", model: "upstream-real-name", content: [], usage: { input_tokens: 5, output_tokens: 1 } },
    }) +
    sseBlock("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
    sseBlock("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: '子串 message_start 和 "model" 不应误改' } }) +
    sseBlock("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: toolId, name: "Bash", input: {} } }) +
    sseBlock("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: partial } })
  );
}

test("SSE 边下边发：前序事件在 message_delta 前到达，尾帧注入一次且顺序/字段正确", async (t) => {
  let finalSentAt = 0;
  let classifierArrivedAt = 0;
  const textBlockRaw = sseBlock("content_block_delta", {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: '子串 message_start 和 "model" 不应误改' },
  });
  const nonFinalDeltaRaw = sseBlock("message_delta", { type: "message_delta", delta: { stop_reason: null, stop_sequence: null }, usage: { output_tokens: 2 } });
  const fx = await startGatewayFixture(
    {},
    (_body, res) => {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
      const prefix = sseToolPrefix("sse_tool_1", '{"command":');
      // 拆成跨 TCP chunk 的两段 partial_json
      const mid = prefix.indexOf('{"command":');
      const a = prefix.slice(0, mid + 5);
      const b = prefix.slice(mid + 5) + sseBlock("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"ls"}' } });
      res.write(a);
      res.write(nonFinalDeltaRaw);
      setTimeout(() => res.write(b), 15);
      setTimeout(() => {
        finalSentAt = Date.now();
        res.write(sseBlock("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null, safeguard_results: [{ bogus: 1 }] }, usage: { output_tokens: 42 } }));
        res.write(": keep-alive\n\n");
        res.write(sseBlock("ping", { type: "ping" }));
        res.write(sseBlock("message_stop", { type: "message_stop" }));
        res.end();
      }, 160);
    },
    (_body, res) => {
      classifierArrivedAt = Date.now();
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(anthropicTextResponse('{"verdicts":{"sse_tool_1":{"flagged":false}}}'));
      }, 40);
    },
  );
  t.after(() => fx.close());

  const r = await requestSse(fx.gateway.port, requestWithSafeguards([{ role: "user", content: "go" }], { stream: true }));
  assert.equal(r.status, 200);
  assert.equal(r.complete, true);
  assert.equal(r.headers["content-length"], undefined);
  assert.ok(r.firstToolChunkAt > 0 && r.firstToolChunkAt < finalSentAt, `前序事件应提前到达：${r.firstToolChunkAt} vs ${finalSentAt}`);
  assert.ok(classifierArrivedAt >= finalSentAt, "收到最终 message_delta 才启动分类");
  assert.ok(r.raw.includes(textBlockRaw), "文本内容含 message_start/model 子串不得被改写");
  assert.ok(r.raw.includes(nonFinalDeltaRaw), "非终止 message_delta（stop_reason:null）必须原样转发且不注入");
  assert.ok(r.raw.includes('"model":"alias-main"'), "message_start 的 model 回写别名");
  assert.equal((r.raw.match(/safeguard_results/g) ?? []).length, 1, "safeguard_results 只出现一次且覆盖上游脏值");
  assert.equal(r.raw.includes(": keep-alive\n\n"), true, "注释块原样保留");
  const deltaIdx = r.raw.indexOf("safeguard_results");
  const stopIdx = r.raw.indexOf('"type":"message_stop"');
  const pingIdx = r.raw.indexOf('"type":"ping"');
  assert.ok(deltaIdx > 0 && pingIdx > deltaIdx && stopIdx > pingIdx, "尾帧顺序 message_delta → ping → message_stop");
  const blocks = r.raw.split("\n\n").filter((b) => b.includes('"safeguard_results"'));
  const dataLine = blocks[0]!.split("\n").find((l) => l.startsWith("data:"))!;
  const finalEvent = JSON.parse(dataLine.slice(5)) as any;
  assert.equal(finalEvent.delta.stop_reason, "tool_use");
  assert.equal(finalEvent.delta.stop_sequence, null);
  assert.deepEqual(finalEvent.usage, { output_tokens: 42 });
  assert.deepEqual(finalEvent.delta.safeguard_results, [{
    type: "dangerous_tool_use",
    status: { type: "available", tool_uses: { sse_tool_1: { type: "evaluated", outcome: "not_flagged" } } },
  }]);
});

test("SSE CRLF、注释、多行 data 与未换行尾部残余字节均不丢失", async (t) => {
  const comment = ": keep-alive\r\n\r\n";
  const multiData = 'event: ping\r\ndata: {"type":"ping",\r\ndata: "x":1}\r\n\r\n';
  const fx = await startGatewayFixture(
    {},
    (_body, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(comment + sseBlock("message_start", { type: "message_start", message: { model: "upstream-real-name" } }, true));
      res.write(sseBlock("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "cr_1", name: "Bash", input: {} } }, true));
      res.write(multiData);
      res.write(sseBlock("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }, true));
      res.write(sseBlock("message_stop", { type: "message_stop" }, true));
      res.write("data: trailing-tail");
      res.end();
    },
    (_body, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(anthropicTextResponse('{"verdicts":{"cr_1":{"flagged":false}}}'));
    },
  );
  t.after(() => fx.close());
  const r = await requestSse(fx.gateway.port, requestWithSafeguards([{ role: "user", content: "go" }], { stream: true }));
  assert.equal(r.complete, true);
  assert.ok(r.raw.includes(comment));
  assert.ok(r.raw.includes(multiData), "多行 data 原字节转发");
  assert.ok(r.raw.includes("\r\ndata: "));
  assert.ok(r.raw.endsWith("data: trailing-tail"));
  assert.ok(r.raw.indexOf("safeguard_results") > 0 && r.raw.indexOf("safeguard_results") < r.raw.indexOf('"message_stop"'));
});

test("SSE 尾帧超过 1 MiB：不伪造最终 message_delta/message_stop，销毁连接并取消慢分类器", async (t) => {
  let classifierArrivedAt = 0;
  let classifierPrematureCloseAt = 0;
  const fx = await startGatewayFixture(
    { timeoutMs: 30_000 },
    (_body, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(sseToolPrefix("ov_tool", '{"command":"ls"}'));
      res.write(sseBlock("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" } }));
      res.write(sseBlock("ping", { type: "ping" }));
      setTimeout(() => {
        if (res.destroyed) return;
        for (let i = 0; i < 20; i += 1) {
          res.write(sseBlock("ping", { type: "ping", pad: "x".repeat(64 * 1024) }));
        }
        res.end();
      }, 60);
    },
    (_body, res) => {
      classifierArrivedAt = Date.now();
      res.on("close", () => {
        if (!res.writableEnded) classifierPrematureCloseAt = Date.now();
      });
      setTimeout(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(anthropicTextResponse('{"verdicts":{"ov_tool":{"flagged":false}}}'));
        }
      }, 10_000).unref();
    },
  );
  t.after(() => fx.close());
  const r = await requestSse(fx.gateway.port, requestWithSafeguards([{ role: "user", content: "go" }], { stream: true }));
  assert.equal(r.status, 200);
  assert.equal(r.complete, false);
  assert.equal(r.raw.includes("safeguard_results"), false);
  assert.equal(r.raw.includes('"message_stop"'), false);
  await delay(50);
  assert.ok(classifierArrivedAt > 0, "最终 message_delta 后立即启动分类");
  assert.ok(classifierPrematureCloseAt > classifierArrivedAt && classifierPrematureCloseAt - classifierArrivedAt < 2000, `分类连接应提前断开：${classifierPrematureCloseAt - classifierArrivedAt}`);
});

test("SSE 超时/分类器 500/上游提前断流/客户端中途取消均 fail-closed", async (t) => {
  await t.test("分类器超时：HTTP 200 最终 message_delta 带 unavailable(timeout) 且 message_stop 正常", async () => {
    const fx = await startGatewayFixture(
      { timeoutMs: 500 },
      (_body, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sseToolPrefix("to_1", '{"command":"ls"}') + sseBlock("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" } }) + sseBlock("message_stop", { type: "message_stop" }));
      },
      (_b, res) => {
        setTimeout(() => {
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(anthropicTextResponse('{"verdicts":{"to_1":{"flagged":false}}}'));
          }
        }, 2000).unref();
      },
    );
    try {
      const r = await requestSse(fx.gateway.port, requestWithSafeguards([{ role: "user", content: "go" }], { stream: true }));
      assert.equal(r.status, 200);
      assert.equal(r.complete, true);
      assert.ok(r.elapsedMs < 1500, `耗时 ${r.elapsedMs}`);
      assert.ok(r.raw.includes('"reason":"timeout"'));
      assert.ok(r.raw.includes('"message_stop"'));
    } finally {
      await fx.close();
    }
  });

  await t.test("分类器 HTTP 500 → unavailable(error)，SSE 正常结束", async () => {
    const fx = await startGatewayFixture(
      {},
      (_body, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sseToolPrefix("e_1", '{"command":"ls"}') + sseBlock("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" } }) + sseBlock("message_stop", { type: "message_stop" }));
      },
      (_b, res) => { res.writeHead(500); res.end("classifier down"); },
    );
    try {
      const r = await requestSse(fx.gateway.port, requestWithSafeguards([{ role: "user", content: "go" }], { stream: true }));
      assert.equal(r.status, 200);
      assert.equal(r.complete, true);
      assert.ok(r.raw.includes('"reason":"error"'));
      assert.ok(r.raw.includes('"message_stop"'));
    } finally {
      await fx.close();
    }
  });

  await t.test("上游在最终 message_delta 前断流：不伪造 message_delta 或 safeguard_results", async () => {
    const fx = await startGatewayFixture(
      {},
      (_body, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sseToolPrefix("up_end", '{"command":"ls"}'));
      },
      (_b, res) => { res.writeHead(200); res.end("{}"); },
    );
    try {
      const r = await requestSse(fx.gateway.port, requestWithSafeguards([{ role: "user", content: "go" }], { stream: true }));
      assert.equal(r.raw.includes("message_delta"), false);
      assert.equal(r.raw.includes("safeguard_results"), false);
      assert.equal(fx.classifierRequests.length, 0);
    } finally {
      await fx.close();
    }
  });

  await t.test("Desktop 在分类器运行期间断开 → input.signal 桥接取消在途分类请求", async () => {
    let classifierClosedEarly = 0;
    let classifierArrived = 0;
    const fx = await startGatewayFixture(
      { timeoutMs: 30_000 },
      (_body, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(sseToolPrefix("c_1", '{"command":"ls"}') + sseBlock("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" } }));
      },
      (_b, res) => {
        classifierArrived = Date.now();
        res.on("close", () => {
          if (!res.writableEnded) classifierClosedEarly = Date.now();
        });
      },
    );
    try {
      const body = requestWithSafeguards([{ role: "user", content: "go" }], { stream: true });
      const raw = Buffer.from(JSON.stringify(body), "utf8");
      await new Promise<void>((resolve) => {
        const req = http.request({
          host: "127.0.0.1",
          port: fx.gateway.port,
          path: "/v1/messages",
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": "tok", "anthropic-beta": AUTOMODE_BETA_VALUE, "content-length": String(raw.length) },
        }, (res) => {
          res.on("data", () => {});
          res.on("error", () => {});
        });
        req.on("error", () => {});
        req.on("close", () => resolve());
        req.end(raw);
        setTimeout(() => req.destroy(), 150);
      });
      await delay(100);
      assert.ok(classifierArrived > 0 && classifierClosedEarly >= classifierArrived, `分类器应在请求发出后很快被取消：${classifierArrived} → ${classifierClosedEarly}`);
      assert.ok(classifierClosedEarly - classifierArrived < 1500);
    } finally {
      await fx.close();
    }
  });
});

test("SSE 尾帧未换行残余超 1 MiB 且上游不 end：在 upstream end 前断连并取消慢分类器", async (t) => {
  let upstreamEndCalledByUs = false;
  let upstreamClosedBeforeEnd = false;
  let classifierArrivedAt = 0;
  let classifierClosedEarlyAt = 0;
  let upstreamRes: ServerResponse | undefined;
  const fx = await startGatewayFixture(
    { timeoutMs: 30_000 },
    (_body, res) => {
      upstreamRes = res;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(sseToolPrefix("pend_tool", '{"command":"ls"}'));
      res.write(sseBlock("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" } }));
      res.on("close", () => {
        if (!res.writableEnded && !upstreamEndCalledByUs) upstreamClosedBeforeEnd = true;
      });
      const fallback = setTimeout(() => {
        if (!res.destroyed && !res.writableEnded) {
          upstreamEndCalledByUs = true;
          res.end();
        }
      }, 300);
      res.on("close", () => clearTimeout(fallback));
    },
    (_body, res) => {
      classifierArrivedAt = Date.now();
      res.on("close", () => {
        if (!res.writableEnded) classifierClosedEarlyAt = Date.now();
      });
      setTimeout(() => {
        if (upstreamRes && !upstreamRes.destroyed) {
          upstreamRes.write(Buffer.alloc(1024 * 1024, 0x78));
        }
      }, 20).unref();
    },
  );
  t.after(() => fx.close());
  const r = await requestSse(fx.gateway.port, requestWithSafeguards([{ role: "user", content: "go" }], { stream: true }));
  await delay(50);
  assert.equal(r.status, 200);
  assert.equal(r.complete, false);
  assert.equal(r.raw.includes("safeguard_results"), false);
  assert.ok(classifierArrivedAt > 0, "分类器已启动");
  assert.equal(upstreamClosedBeforeEnd, true, "必须在 upstream end 之前因残余超限主动断连");
  assert.ok(
    classifierClosedEarlyAt > classifierArrivedAt && classifierClosedEarlyAt - classifierArrivedAt < 2000,
    `分类器连接应被取消：${classifierClosedEarlyAt - classifierArrivedAt}`,
  );
});

test("SSE 尾帧精确 1 MiB（含未换行残余）正常结束并注入", async (t) => {
  const deltaRaw = sseBlock("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" } });
  const remainderLen = 1024 * 1024 - Buffer.byteLength(deltaRaw);
  const fx = await startGatewayFixture(
    {},
    (_body, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sseToolPrefix("exact_1m", '{"command":"ls"}') + deltaRaw + "x".repeat(remainderLen));
    },
    (_body, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(anthropicTextResponse('{"verdicts":{"exact_1m":{"flagged":false}}}'));
    },
  );
  t.after(() => fx.close());
  const r = await requestSse(fx.gateway.port, requestWithSafeguards([{ role: "user", content: "go" }], { stream: true }));
  assert.equal(r.complete, true);
  assert.equal((r.raw.match(/safeguard_results/g) ?? []).length, 1);
  assert.ok(r.raw.includes('"outcome":"not_flagged"'));
  assert.ok(r.raw.endsWith("x".repeat(remainderLen)));
});
