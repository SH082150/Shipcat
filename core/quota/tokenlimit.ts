/**
 * 等效 token 额度：把供应商 5 小时窗口的已用百分比映射成 Desktop 原生限额。
 *
 * Desktop 不监听本地 configLibrary 文件，因此 maxTokens 固定不变；
 * 每次同步改写它每次查询都会重读的 __token_usage 计数：
 * - 所有水位：used = 固定上限 × 5h 已用百分比，Usage 始终显示真实比例；
 * - 对话中的接近警告由 Desktop 的 warningPercent 控制（本地环境不渲染）。
 * 查询失败或没有 5h 数据时返回 null（等同未配置）。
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

/** 固定 token 上限（10 亿），只作为百分比容器。 */
export const TOKEN_LIMIT_MAX_TOKENS = 1_000_000_000;

export interface TokenLimitSettings {
  readonly maxTokens: number;
  readonly windowHours: number;
  readonly warningPercent: number;
  /** 应写入 Desktop __token_usage 的等效已用 token 总数。 */
  readonly usedTokens: number;
  /** 供应商窗口起点；用于让 Resets at 对齐供应商重置时刻。 */
  readonly windowStartMs?: number;
}

/** Desktop 计数器文件里的原始条目。 */
export interface DesktopTokenCounter {
  readonly windowStartMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface ComputeTokenLimitInput {
  readonly outcome: QuotaQueryOutcome;
  /** 已用百分比达到该值时 Desktop 给出接近警告。 */
  readonly warningPercent: number;
}

/** 5 小时窗口的已用百分比（100 − 剩余）；查询失败或没有 5h 数据返回 null。 */
export function fiveHourUsedPercent(outcome: QuotaQueryOutcome): number | null {
  if (!outcome.ok || outcome.result === undefined) return null;
  const reading = outcome.result.windows?.[WINDOW_KEY];
  if (reading === undefined) return null;
  const remaining = remainingPercentOf(reading);
  if (remaining === null) return null;
  return 100 - remaining;
}

/**
 * 生成 Desktop 的等效计数。计数全部放在 inputTokens 中，Desktop 只按
 * input + output 计算限额；后续真实消耗会继续累加，下一次同步再校正。
 * 起点在未来或已过期时回落到当前时刻，符合 Desktop 的窗口重置行为。
 */
export function equivalentDesktopTokenCounter(
  current: DesktopTokenCounter,
  usedTokens: number,
  desiredStartMs: number | undefined,
  windowHours: number,
  now: number = Date.now(),
): DesktopTokenCounter {
  let windowStartMs = desiredStartMs ?? current.windowStartMs;
  if (windowStartMs > now) windowStartMs = current.windowStartMs;
  if (windowStartMs > now || windowStartMs + windowHours * 3_600_000 <= now) {
    windowStartMs = now;
  }
  return { windowStartMs, inputTokens: usedTokens, outputTokens: 0 };
}

/**
 * 固定上限并按 5 小时窗口的已用百分比生成等效计数。
 * 只有查询失败、没有 5h 数据或窗口数据无效时返回 null。
 */
export function computeTokenLimit(input: ComputeTokenLimitInput): TokenLimitSettings | null {
  const usedPercent = fiveHourUsedPercent(input.outcome);
  if (usedPercent === null) return null;
  const reading = input.outcome.result!.windows![WINDOW_KEY]!;

  const period = QUOTA_WINDOW_PERIOD_MS[WINDOW_KEY];
  const windowHours = Math.round(period / 3_600_000);
  const desiredStartMs = reading.resetAt === undefined ? undefined : reading.resetAt - period;
  const aligned = desiredStartMs === undefined ? {} : { windowStartMs: desiredStartMs };

  return {
    maxTokens: TOKEN_LIMIT_MAX_TOKENS,
    windowHours,
    warningPercent: input.warningPercent,
    usedTokens: Math.round(TOKEN_LIMIT_MAX_TOKENS * (usedPercent / 100)),
    ...aligned,
  };
}
