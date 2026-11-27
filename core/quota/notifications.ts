/**
 * 额度通知的纯规则层：只消费归一化查询结果，不访问 Electron、网络或文件。
 *
 * 有 resetAt 的窗口按周期去重；无 resetAt 的窗口与余额在恢复后重新武装。
 * 每个提醒/警告规则独立判断，因此一次跨过两级会同时产生两条事件。
 */

import type {
  NotificationSettings,
  QuotaNotificationThresholds,
} from "../settings/index.ts";
import type {
  QuotaBalanceReading,
  QuotaQueryOutcome,
  QuotaWindowKey,
  QuotaWindowReading,
  QuotaWindowUnit,
} from "./script/types.ts";

export type QuotaNotificationSeverity = keyof QuotaNotificationThresholds;
export type QuotaNotificationCycle = number | null;

export interface QuotaNotificationRuleState {
  readonly notified: boolean;
  readonly threshold: number | null;
}

export interface QuotaNotificationTargetState {
  /** 窗口重置时间；null 表示没有周期标识，余额也使用 null。 */
  readonly cycle: QuotaNotificationCycle;
  readonly rules: Record<QuotaNotificationSeverity, QuotaNotificationRuleState>;
}

export interface QuotaNotificationProfileState {
  readonly windows: Partial<Record<QuotaWindowKey, QuotaNotificationTargetState>>;
  readonly balance?: QuotaNotificationTargetState;
}

export interface QuotaNotificationState {
  readonly version: 1;
  readonly profiles: Readonly<Record<string, QuotaNotificationProfileState>>;
}

export interface QuotaNotificationEvent {
  readonly profileId: string;
  readonly providerId: string;
  readonly severity: QuotaNotificationSeverity;
  readonly kind: "window" | "balance";
  readonly windowKey?: QuotaWindowKey;
  /** 窗口为剩余百分比；余额为 amount 数值。 */
  readonly value: number;
  readonly threshold: number;
  readonly resetAt?: number;
  readonly unit?: QuotaWindowUnit;
  readonly currency?: string;
  readonly note?: string;
  readonly fetchedAt: number;
}

export interface QuotaNotificationEvaluation {
  readonly events: readonly QuotaNotificationEvent[];
  readonly state: QuotaNotificationState;
}

const WINDOW_KEYS: readonly QuotaWindowKey[] = ["5h", "7d", "30d"];
const RULES: readonly QuotaNotificationSeverity[] = ["reminder", "warning"];
const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export function createQuotaNotificationState(): QuotaNotificationState {
  return { version: 1, profiles: {} };
}

function emptyRule(): QuotaNotificationRuleState {
  return { notified: false, threshold: null };
}

function emptyTarget(cycle: QuotaNotificationCycle): QuotaNotificationTargetState {
  return { cycle, rules: { reminder: emptyRule(), warning: emptyRule() } };
}

function normalizeRule(value: unknown): QuotaNotificationRuleState {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return emptyRule();
  const raw = value as Record<string, unknown>;
  return {
    notified: raw.notified === true,
    threshold:
      typeof raw.threshold === "number" && Number.isFinite(raw.threshold) && raw.threshold >= 0
        ? raw.threshold
        : null,
  };
}

function normalizeTarget(value: unknown): QuotaNotificationTargetState | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const rules =
    raw.rules !== null && typeof raw.rules === "object" && !Array.isArray(raw.rules)
      ? (raw.rules as Record<string, unknown>)
      : {};
  return {
    cycle:
      typeof raw.cycle === "number" && Number.isFinite(raw.cycle) && raw.cycle >= 0
        ? raw.cycle
        : null,
    rules: { reminder: normalizeRule(rules.reminder), warning: normalizeRule(rules.warning) },
  };
}

/** 丢弃状态文件中不认识或损坏的条目；调用方仍可安全使用其余状态。 */
export function normalizeQuotaNotificationState(value: unknown): QuotaNotificationState {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return createQuotaNotificationState();
  }
  const raw = value as Record<string, unknown>;
  if (raw.version !== 1 || raw.profiles === null || typeof raw.profiles !== "object") {
    return createQuotaNotificationState();
  }
  const profiles: Record<string, QuotaNotificationProfileState> = {};
  for (const [profileId, profileValue] of Object.entries(raw.profiles as Record<string, unknown>)) {
    if (UNSAFE_KEYS.has(profileId) || profileValue === null || typeof profileValue !== "object") {
      continue;
    }
    const rawProfile = profileValue as Record<string, unknown>;
    const rawWindows =
      rawProfile.windows !== null && typeof rawProfile.windows === "object"
        ? (rawProfile.windows as Record<string, unknown>)
        : {};
    const windows: Partial<Record<QuotaWindowKey, QuotaNotificationTargetState>> = {};
    for (const key of WINDOW_KEYS) {
      const target = normalizeTarget(rawWindows[key]);
      if (target !== null) windows[key] = target;
    }
    const balance = normalizeTarget(rawProfile.balance);
    if (Object.keys(windows).length === 0 && balance === null) continue;
    profiles[profileId] = {
      windows,
      ...(balance === null ? {} : { balance }),
    };
  }
  return { version: 1, profiles };
}

/** 与额度页一致的剩余百分比口径；无法可靠计算时返回 null。 */
export function remainingPercentOf(reading: QuotaWindowReading): number | null {
  if (reading.unit === "percent") {
    const value = reading.remaining ?? (reading.used === undefined ? undefined : 100 - reading.used);
    return value === undefined ? null : Math.max(0, Math.min(100, value));
  }
  if (reading.limit === undefined || reading.limit <= 0) return null;
  const remaining =
    reading.remaining ?? (reading.used === undefined ? undefined : reading.limit - reading.used);
  if (remaining === undefined) return null;
  return Math.max(0, Math.min(100, (remaining / reading.limit) * 100));
}

