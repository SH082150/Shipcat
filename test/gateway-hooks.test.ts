import assert from "node:assert/strict";
import http from "node:http";
import type { Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

import { startGateway } from "../core/gateway/0-server/index.ts";
import type { GatewayHooks } from "../core/gateway/hooks.ts";
import {
  MAX_REWRITE_BYTES,
  eventBoundary,
  writeBackpressured,
} from "../core/gateway/7-reply/index.ts";
import type { Provider } from "../core/types.ts";

const provider: Provider = {
  version: 1,
  inferenceGatewayBaseUrl: "",
  inferenceGatewayApiKey: "sk-main",
  inferenceGatewayAuthScheme: "bearer",
};

function listen(server: Server): Promise<void> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
}

test("core GatewayHooks 通用拦截、回程接管与未命中/异常回退", async (t) => {
  let upstreamBody: Record<string, unknown> = {};
  let upstreamHeader = "";
  const upstream: Server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      upstreamBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      upstreamHeader = String(req.headers["anthropic-x-test"] ?? "");
      res.writeHead(200, { "content-type": "application/json", "request-id": "req_123" });
      res.end(JSON.stringify({ type: "message", model: "up-real", content: [{ type: "text", text: "ok" }] }));
    });
  });
  await listen(upstream);
  const upPort = (upstream.address() as AddressInfo).port;
  const upProvider = { ...provider, inferenceGatewayBaseUrl: `http://127.0.0.1:${upPort}` };

  let seenModel = "";
  const hooks: GatewayHooks = {
    interceptRequest(input) {
      const text = input.rawBody.toString("utf8");
      if (!text.includes('"intercept":true')) {
        if (text.includes('"throwHook":true')) throw new Error("hook boom");
        return null;
      }
      const parsed = JSON.parse(text) as Record<string, unknown>;
      delete parsed.intercept;
      return {
        body: Buffer.from(JSON.stringify(parsed), "utf8"),
        headers: { ...input.headers, "anthropic-x-test": "yes" },
        handleUpstream(response, clientRes, requestModel) {
          seenModel = requestModel;
          response.upstreamStream.resume();
          clientRes.writeHead(202, { "content-type": "application/json" });
          clientRes.end(JSON.stringify({ handled: true, statusSeen: response.status }));
        },
      };
    },
  };

  const gateway = await startGateway({
    port: 0,
    token: "tok",
    entries: [{ name: "alias-a", provider: "p", upstreamModel: "up-real" }],
    resolveProvider: () => upProvider,
    hooks,
  });
  t.after(async () => {
    await gateway.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  const send = (payload: Record<string, unknown>) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const raw = Buffer.from(JSON.stringify({ model: "alias-a", ...payload }), "utf8");
    const req = http.request({
      host: "127.0.0.1",
      port: gateway.port,
      path: "/v1/messages?beta=true",
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "tok", "content-length": String(raw.length) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(raw);
  });

  assert.deepEqual(await send({ intercept: true, extra: "keep" }), {
    status: 202,
    body: '{"handled":true,"statusSeen":200}',
  });
  assert.deepEqual(upstreamBody, { model: "up-real", extra: "keep" });
  assert.equal(upstreamHeader, "yes");
  assert.equal(seenModel, "alias-a");

  const passthrough = await send({ other: 1 });
  assert.equal(passthrough.status, 200);
  assert.equal(JSON.parse(passthrough.body).model, "alias-a");

  const thrown = await send({ throwHook: true });
  assert.equal(thrown.status, 200);
  assert.equal(JSON.parse(thrown.body).model, "alias-a");
});

test("7-reply 通用流工具导出保持既有行为", () => {
  assert.equal(MAX_REWRITE_BYTES, 32 * 1024 * 1024);
  assert.deepEqual(eventBoundary(Buffer.from("a\n\nrest")), { end: 3 });
  assert.deepEqual(eventBoundary(Buffer.from("a\r\n\r\nrest")), { end: 5 });
  assert.equal(eventBoundary(Buffer.from("a\n")), null);
  assert.equal(typeof writeBackpressured, "function");
});
