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

/** Desktop 状态栏：开关 + 写进高级档案透传的命令路径。 */
export interface StatusLineSettings {
  readonly enabled: boolean;
}

/** 自适应用量提醒：全局开关 + 预警百分比（1–100，与官方一致）。 */
export interface TokenLimitSettings {
  readonly enabled: boolean;
  readonly warningPercent: number;
}

/** 额度页的全局状态：选中的额度配置（自适应提醒直接跟随）。 */
export interface QuotaPageSettings {
  readonly selectedLimitProfileId: string | null;
}

export const AUTO_MODE_TIMEOUT_MIN_MS = 500;
export const AUTO_MODE_TIMEOUT_MAX_MS = 60_000;
export const AUTO_MODE_TIMEOUT_DEFAULT_MS = 30_000;

export interface AutoModeSettings {
  readonly enabled: boolean;
  readonly providerId: string | null;
  readonly model: string;
  readonly timeoutMs: number;
}

export interface Settings {
  readonly version: 1;
  readonly usage: {
    readonly sources: readonly SettingsSource[];
  };
  readonly statusLine: StatusLineSettings;
  readonly tokenLimit: TokenLimitSettings;
  readonly quota: QuotaPageSettings;
  readonly autoMode: AutoModeSettings;
}

export const DEFAULT_SOURCE: SettingsSource = {
  id: "claude-desktop",
  kind: "claude-desktop",
  root: null,
  enabled: true,
};

/** 预警百分比允许范围（与官方一致：1–100）。 */
export const TOKEN_LIMIT_WARNING_MIN = 1;
export const TOKEN_LIMIT_WARNING_MAX = 100;
export const TOKEN_LIMIT_WARNING_DEFAULT = 75;

export function defaultSettings(): Settings {
  return {
    version: 1,
    usage: { sources: [{ ...DEFAULT_SOURCE }] },
    statusLine: { enabled: false },
    tokenLimit: { enabled: false, warningPercent: TOKEN_LIMIT_WARNING_DEFAULT },
    quota: { selectedLimitProfileId: null },
    autoMode: {
      enabled: false,
      providerId: null,
      model: "",
      timeoutMs: AUTO_MODE_TIMEOUT_DEFAULT_MS,
    },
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

function normalizeStatusLine(value: unknown): StatusLineSettings {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { enabled: false };
  }
  const raw = value as Record<string, unknown>;
  return { enabled: raw.enabled === true };
}

function normalizeTokenLimit(value: unknown): TokenLimitSettings {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { enabled: false, warningPercent: TOKEN_LIMIT_WARNING_DEFAULT };
  }
  const record = value as Record<string, unknown>;
  const raw = record.warningPercent;
  const warningPercent =
    typeof raw === "number" &&
    Number.isFinite(raw) &&
    Number.isInteger(raw) &&
    raw >= TOKEN_LIMIT_WARNING_MIN &&
    raw <= TOKEN_LIMIT_WARNING_MAX
      ? raw
      : TOKEN_LIMIT_WARNING_DEFAULT;
  return { enabled: record.enabled === true, warningPercent };
}

function normalizeQuota(value: unknown): QuotaPageSettings {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { selectedLimitProfileId: null };
  }
  const raw = (value as Record<string, unknown>).selectedLimitProfileId;
  return {
    selectedLimitProfileId: typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null,
  };
}

function normalizeAutoMode(value: unknown): AutoModeSettings {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { enabled: false, providerId: null, model: "", timeoutMs: AUTO_MODE_TIMEOUT_DEFAULT_MS };
  }
  const record = value as Record<string, unknown>;
  const providerId =
    typeof record.providerId === "string" && record.providerId.trim().length > 0
      ? record.providerId.trim()
      : null;
  const model = typeof record.model === "string" ? record.model.trim() : "";
  const timeoutMs =
    typeof record.timeoutMs === "number" &&
    Number.isInteger(record.timeoutMs) &&
    record.timeoutMs >= AUTO_MODE_TIMEOUT_MIN_MS &&
    record.timeoutMs <= AUTO_MODE_TIMEOUT_MAX_MS
      ? record.timeoutMs
      : AUTO_MODE_TIMEOUT_DEFAULT_MS;
  return { enabled: record.enabled === true, providerId, model, timeoutMs };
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
    statusLine: normalizeStatusLine(raw.statusLine),
    tokenLimit: normalizeTokenLimit(raw.tokenLimit),
    quota: normalizeQuota(raw.quota),
    autoMode: normalizeAutoMode(raw.autoMode),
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
