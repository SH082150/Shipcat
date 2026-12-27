import type { IncomingHeaders, MessagesEndpoint } from "../../core/gateway/3-route-out/index.ts";
import { AUTOMODE_BETA_VALUE, AUTOMODE_CHECK_TYPE } from "./types.ts";
import type { AutoModeOptions } from "./types.ts";
import { isPlainObject } from "./tool-uses.ts";

export interface PreparedAutoModeRequest {
  readonly body: Buffer;
  readonly headers: IncomingHeaders;
  readonly requestContext: Record<string, unknown>;
  readonly messages: unknown[];
}

const CONTEXT_KEYS = [
  "permission_mode",
  "platform",
  "live_cwd",
  "home_dir",
  "trusted_directories",
  "rules",
  "auto_mode",
  "git_state",
  "classify_all_shell",
] as const;

export function shouldInterceptAutoMode(
  settings: AutoModeOptions | undefined,
  endpoint: MessagesEndpoint,
  rawBody: Buffer,
): boolean {
  if (settings === undefined || settings.enabled !== true) return false;
  if (endpoint !== "/v1/messages") return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString("utf8")) as unknown;
  } catch {
    return false;
  }
  if (!isPlainObject(parsed)) return false;
  return "safeguards" in parsed && parsed.safeguards !== null && parsed.safeguards !== undefined;
}

export function prepareAutoModeRequest(
  rawBody: Buffer,
  incomingHeaders: IncomingHeaders,
): PreparedAutoModeRequest {
  const parsed = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
  const { safeguards: _ignored, ...rest } = parsed;
  void _ignored;
  const body = Buffer.from(JSON.stringify(rest), "utf8");

  const nextHeaders: IncomingHeaders = { ...incomingHeaders };
  const rawBeta = incomingHeaders["anthropic-beta"];
  const betaValue = rawBeta === undefined ? undefined : Array.isArray(rawBeta) ? rawBeta.join(", ") : rawBeta;
  if (betaValue !== undefined) {
    const filtered = betaValue
      .split(",")
      .map((token) => token.trim())
      .filter((token) => token.length > 0 && token !== AUTOMODE_BETA_VALUE)
      .join(", ");
    if (filtered.length > 0) nextHeaders["anthropic-beta"] = filtered;
    else delete nextHeaders["anthropic-beta"];
  }

  let classifierContext: Record<string, unknown> | undefined;
  if (Array.isArray(parsed.safeguards)) {
    for (const item of parsed.safeguards) {
      if (isPlainObject(item) && item.type === AUTOMODE_CHECK_TYPE && isPlainObject(item.classifier_context)) {
        classifierContext = item.classifier_context;
        break;
      }
    }
  }
  const requestContext: Record<string, unknown> = {};
  if (classifierContext !== undefined) {
    for (const key of CONTEXT_KEYS) {
      if (key in classifierContext) requestContext[key] = classifierContext[key];
    }
  }

  return {
    body,
    headers: nextHeaders,
    requestContext,
    messages: Array.isArray(parsed.messages) ? parsed.messages : [],
  };
}
