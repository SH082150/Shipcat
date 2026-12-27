import type {
  GatewayHooks,
  GatewayInterception,
} from "../../core/gateway/hooks.ts";
import type { AutoModeSettings } from "../../core/settings/index.ts";
import type { Provider } from "../../core/types.ts";
import { prepareAutoModeRequest, shouldInterceptAutoMode } from "./request.ts";
import { createAutoModeReplyHandler } from "./reply.ts";

export interface CreateAutoModeHooksConfig {
  readonly settings: AutoModeSettings;
  readonly resolveProvider: (providerId: string) => Provider | null;
}

export function createAutoModeHooks(config: CreateAutoModeHooksConfig): GatewayHooks {
  return {
    interceptRequest(input): GatewayInterception | null {
      if (!shouldInterceptAutoMode(config.settings, input.endpoint, input.rawBody)) return null;
      const prepared = prepareAutoModeRequest(input.rawBody, input.headers);
      const internalAbort = new AbortController();
      const onInputAbort = (): void => internalAbort.abort();
      if (input.signal.aborted) internalAbort.abort();
      else input.signal.addEventListener("abort", onInputAbort, { once: true });

      return {
        body: prepared.body,
        headers: prepared.headers,
        handleUpstream: createAutoModeReplyHandler(
          { settings: config.settings, resolveProvider: config.resolveProvider },
          prepared.requestContext,
          prepared.messages,
          internalAbort,
        ),
      };
    },
  };
}

export { AUTOMODE_BETA_VALUE, AUTOMODE_CHECK_TYPE } from "./types.ts";
export type {
  AutoModeOptions,
  PendingToolUse,
  SafeguardResultEntry,
  SafeguardVerdict,
  ToolUseScanResult,
  UnavailableReason,
} from "./types.ts";
export { prepareAutoModeRequest, shouldInterceptAutoMode } from "./request.ts";
export type { PreparedAutoModeRequest } from "./request.ts";
export { ToolUseStreamTracker, collectNonStreamToolUses, isPlainObject } from "./tool-uses.ts";
export {
  AUTOMODE_CLASSIFIER_SYSTEM_PROMPT,
  buildClassifierRequestBody,
  buildClassifierTranscript,
  parseClassifierVerdicts,
} from "./prompt.ts";
export { classifyToolUses, resolveVerdicts } from "./classifier.ts";
export type { ClassifyHttpOptions, ClassifyInput, ResolveVerdictsDeps } from "./classifier.ts";
export { createAutoModeReplyHandler, replyAutomodeEventStream, replyAutomodeJson } from "./reply.ts";
