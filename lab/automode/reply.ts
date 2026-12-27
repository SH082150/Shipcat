import type { ServerResponse } from "node:http";

import type { FilteredResponse } from "../../core/gateway/6-route-back/index.ts";
import {
  MAX_REWRITE_BYTES,
  eventBoundary,
  replyToDesktop,
  writeBackpressured,
} from "../../core/gateway/7-reply/index.ts";
import { resolveVerdicts } from "./classifier.ts";
import type { ResolveVerdictsDeps } from "./classifier.ts";
import { ToolUseStreamTracker, collectNonStreamToolUses, isPlainObject } from "./tool-uses.ts";
import type { SafeguardResultEntry, SafeguardVerdict } from "./types.ts";

const MAX_HELD_TAIL_BYTES = 1 * 1024 * 1024;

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
    const baseOk =
      response.status >= 200 &&
      response.status < 300 &&
      (encoding === undefined || encoding.toLowerCase() === "identity");
    if (!baseOk) {
      replyToDesktop(response, clientRes, { requestModel });
      return;
    }
    const context: AutoModeReplyContext = { deps, requestContext, messages, internalAbort };
    if (contentType.includes("text/event-stream")) {
      replyAutomodeEventStream(response, clientRes, requestModel, context);
      return;
    }
    if (contentType.includes("application/json")) {
      replyAutomodeJson(response, clientRes, requestModel, context);
      return;
    }
    replyToDesktop(response, clientRes, { requestModel });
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

