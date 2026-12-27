import type { PendingToolUse, SafeguardVerdict, ToolUseScanResult } from "./types.ts";

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

const TRUNCATED_VERDICT: SafeguardVerdict = { type: "unavailable", reason: "truncated" };

function resolveCandidateInput(
  startInput: unknown,
  partialJson: string | null,
): { readonly ok: true; readonly input: Record<string, unknown> } | { readonly ok: false } {
  if (partialJson !== null && partialJson.length > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(partialJson) as unknown;
    } catch {
      return { ok: false };
    }
    return isPlainObject(parsed) ? { ok: true, input: parsed } : { ok: false };
  }
  return isPlainObject(startInput) ? { ok: true, input: startInput } : { ok: false };
}

export function collectNonStreamToolUses(parsed: unknown): ToolUseScanResult {
  const record = isPlainObject(parsed) ? parsed : {};
  const content = Array.isArray(record.content) ? record.content : [];
  const stopReason = typeof record.stop_reason === "string" ? record.stop_reason : null;
  const ids: string[] = [];
  const seen = new Set<string>();
  const evaluable: PendingToolUse[] = [];
  const preVerdicts: Record<string, SafeguardVerdict> = {};
  let idInvalid = false;

  for (let index = 0; index < content.length; index += 1) {
    const block = content[index];
    if (!isPlainObject(block) || block.type !== "tool_use") continue;
    if (typeof block.id !== "string" || block.id === "" || seen.has(block.id)) {
      idInvalid = true;
      continue;
    }
    const id = block.id;
    seen.add(id);
    ids.push(id);
    const resolved = resolveCandidateInput(block.input, null);
    if (!resolved.ok || (stopReason === "max_tokens" && index === content.length - 1)) {
      Object.defineProperty(preVerdicts, id, { value: TRUNCATED_VERDICT, enumerable: true, writable: true, configurable: true });
      continue;
    }
    evaluable.push({ id, name: typeof block.name === "string" ? block.name : "", input: resolved.input });
  }

  return { ids, idInvalid, evaluable, preVerdicts };
}

interface StreamCandidate {
  readonly index: number;
  readonly id: unknown;
  readonly name: string;
  readonly startInput: unknown;
  partialJson: string;
}

export class ToolUseStreamTracker {
  private readonly candidates = new Map<number, StreamCandidate>();
  private lastBlockIndex = -1;

  observe(ev: Record<string, unknown>): void {
    if (typeof ev.index !== "number") return;
    if (ev.type === "content_block_start" && isPlainObject(ev.content_block)) {
      this.lastBlockIndex = Math.max(this.lastBlockIndex, ev.index);
      if (ev.content_block.type === "tool_use") {
        this.candidates.set(ev.index, {
          index: ev.index,
          id: ev.content_block.id,
          name: typeof ev.content_block.name === "string" ? ev.content_block.name : "",
          startInput: ev.content_block.input,
          partialJson: "",
        });
      }
      return;
    }
    if (ev.type === "content_block_delta") {
      this.lastBlockIndex = Math.max(this.lastBlockIndex, ev.index);
      const delta = ev.delta;
      if (isPlainObject(delta) && delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
        const item = this.candidates.get(ev.index);
        if (item !== undefined) item.partialJson += delta.partial_json;
      }
    }
  }

  finish(stopReason: string | null): ToolUseScanResult {
    const sorted = [...this.candidates.values()].sort((a, b) => a.index - b.index);
    const ids: string[] = [];
    const seen = new Set<string>();
    const evaluable: PendingToolUse[] = [];
    const preVerdicts: Record<string, SafeguardVerdict> = {};
    let idInvalid = false;

    for (const item of sorted) {
      if (typeof item.id !== "string" || item.id === "" || seen.has(item.id)) {
        idInvalid = true;
        continue;
      }
      seen.add(item.id);
      ids.push(item.id);
      const partial = item.partialJson.length > 0 ? item.partialJson : null;
      const resolved = resolveCandidateInput(item.startInput, partial);
      if (!resolved.ok || (stopReason === "max_tokens" && item.index === this.lastBlockIndex)) {
        Object.defineProperty(preVerdicts, item.id, { value: TRUNCATED_VERDICT, enumerable: true, writable: true, configurable: true });
        continue;
      }
      evaluable.push({ id: item.id, name: item.name, input: resolved.input });
    }

    return { ids, idInvalid, evaluable, preVerdicts };
  }
}
