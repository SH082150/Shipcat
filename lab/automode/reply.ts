import type { ServerResponse } from "node:http";

import type { FilteredResponse } from "../../core/gateway/6-route-back/index.ts";
import { MAX_REWRITE_BYTES, replyToDesktop } from "../../core/gateway/7-reply/index.ts";
import { resolveVerdicts } from "./classifier.ts";
import type { ResolveVerdictsDeps } from "./classifier.ts";
import { collectNonStreamToolUses, isPlainObject } from "./tool-uses.ts";
import type { SafeguardResultEntry, SafeguardVerdict } from "./types.ts";

export interface AutoModeReplyContext {
  readonly deps: ResolveVerdictsDeps;
  readonly requestContext: Record<string, unknown>;
  readonly messages: readonly unknown[];
  readonly internalAbort: AbortController;
}

export function createAutoModeReplyHandler(
  deps: ResolveVerdictsDeps,
  requestContext: Record<string, unknown>,
  messages: readonly unknown[],
  internalAbort: AbortController,
): (response: FilteredResponse, clientRes: ServerResponse, requestModel: string) => void {
  return (response, clientRes, requestModel) => {
    const encodingRaw = response.filteredHeaders["content-encoding"];
    const encoding = Array.isArray(encodingRaw) ? encodingRaw.join(", ") : encodingRaw;
    const contentTypeRaw = response.filteredHeaders["content-type"];
    const contentType = (Array.isArray(contentTypeRaw) ? contentTypeRaw.join(", ") : contentTypeRaw ?? "").toLowerCase();
    const canProcess =
      response.status >= 200 &&
      response.status < 300 &&
      (encoding === undefined || encoding.toLowerCase() === "identity") &&
      contentType.includes("application/json") &&
      !contentType.includes("text/event-stream");
    if (!canProcess) {
      replyToDesktop(response, clientRes, { requestModel });
      return;
    }
    replyAutomodeJson(response, clientRes, requestModel, {
      deps,
      requestContext,
      messages,
      internalAbort,
    });
  };
}

export function replyAutomodeJson(
  response: FilteredResponse,
  clientRes: ServerResponse,
  requestModel: string,
  context: AutoModeReplyContext,
): void {
  const stream = response.upstreamStream;
  let chunks: Buffer[] = [];
  let size = 0;
  let overflow = false;
  let aborted = false;

  const abortProtocol = (): void => {
    if (aborted) return;
    aborted = true;
    context.internalAbort.abort();
    stream.destroy();
    if (!clientRes.destroyed) clientRes.destroy();
  };

  clientRes.on("close", () => {
    if (!clientRes.writableEnded && !aborted) {
      aborted = true;
      context.internalAbort.abort();
      stream.destroy();
    }
  });

  stream.on("data", (chunk: Buffer) => {
    if (overflow || aborted) return;
    chunks.push(chunk);
    size += chunk.length;
    if (size > MAX_REWRITE_BYTES) {
      overflow = true;
      const headers = { ...response.filteredHeaders };
      delete headers["content-length"];
      clientRes.writeHead(response.status, headers);
      for (const part of chunks) clientRes.write(part);
      chunks = [];
      stream.pipe(clientRes);
    }
  });

  stream.on("end", () => {
    if (overflow || aborted) return;
    void (async () => {
      const original = Buffer.concat(chunks);
      chunks = [];
      const writeOriginal = (): void => {
        if (clientRes.writableEnded || clientRes.destroyed) return;
        clientRes.writeHead(response.status, response.filteredHeaders);
        clientRes.end(original);
      };
      let parsed: unknown;
      try {
        parsed = JSON.parse(original.toString("utf8")) as unknown;
      } catch {
        writeOriginal();
        return;
      }
      if (!isPlainObject(parsed)) {
        writeOriginal();
        return;
      }
      const record: Record<string, unknown> = parsed;
      const scan = collectNonStreamToolUses(record);
      let toolUses: Record<string, SafeguardVerdict>;
      try {
        toolUses = await resolveVerdicts(
          context.deps,
          scan,
          context.messages,
          context.requestContext,
          context.internalAbort.signal,
        );
      } catch {
        abortProtocol();
        return;
      }
      if (aborted || context.internalAbort.signal.aborted || clientRes.writableEnded || clientRes.destroyed) return;
      const safeguardResults: SafeguardResultEntry[] = [
        { type: "dangerous_tool_use", status: { type: "available", tool_uses: toolUses } },
      ];
      record.safeguard_results = safeguardResults;
      if (requestModel !== "" && record.model !== requestModel) record.model = requestModel;
      const body = Buffer.from(JSON.stringify(record), "utf8");
      clientRes.writeHead(response.status, {
        ...response.filteredHeaders,
        "content-length": String(body.length),
      });
      clientRes.end(body);
    })();
  });

  stream.on("error", () => {
    aborted = true;
    context.internalAbort.abort();
    if (!clientRes.destroyed) clientRes.destroy();
  });
}
