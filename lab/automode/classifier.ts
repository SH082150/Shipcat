import http from "node:http";
import https from "node:https";
import type { ClientRequest, IncomingMessage } from "node:http";

import type { Provider } from "../../core/types.ts";
import { buildClassifierRequestBody, parseClassifierVerdicts } from "./prompt.ts";
import { isPlainObject } from "./tool-uses.ts";
import type {
  AutoModeOptions,
  PendingToolUse,
  SafeguardVerdict,
  ToolUseScanResult,
  UnavailableReason,
} from "./types.ts";

const MAX_CLASSIFIER_BODY_BYTES = 4 * 1024 * 1024;
const HTTP_REASON_PREFIX_BYTES = 4 * 1024;

const MANAGED_HEADERS = new Set([
  "host",
  "authorization",
  "x-api-key",
  "content-length",
  "content-type",
  "accept",
  "accept-encoding",
  "anthropic-version",
  "anthropic-beta",
]);

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "trailers",
  "transfer-encoding",
  "upgrade",
]);

const httpAgent = new http.Agent({ keepAlive: true });
const httpsAgent = new https.Agent({ keepAlive: true });

export interface ClassifyHttpOptions {
  readonly provider: Provider;
  readonly model: string;
  readonly timeoutMs: number;
}

export interface ClassifyInput {
  readonly requestContext: Record<string, unknown>;
  readonly messages: readonly unknown[];
  readonly tools: readonly PendingToolUse[];
}

export interface ResolveVerdictsDeps {
  readonly settings: AutoModeOptions;
  readonly resolveProvider: (providerId: string) => Provider | null;
}

function setVerdict(
  target: Record<string, SafeguardVerdict>,
  id: string,
  verdict: SafeguardVerdict,
): void {
  Object.defineProperty(target, id, {
    value: verdict,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function unavailableMap(ids: readonly string[], reason: UnavailableReason): Record<string, SafeguardVerdict> {
  const out: Record<string, SafeguardVerdict> = {};
  for (const id of ids) setVerdict(out, id, { type: "unavailable", reason });
  return out;
}

function fillMissing(
  target: Record<string, SafeguardVerdict>,
  ids: readonly string[],
  reason: UnavailableReason,
): Record<string, SafeguardVerdict> {
  for (const id of ids) {
    if (!Object.hasOwn(target, id)) setVerdict(target, id, { type: "unavailable", reason });
  }
  return target;
}

function mapHttpReason(status: number, prefix: string): UnavailableReason {
  if (status === 413) return "input_too_long";
  const lower = prefix.toLowerCase();
  if (
    status === 400 &&
    ["context length", "context_length", "too long", "max context", "input_too_long"].some((needle) =>
      lower.includes(needle),
    )
  ) {
    return "input_too_long";
  }
  if (
    (status === 400 || status === 422) &&
    ["content policy", "content_policy", "safety refusal"].some((needle) => lower.includes(needle))
  ) {
    return "refused";
  }
  return "error";
}

function buildClassifierHeaders(provider: Provider, bodyLength: number): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "accept": "application/json",
    "accept-encoding": "identity",
    "content-length": String(bodyLength),
    "anthropic-version": "2023-06-01",
  };
  if (provider.inferenceGatewayAuthScheme === "bearer") {
    headers["authorization"] = `Bearer ${provider.inferenceGatewayApiKey}`;
  } else {
    headers["x-api-key"] = provider.inferenceGatewayApiKey;
  }
  for (const [rawName, value] of Object.entries(provider.inferenceGatewayHeaders ?? {})) {
    const name = rawName.toLowerCase();
    if (MANAGED_HEADERS.has(name) || HOP_BY_HOP_HEADERS.has(name)) continue;
    if (value.includes("{{sessionId}}")) continue;
    headers[name] = value;
  }
  return headers;
}

export async function classifyToolUses(
  options: ClassifyHttpOptions,
  input: ClassifyInput,
  signal?: AbortSignal,
): Promise<Record<string, SafeguardVerdict>> {
  const expectedIds = input.tools.map((tool) => tool.id);
  if (expectedIds.length === 0 || signal?.aborted === true) return {};

  let url: URL;
  try {
    url = new URL(options.provider.inferenceGatewayBaseUrl.replace(/\/+$/, "") + "/v1/messages");
  } catch {
    return unavailableMap(expectedIds, "error");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return unavailableMap(expectedIds, "error");

  const bodyBuffer = Buffer.from(
    JSON.stringify(
      buildClassifierRequestBody(options.model, input.requestContext, input.messages, input.tools),
    ),
    "utf8",
  );
  const headers = buildClassifierHeaders(options.provider, bodyBuffer.length);
  const transport = url.protocol === "https:" ? https : http;

  return new Promise<Record<string, SafeguardVerdict>>((resolve) => {
    let req: ClientRequest | undefined;
    let resRef: IncomingMessage | undefined;
    let timer: NodeJS.Timeout | undefined;
    let settled = false;
    let timedOut = false;
    let externalAborted = false;

    function cleanup(): void {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }

    function settle(value: Record<string, SafeguardVerdict>): void {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    }

    function failAll(reason: UnavailableReason): void {
      settle(unavailableMap(expectedIds, reason));
    }

    function onAbort(): void {
      if (settled) return;
      externalAborted = true;
      settle({});
      resRef?.destroy();
      req?.destroy();
    }

    function onTimeout(): void {
      if (settled) return;
      timedOut = true;
      failAll("timeout");
      resRef?.destroy();
      req?.destroy();
    }

    timer = setTimeout(onTimeout, options.timeoutMs);
    try {
      req = transport.request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port === "" ? undefined : url.port,
          path: `${url.pathname}${url.search}`,
          method: "POST",
          headers,
          agent: url.protocol === "https:" ? httpsAgent : httpAgent,
        },
        (res) => {
          resRef = res;
          const status = res.statusCode ?? 0;
          if (status === 413) {
            failAll("input_too_long");
            res.destroy();
            req?.destroy();
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          const isErrorStatus = status < 200 || status >= 300;

          res.on("data", (chunk: Buffer) => {
            if (settled) return;
            chunks.push(chunk);
            size += chunk.length;
            if (size > MAX_CLASSIFIER_BODY_BYTES) {
              failAll("error");
              res.destroy();
              req?.destroy();
              return;
            }
            if (isErrorStatus && size >= HTTP_REASON_PREFIX_BYTES) {
              const prefix = Buffer.concat(chunks).subarray(0, HTTP_REASON_PREFIX_BYTES).toString("utf8");
              const reason = mapHttpReason(status, prefix);
              settle(unavailableMap(expectedIds, reason));
              res.destroy();
              req?.destroy();
            }
          });
          res.on("end", () => {
            if (settled) return;
            if (!res.complete) {
              failAll("error");
              return;
            }
            const text = Buffer.concat(chunks).toString("utf8");
            if (isErrorStatus) {
              failAll(mapHttpReason(status, text.slice(0, HTTP_REASON_PREFIX_BYTES)));
              return;
            }
            let parsed: unknown;
            try {
              parsed = JSON.parse(text) as unknown;
            } catch {
              failAll("error");
              return;
            }
            if (!isPlainObject(parsed)) {
              failAll("error");
              return;
            }
            if (parsed.stop_reason === "refusal") {
              failAll("refused");
              return;
            }
            if (parsed.stop_reason === "max_tokens") {
              failAll("error");
              return;
            }
            const content = Array.isArray(parsed.content) ? parsed.content : [];
            let outputText = "";
            for (const block of content) {
              if (isPlainObject(block) && block.type === "text" && typeof block.text === "string") {
                outputText += block.text;
              }
            }
            const verdicts = parseClassifierVerdicts(outputText, expectedIds);
            if (verdicts === null) failAll("error");
            else settle(verdicts);
          });
          res.on("error", () => {
            if (timedOut) failAll("timeout");
            else if (!externalAborted) failAll("error");
          });
          res.on("close", () => {
            if (!settled && !res.complete) {
              if (timedOut) failAll("timeout");
              else if (!externalAborted) failAll("error");
            }
          });
        },
      );
      req.on("error", () => {
        if (timedOut) failAll("timeout");
        else if (!externalAborted) failAll("error");
      });
      req.setTimeout(Math.max(500, options.timeoutMs), onTimeout);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted === true) {
        onAbort();
        return;
      }
      req.write(bodyBuffer);
      req.end();
    } catch {
      failAll("error");
    }
  });
}

