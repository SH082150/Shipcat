import { ServiceError } from "../../ui/main/services/errors.ts";
import type { AutoModeSettings } from "../../core/settings/index.ts";

const TIMEOUT_MIN = 500;
const TIMEOUT_MAX = 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseAutoModeInput(value: unknown): AutoModeSettings {
  if (!isRecord(value)) {
    throw new ServiceError("INVALID_AUTO_MODE", "Auto mode 配置格式不合法。");
  }
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
    throw new ServiceError("INVALID_AUTO_MODE", "Auto mode 开关须为布尔值。");
  }
  if (value.providerId !== undefined && value.providerId !== null && typeof value.providerId !== "string") {
    throw new ServiceError("INVALID_AUTO_MODE", "分类器供应商 ID 不合法。");
  }
  if (value.model !== undefined && typeof value.model !== "string") {
    throw new ServiceError("INVALID_AUTO_MODE", "分类器模型 ID 不合法。");
  }
  const timeoutMs = value.timeoutMs;
  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < TIMEOUT_MIN || timeoutMs > TIMEOUT_MAX) {
    throw new ServiceError("INVALID_AUTO_MODE", "分类器超时须为 500–60000 毫秒的整数。");
  }
  const providerId =
    typeof value.providerId === "string" && value.providerId.trim().length > 0
      ? value.providerId.trim()
      : null;
  const model = typeof value.model === "string" ? value.model.trim() : "";
  const enabled = value.enabled === true;
  if (enabled && (providerId === null || model === "")) {
    throw new ServiceError("INVALID_AUTO_MODE", "开启 Auto mode 安全审查前必须选择供应商并填写上游模型 ID。");
  }
  return { enabled, providerId, model, timeoutMs };
}

export function clearRemovedProviderAutoMode(
  settings: AutoModeSettings,
  removedProviderId: string,
): AutoModeSettings {
  if (settings.providerId !== removedProviderId) return settings;
  return { ...settings, enabled: false, providerId: null };
}
