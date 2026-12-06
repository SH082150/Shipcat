/**
 * 等效 token 额度：把供应商的百分比额度换算成 Desktop 的 token 限额配置。
 *
 * Desktop（3P）的 inferenceMaxTokensPerWindow 按本地 token 计数工作。
 * 直接读 Desktop 自己的计数器（cowork_account_settings.json 的
 * `__token_usage`），设 cap = 计数器当前值 ÷ 使用率 P，则 Desktop 显示的
 * 百分比 ≈ 供应商口径，无需估算本地消耗。
 *
 * 只看 5 小时窗口换算（7d/30d 不参与）。已用百分比低于预警线时不按计数器
 * 换算（小占比时粒度误差会放大），改为注入极大上限——配置键始终存在，
 * Desktop 的 2 分钟热刷新链路就一直生效，显示百分比≈0、永不触顶。
 * 数据不可用时返回 null（等同未配置）。
 */

import { QUOTA_WINDOW_PERIOD_MS } from "./limit.ts";
import { remainingPercentOf } from "./remaining.ts";
import type { QuotaQueryOutcome } from "./script/types.ts";

/** 参与换算的窗口：只看 5 小时。 */
const WINDOW_KEY = "5h" as const;

/** 写入档案透传块的三件套键名。 */
export const TOKEN_LIMIT_KEYS = {
  maxTokens: "inferenceMaxTokensPerWindow",
  windowHours: "inferenceTokenWindowHours",
  warningPercent: "inferenceTokenWarningPercent",
} as const;

/**
 * 低于预警线时注入的极大上限（10 亿 token）。
 * 让 Desktop 的限额条显示≈0%、永不警告，同时保持配置键存在，
 * 使 configRecheckIntervalMinutes 的热刷新持续生效。
 */
export const TOKEN_LIMIT_IDLE_MAX_TOKENS = 1_000_000_000;

export interface TokenLimitSettings {
  readonly maxTokens: number;
  readonly windowHours: number;
  readonly warningPercent: number;
  /**
   * 期望 Desktop 计数器采用的窗口起点（= 供应商 resetAt − windowHours）。
   * 调用方应把它写进 cowork_account_settings.json 的 __token_usage.windowStartMs，
   * 使 Desktop 显示的 "Resets at …" 与供应商重置时刻一致——windowHours 只接受
   * 整数小时（schema 校验 .int()），靠它凑不出准确分钟，只能改窗口起点。
   * 供应商未提供 resetAt 时缺省。
   */
  readonly windowStartMs?: number;
}

/** Desktop 计数器文件里的原始条目（保留输入/输出拆分）。 */
export interface DesktopTokenCounter {
  readonly windowStartMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** Desktop 自己维护的 token 计数器（只含 input + output）。 */
export interface DesktopTokenUsage {
  readonly used: number;
  readonly windowStartMs: number;
}

export interface ComputeTokenLimitInput {
  readonly outcome: QuotaQueryOutcome;
  /** Desktop 计数器读数；读不到或窗口已过期时为 null。 */
  readonly desktopUsage: DesktopTokenUsage | null;
  /** 已用百分比达到该值时 Desktop 给出接近警告。 */
  readonly warningPercent: number;
  /** 安全余量，cap = used / (P/100) × (1 + margin)，默认 5%。 */
  readonly margin?: number;
}

/**
 * 5 小时窗口的已用百分比（100 − 剩余）；查询失败或没有 5h 数据返回 null。
 */
export function fiveHourUsedPercent(outcome: QuotaQueryOutcome): number | null {
  if (!outcome.ok || outcome.result === undefined) return null;
  const reading = outcome.result.windows?.[WINDOW_KEY];
  if (reading === undefined) return null;
  const remaining = remainingPercentOf(reading);
  if (remaining === null) return null;
  return 100 - remaining;
}

/**
 * 把 Desktop 计数器对齐到供应商窗口：起点改为 desiredStartMs。
 * 若旧窗口已过期（起点 + 窗口长度 ≤ 现在），计数归零——上一窗口的消耗
 * 不带入新窗口，与供应商口径一致；未过期则保留计数。
 */
export function alignDesktopTokenCounter(
  current: DesktopTokenCounter,
  desiredStartMs: number,
  windowHours: number,
  now: number = Date.now(),
): DesktopTokenCounter {
  const expired = current.windowStartMs + windowHours * 3_600_000 <= now;
  return {
    windowStartMs: desiredStartMs,
    inputTokens: expired ? 0 : current.inputTokens,
    outputTokens: expired ? 0 : current.outputTokens,
  };
}

/**
 * 只看 5 小时窗口，按 Desktop 计数器 / P 反推等效总额。
 *
 * 返回 null 的情形（调用方应移除配置键，等同未配置）：
 * - 查询失败或没有 5h 窗口数据
 * - 已用百分比达到预警线，但读不到 Desktop 计数器或计数为零（新窗口刚开始）
 *
 * 已用百分比低于预警线时返回极大上限（TOKEN_LIMIT_IDLE_MAX_TOKENS），
 * 不读计数器——小占比时 used/P 的粒度误差会放大，且此时本就不该限额。
 * windowHours 固定为 5；重置时刻的精确对齐通过 windowStartMs 写文件完成。
 */
export function computeTokenLimit(input: ComputeTokenLimitInput): TokenLimitSettings | null {
  const { outcome } = input;
  if (!outcome.ok || outcome.result === undefined) return null;
  const reading = outcome.result.windows?.[WINDOW_KEY];
  if (reading === undefined) return null;
  const remaining = remainingPercentOf(reading);
  if (remaining === null) return null;
  const usedPercent = 100 - remaining;

  const period = QUOTA_WINDOW_PERIOD_MS[WINDOW_KEY];
  const windowHours = Math.round(period / 3_600_000);
  // 供应商窗口的真实起点；调用方写进 Desktop 计数器文件完成精确对齐。
  const desiredStartMs = reading.resetAt === undefined ? undefined : reading.resetAt - period;
  const aligned = desiredStartMs === undefined ? {} : { windowStartMs: desiredStartMs };

  // 低于预警线：不按计数器换算，注入极大上限保持热刷新链路存活。
  if (usedPercent < input.warningPercent) {
    return {
      maxTokens: TOKEN_LIMIT_IDLE_MAX_TOKENS,
      windowHours,
      warningPercent: input.warningPercent,
      ...aligned,
    };
  }

  const usage = input.desktopUsage;
  if (usage === null || usage.used <= 0) return null;

  const margin = input.margin ?? 0.05;
  const maxTokens = Math.ceil((usage.used / (usedPercent / 100)) * (1 + margin));
  return {
    maxTokens,
    windowHours,
    warningPercent: input.warningPercent,
    ...aligned,
  };
}