export async function resolveVerdicts(
  deps: ResolveVerdictsDeps,
  scan: ToolUseScanResult,
  messages: readonly unknown[],
  requestContext: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, SafeguardVerdict>> {
  const toolUses: Record<string, SafeguardVerdict> = { ...scan.preVerdicts };
  if (signal?.aborted === true) {
    return fillMissing(toolUses, scan.ids, "error");
  }
  if (scan.ids.length === 0 && !scan.idInvalid) return toolUses;
  if (scan.idInvalid) {
    for (const id of new Set(scan.ids)) setVerdict(toolUses, id, { type: "unavailable", reason: "error" });
    return toolUses;
  }

  const providerId = deps.settings.providerId;
  const model = deps.settings.model.trim();
  if (providerId === null || providerId.trim() === "" || model === "") {
    return fillMissing(toolUses, scan.ids, "error");
  }
  let provider: Provider | null = null;
  try {
    provider = deps.resolveProvider(providerId);
  } catch {
    provider = null;
  }
  if (
    provider === null ||
    provider.inferenceGatewayApiKey.trim() === "" ||
    provider.inferenceGatewayBaseUrl.trim() === ""
  ) {
    return fillMissing(toolUses, scan.ids, "error");
  }

  if (scan.evaluable.length > 0) {
    try {
      const classified = await classifyToolUses(
        { provider, model: deps.settings.model, timeoutMs: deps.settings.timeoutMs },
        { requestContext, messages, tools: scan.evaluable },
        signal,
      );
      for (const id of scan.ids) {
        if (!Object.hasOwn(classified, id)) continue;
        const verdict = classified[id];
        if (verdict !== undefined) setVerdict(toolUses, id, verdict);
      }
    } catch {
      fillMissing(toolUses, scan.ids, "error");
    }
  }
  return fillMissing(toolUses, scan.ids, "error");
}