function parseSseObject(block: Buffer): Record<string, unknown> | null {
  const lines = block.toString("utf8").split(/\r\n|\n/);
  const dataLines: string[] = [];
  for (const line of lines) {
    if (!line.startsWith("data:")) continue;
    const value = line.slice(5);
    dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
  }
  if (dataLines.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(dataLines.join("\n"));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function formatSseBlock(originalBlock: Buffer, dataObj: Record<string, unknown>): Buffer {
  const text = originalBlock.toString("utf8");
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const fieldLines = text
    .split(newline)
    .filter((line) => line.length > 0 && !line.startsWith("data:"));
  if (!fieldLines.some((line) => line.startsWith("event:"))) {
    const type = typeof dataObj.type === "string" ? dataObj.type : "message_delta";
    fieldLines.unshift(`event: ${type}`);
  }
  return Buffer.from([...fieldLines, `data: ${JSON.stringify(dataObj)}`, "", ""].join(newline), "utf8");
}

async function writeTailChunk(clientRes: ServerResponse, chunk: Buffer): Promise<void> {
  if (clientRes.destroyed || clientRes.writableEnded) return;
  await new Promise<void>((resolve) => {
    const done = (): void => {
      clientRes.off("drain", done);
      clientRes.off("close", done);
      resolve();
    };
    clientRes.once("drain", done);
    clientRes.once("close", done);
    if (clientRes.write(chunk)) done();
  });
}

export function replyAutomodeEventStream(
  response: FilteredResponse,
  clientRes: ServerResponse,
  requestModel: string,
  context: AutoModeReplyContext,
): void {
  const headers = { ...response.filteredHeaders };
  delete headers["content-length"];
  clientRes.writeHead(response.status, headers);

  const stream = response.upstreamStream;
  const tracker = new ToolUseStreamTracker();
  let pendingInput: Buffer = Buffer.alloc(0);
  let holding = false;
  let heldBlocks: Buffer[] = [];
  let heldBytes = 0;
  let heldTailRemainder: Buffer | undefined;
  let aborted = false;
  let finished = false;
  let holdOverflow = false;
  let classifyPromise: Promise<Record<string, SafeguardVerdict>> | null = null;

  const abortStreamProtocol = (): void => {
    if (aborted) return;
    aborted = true;
    context.internalAbort.abort();
    stream.destroy();
    heldBlocks = [];
    pendingInput = Buffer.alloc(0);
    if (!clientRes.destroyed) clientRes.destroy();
  };

  const forwardNow = (block: Buffer): void => {
    if (clientRes.destroyed || clientRes.writableEnded) {
      abortStreamProtocol();
      return;
    }
    writeBackpressured(stream, clientRes, block);
  };

  stream.on("data", (chunk: Buffer) => {
    if (aborted || finished) return;
    pendingInput = pendingInput.length === 0 ? chunk : Buffer.concat([pendingInput, chunk]);
    let boundary = eventBoundary(pendingInput);
    while (boundary !== null && !aborted) {
      const block = pendingInput.subarray(0, boundary.end);
      pendingInput = pendingInput.subarray(boundary.end);
      if (!holding) {
        const ev = parseSseObject(block);
        if (ev === null) {
          forwardNow(block);
        } else {
          tracker.observe(ev);
          if (ev.type === "message_start" && isPlainObject(ev.message) && requestModel !== "") {
            ev.message.model = requestModel;
            forwardNow(formatSseBlock(block, ev));
          } else if (ev.type === "message_delta" && isPlainObject(ev.delta) && ev.delta.stop_reason != null) {
            holding = true;
            heldBlocks.push(block);
            heldBytes += block.length;
            if (heldBytes > MAX_HELD_TAIL_BYTES) {
              holdOverflow = true;
              console.warn("[gateway][automode] SSE 尾帧暂存超过上限");
              abortStreamProtocol();
              return;
            }
            const stopReason = typeof ev.delta.stop_reason === "string" ? ev.delta.stop_reason : null;
            const scan = tracker.finish(stopReason);
            classifyPromise = resolveVerdicts(
              context.deps,
              scan,
              context.messages,
              context.requestContext,
              context.internalAbort.signal,
            );
          } else {
            forwardNow(block);
          }
        }
      } else {
        heldBytes += block.length;
        if (heldBytes > MAX_HELD_TAIL_BYTES) {
          holdOverflow = true;
          console.warn("[gateway][automode] SSE 尾帧暂存超过上限");
          abortStreamProtocol();
          return;
        }
        heldBlocks.push(block);
      }
      boundary = eventBoundary(pendingInput);
    }
    if (holding && heldBytes + pendingInput.length > MAX_HELD_TAIL_BYTES) {
      holdOverflow = true;
      console.warn("[gateway][automode] SSE 尾帧暂存超过上限");
      abortStreamProtocol();
    }
  });

  stream.on("end", () => {
    if (aborted || finished) return;
    void (async () => {
      if (!holding) {
        if (pendingInput.length > 0) forwardNow(pendingInput);
        pendingInput = Buffer.alloc(0);
        if (!aborted && !clientRes.destroyed && !clientRes.writableEnded) {
          finished = true;
          clientRes.end();
        }
        return;
      }
      if (pendingInput.length > 0) heldTailRemainder = pendingInput;
      pendingInput = Buffer.alloc(0);
      if (heldBytes + (heldTailRemainder?.length ?? 0) > MAX_HELD_TAIL_BYTES) {
        holdOverflow = true;
        console.warn("[gateway][automode] SSE 尾帧暂存超过上限");
        abortStreamProtocol();
        return;
      }

      let toolUses: Record<string, SafeguardVerdict>;
      try {
        toolUses = await classifyPromise!;
      } catch {
        abortStreamProtocol();
        return;
      }
      if (aborted || context.internalAbort.signal.aborted || clientRes.destroyed || clientRes.writableEnded) return;

      const first = heldBlocks[0];
      const parsedFirst = first === undefined ? null : parseSseObject(first);
      if (first === undefined || parsedFirst === null || !isPlainObject(parsedFirst.delta)) {
        abortStreamProtocol();
        return;
      }
      const safeguardResults: SafeguardResultEntry[] = [
        { type: "dangerous_tool_use", status: { type: "available", tool_uses: toolUses } },
      ];
      parsedFirst.delta.safeguard_results = safeguardResults;
      const finalDelta = formatSseBlock(first, parsedFirst);

      await writeTailChunk(clientRes, finalDelta);
      for (let i = 1; i < heldBlocks.length; i += 1) {
        if (aborted || clientRes.destroyed || clientRes.writableEnded) return;
        await writeTailChunk(clientRes, heldBlocks[i]!);
      }
      if (heldTailRemainder !== undefined) {
        if (aborted || clientRes.destroyed || clientRes.writableEnded) return;
        await writeTailChunk(clientRes, heldTailRemainder);
      }
      if (aborted || clientRes.destroyed || clientRes.writableEnded) return;
      finished = true;
      heldBlocks = [];
      clientRes.end();
    })();
  });

  stream.on("error", () => {
    if (aborted) return;
    abortStreamProtocol();
  });

  clientRes.on("close", () => {
    if (!clientRes.writableEnded && !aborted) {
      aborted = true;
      context.internalAbort.abort();
      stream.destroy();
    }
  });
}