interface RuleDecision {
  readonly event: boolean;
  readonly state: QuotaNotificationRuleState;
}

function decideRule(
  previous: QuotaNotificationRuleState | undefined,
  threshold: number | null,
  value: number,
  cycleBased: boolean,
): RuleDecision {
  if (threshold === null) return { event: false, state: emptyRule() };

  // 周期变化或阈值变化都会开启一条新规则；阈值编辑不会被旧标记吞掉。
  let notified = previous?.threshold === threshold ? previous.notified : false;
  if (!cycleBased && value > threshold) notified = false;
  const event = !notified && value <= threshold;
  if (event) notified = true;
  return { event, state: { notified, threshold } };
}

function evaluateTarget(
  previous: QuotaNotificationTargetState | undefined,
  cycle: QuotaNotificationCycle,
  value: number,
  thresholds: QuotaNotificationThresholds,
): { readonly target: QuotaNotificationTargetState; readonly fired: Record<QuotaNotificationSeverity, boolean> } {
  const sameCycle = previous?.cycle === cycle;
  const rules = {} as Record<QuotaNotificationSeverity, QuotaNotificationRuleState>;
  const fired: Record<QuotaNotificationSeverity, boolean> = { reminder: false, warning: false };
  for (const severity of RULES) {
    const decision = decideRule(
      sameCycle ? previous.rules[severity] : undefined,
      thresholds[severity],
      value,
      cycle !== null,
    );
    rules[severity] = decision.state;
    fired[severity] = decision.event;
  }
  return { target: { cycle, rules }, fired };
}

function eventFor(
  outcome: QuotaQueryOutcome,
  severity: QuotaNotificationSeverity,
  value: number,
  threshold: number,
  target:
    | { readonly kind: "window"; readonly key: QuotaWindowKey; readonly reading: QuotaWindowReading }
    | { readonly kind: "balance"; readonly reading: QuotaBalanceReading },
): QuotaNotificationEvent {
  const base = {
    profileId: outcome.queryId,
    providerId: outcome.providerId,
    severity,
    value,
    threshold,
    fetchedAt: outcome.fetchedAt,
  };
  if (target.kind === "balance") {
    return {
      ...base,
      kind: "balance",
      currency: target.reading.currency,
      ...(target.reading.note === undefined ? {} : { note: target.reading.note }),
    };
  }
  return {
    ...base,
    kind: "window",
    windowKey: target.key,
    unit: target.reading.unit ?? "tokens",
    ...(target.reading.resetAt === undefined ? {} : { resetAt: target.reading.resetAt }),
    ...(target.reading.note === undefined ? {} : { note: target.reading.note }),
  };
}

/** 失败结果与总开关关闭时不推进状态，避免把未知值当成 0 或产生恢复。 */
export function evaluateQuotaNotifications(
  outcome: QuotaQueryOutcome,
  settings: NotificationSettings,
  previousState: QuotaNotificationState,
): QuotaNotificationEvaluation {
  const previous = normalizeQuotaNotificationState(previousState);
  if (!settings.enabled || !outcome.ok || outcome.result === undefined) {
    return { events: [], state: previous };
  }

  const profiles: Record<string, QuotaNotificationProfileState> = {
    ...previous.profiles,
  };
  const oldProfile = previous.profiles[outcome.queryId];
  const windows: Partial<Record<QuotaWindowKey, QuotaNotificationTargetState>> = {
    ...oldProfile?.windows,
  };
  let balance = oldProfile?.balance;
  const events: QuotaNotificationEvent[] = [];

  for (const key of WINDOW_KEYS) {
    const reading = outcome.result.windows?.[key];
    if (reading === undefined) continue;
    const value = remainingPercentOf(reading);
    if (value === null) continue;
    const cycle = reading.resetAt ?? null;
    const evaluated = evaluateTarget(
      oldProfile?.windows[key],
      cycle,
      value,
      settings.quota.remainingPercent,
    );
    windows[key] = evaluated.target;
    for (const severity of RULES) {
      if (!evaluated.fired[severity]) continue;
      const threshold = settings.quota.remainingPercent[severity];
      if (threshold === null) continue;
      events.push(eventFor(outcome, severity, value, threshold, { kind: "window", key, reading }));
    }
  }

  const reading = outcome.result.balance;
  if (reading !== undefined) {
    const evaluated = evaluateTarget(oldProfile?.balance, null, reading.amount, settings.quota.balance);
    balance = evaluated.target;
    for (const severity of RULES) {
      if (!evaluated.fired[severity]) continue;
      const threshold = settings.quota.balance[severity];
      if (threshold === null) continue;
      events.push(
        eventFor(outcome, severity, reading.amount, threshold, { kind: "balance", reading }),
      );
    }
  }

  if (oldProfile !== undefined || Object.keys(windows).length > 0 || balance !== undefined) {
    profiles[outcome.queryId] = {
      windows,
      ...(balance === undefined ? {} : { balance }),
    };
  }
  return { events, state: { version: 1, profiles } };
}

/** 删除配置时同步清理去重状态，复用同 id 也不会继承旧周期。 */
export function removeQuotaNotificationProfile(
  state: QuotaNotificationState,
  profileId: string,
): QuotaNotificationState {
  const normalized = normalizeQuotaNotificationState(state);
  if (normalized.profiles[profileId] === undefined) return normalized;
  const profiles = { ...normalized.profiles };
  delete profiles[profileId];
  return { version: 1, profiles };
}
