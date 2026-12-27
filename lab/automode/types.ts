export const AUTOMODE_BETA_VALUE = "dangerous-tool-use-2026-09-03";
export const AUTOMODE_CHECK_TYPE = "dangerous_tool_use";

export type UnavailableReason = "timeout" | "input_too_long" | "refused" | "truncated" | "error";

export interface AutoModeOptions {
  readonly enabled: boolean;
  readonly providerId: string | null;
  readonly model: string;
  readonly timeoutMs: number;
}

export type SafeguardVerdict =
  | { readonly type: "evaluated"; readonly outcome: "not_flagged" }
  | { readonly type: "evaluated"; readonly outcome: "flagged"; readonly explanation: string }
  | { readonly type: "unavailable"; readonly reason: UnavailableReason };

export interface SafeguardResultEntry {
  readonly type: "dangerous_tool_use";
  readonly status: {
    readonly type: "available";
    readonly tool_uses: Record<string, SafeguardVerdict>;
  };
}

export interface PendingToolUse {
  readonly id: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
}

export interface ToolUseScanResult {
  readonly ids: readonly string[];
  readonly idInvalid: boolean;
  readonly evaluable: readonly PendingToolUse[];
  readonly preVerdicts: Readonly<Record<string, SafeguardVerdict>>;
}
