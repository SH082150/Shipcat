/**
 * 用户配置 settings.json：默认来源、损坏备份、原子写入。
 *
 * 本阶段只关心 usage.sources。缺失时写入默认配置；JSON 损坏时先备份为
 * settings.json.bak-<时间戳>，再写默认值。字段非法一律回落到默认语义。
 */

import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";

import { applyFileMode, atomicWriteJson, SECRET_MODE } from "../archive/fs/index.ts";
import { resolveHome } from "../platform/index.ts";
import type { PlatformOptions } from "../platform/index.ts";
import { settingsFile } from "./paths.ts";

export interface SettingsSource {
  readonly id: string;
  readonly kind: string;
  /** Claude-3p 数据根或 sessions 根；null = 按平台自动探测。 */
  readonly root: string | null;
  readonly enabled: boolean;
}

export interface QuotaNotificationThresholds {
  readonly reminder: number | null;
  readonly warning: number | null;
}

export interface QuotaNotificationSettings {
  readonly remainingPercent: QuotaNotificationThresholds;
  /** 余额只比较 amount 数值，不做币种换算。 */
  readonly balance: QuotaNotificationThresholds;
}

export interface NotificationSettings {
  readonly enabled: boolean;
  readonly quota: QuotaNotificationSettings;
}

export interface Settings {
  readonly version: 1;
  readonly usage: {
    readonly sources: readonly SettingsSource[];
  };
  readonly notifications: NotificationSettings;
}

export const DEFAULT_SOURCE: SettingsSource = {
  id: "claude-desktop",
  kind: "claude-desktop",
  root: null,
  enabled: true,
};

export function defaultNotificationSettings(): NotificationSettings {
  return {
    enabled: false,
    quota: {
      remainingPercent: { reminder: 20, warning: 10 },
      balance: { reminder: 20, warning: 10 },
    },
  };
}

export function defaultSettings(): Settings {
  return {
    version: 1,
    usage: { sources: [{ ...DEFAULT_SOURCE }] },
    notifications: defaultNotificationSettings(),
  };
}

function normalizeRoot(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && isAbsolute(trimmed) ? trimmed : null;
}

function normalizeSource(value: unknown): SettingsSource | null {
  if (value === null || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (id.length === 0) return null;
  const kind =
    typeof raw.kind === "string" && raw.kind.trim().length > 0
      ? raw.kind.trim()
      : DEFAULT_SOURCE.kind;
  return {
    id,
    kind,
    root: normalizeRoot(raw.root),
    enabled: raw.enabled !== false,
  };
}

function normalizeThreshold(
  value: unknown,
  fallback: number | null,
  maximum?: number,
): number | null {
  if (value === null) return null;
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback;
  if (maximum !== undefined && value > maximum) return fallback;
  return value;
}

function normalizeThresholdPair(
  value: unknown,
  fallback: QuotaNotificationThresholds,
  maximum?: number,
): QuotaNotificationThresholds {
  const raw =
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const reminder = normalizeThreshold(raw.reminder, fallback.reminder, maximum);
  let warning = normalizeThreshold(raw.warning, fallback.warning, maximum);
  // 不擅自改写用户输入：非法的较低级组合只禁用警告，保留提醒规则。
  if (reminder !== null && warning !== null && warning >= reminder) warning = null;
  return { reminder, warning };
}

function normalizeNotifications(value: unknown): NotificationSettings {
  const defaults = defaultNotificationSettings();
  if (value === null || typeof value !== "object" || Array.isArray(value)) return defaults;
  const raw = value as Record<string, unknown>;
  const quota =
    raw.quota !== null && typeof raw.quota === "object" && !Array.isArray(raw.quota)
      ? (raw.quota as Record<string, unknown>)
      : {};
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : defaults.enabled,
    quota: {
      remainingPercent: normalizeThresholdPair(
        quota.remainingPercent,
        defaults.quota.remainingPercent,
        100,
      ),
      balance: normalizeThresholdPair(quota.balance, defaults.quota.balance),
    },
  };
}

function normalizeUsage(value: unknown): Settings["usage"] {
  const fallback = defaultSettings().usage;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return fallback;
  const rawSources = (value as Record<string, unknown>).sources;
  if (!Array.isArray(rawSources)) return fallback;

  const seen = new Set<string>();
  const sources: SettingsSource[] = [];
  for (const item of rawSources) {
    const source = normalizeSource(item);
    if (source === null || seen.has(source.id)) continue;
    seen.add(source.id);
    sources.push(source);
  }
  // 空数组是合法状态：用户可以把所有来源都删掉，停止采集。
  return { sources };
}

/** 把任意 JSON 归一成合法配置；各章节独立回落，互不擦除。 */
export function normalizeSettings(value: unknown): Settings {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return defaultSettings();
  }
  const raw = value as Record<string, unknown>;
  return {
    version: 1,
    usage: normalizeUsage(raw.usage),
    notifications: normalizeNotifications(raw.notifications),
  };
}

function ensureParent(file: string): void {
  const directory = dirname(file);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  applyFileMode(directory, 0o700);
}

function persist(settings: Settings, file: string): void {
  ensureParent(file);
  atomicWriteJson(file, settings, SECRET_MODE);
  applyFileMode(file, SECRET_MODE);
}

function backupCorrupt(file: string): void {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  try {
    renameSync(file, `${file}.bak-${timestamp}`);
  } catch (error) {
    console.error(`Failed to back up corrupt settings file: ${file}`, error);
  }
}

/** 读取配置；缺失或损坏时写入默认值并返回。 */
export function loadSettings(
  home: string = resolveHome(),
  opts?: PlatformOptions,
): Settings {
  const file = settingsFile(home, opts);
  if (!existsSync(file)) {
    const settings = defaultSettings();
    persist(settings, file);
    return settings;
  }

  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return normalizeSettings(parsed);
  } catch (error) {
    console.warn(`Invalid settings file, backing up and recreating: ${file}`, error);
    backupCorrupt(file);
    const settings = defaultSettings();
    persist(settings, file);
    return settings;
  }
}

/** 归一后原子写回；返回实际写入的值。 */
export function saveSettings(
  settings: Settings,
  home: string = resolveHome(),
  opts?: PlatformOptions,
): Settings {
  const normalized = normalizeSettings(settings);
  persist(normalized, settingsFile(home, opts));
  return normalized;
}
