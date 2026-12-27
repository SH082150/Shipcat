/**
 * 自适应用量提醒：把供应商额度映射成 Desktop 原生 token 限额。
 *
 * Desktop 不监听本地 configLibrary 文件，因此配置固定为
 * maxTokens = 10 亿、windowHours = 720，切换窗口都不再改配置；
 * 每次同步只改写 Desktop 查询时重读的 __token_usage：
 * - 只看供应商 5 小时窗口；
 * - 计数 = 10 亿 × 5h 已用百分比，Usage 始终刷新；
 * - 已用 < 预警线：Desktop 自身不在对话中显示接近警告；
 * - 没有该窗口数据：清零并移除限额配置（等同未配置）。
 * 直接跟随额度页选中的额度配置，不再按档案供应商做任何判定。
 * 重置时刻通过该窗口起点对齐；configRecheckIntervalMinutes 固定为 2。
 */

import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Dirent } from "node:fs";
import { join } from "node:path";

import * as core from "../../../core/index.ts";
import { loadSettings } from "../../../core/settings/index.ts";
import { resolveUsageSourceRoot } from "../../../core/settings/paths.ts";
import { resolveHome } from "../../../core/platform/index.ts";
import type { QuotaQueryOutcome } from "../../../core/quota/script/types.ts";
import type { DesktopTokenCounter } from "../../../core/quota/tokenlimit.ts";
import type { HarborProfile } from "../../../core/types.ts";

const USAGE_FILE = "cowork_account_settings.json";
const MAX_SCAN_DEPTH = 4;
/** 起点偏差不超过 1 分钟且计数一致时不重写文件。 */
const REALIGN_TOLERANCE_MS = 60_000;

export interface TokenLimitServiceOptions {
  /** 额度查询（复用 LimitService 的缓存与在途去重）。 */
  readonly getOutcome: (limitProfileId: string) => Promise<QuotaQueryOutcome>;
  readonly home?: string;
}

interface DesktopTokenUsageFile {
  readonly file: string;
  readonly counter: DesktopTokenCounter;
}

/** 递归收集 Desktop 的账户设置文件（最多 MAX_SCAN_DEPTH 层）。 */
function findUsageFiles(root: string, depth = 0): string[] {
  if (depth > MAX_SCAN_DEPTH) return [];
  let entries: Dirent<string>[] = [];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      files.push(...findUsageFiles(join(root, entry.name), depth + 1));
    } else if (entry.isFile() && entry.name === USAGE_FILE) {
      files.push(join(root, entry.name));
    }
  }
  return files;
}

function parseCounter(entry: unknown): DesktopTokenCounter | null {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null;
  const raw = entry as Record<string, unknown>;
  if (
    typeof raw.windowStartMs !== "number" ||
    typeof raw.inputTokens !== "number" ||
    typeof raw.outputTokens !== "number"
  ) {
    return null;
  }
  return {
    windowStartMs: raw.windowStartMs,
    inputTokens: raw.inputTokens,
    outputTokens: raw.outputTokens,
  };
}

/** 读 Desktop 的 token 计数器：取窗口起点最新的条目及其文件路径。 */
export function readDesktopTokenUsage(home?: string): DesktopTokenUsageFile | null {
  const settings = loadSettings(home);
  const source = settings.usage.sources.find((item) => item.enabled);
  if (source === undefined) return null;
  let root: string | null = null;
  try {
    root = resolveUsageSourceRoot(source.root, home ?? resolveHome());
  } catch {
    root = null;
  }
  if (root === null) return null;

  let best: DesktopTokenUsageFile | null = null;
  for (const file of findUsageFiles(root)) {
    let counter: DesktopTokenCounter | null = null;
    try {
      const data = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      counter = parseCounter(data.__token_usage);
    } catch {
      continue;
    }
    if (counter === null) continue;
    if (best === null || counter.windowStartMs > best.counter.windowStartMs) {
      best = { file, counter };
    }
  }
  return best;
}

/**
 * 写入等效计数并对齐供应商窗口，保留文件里的其他字段，原子替换。
 * 写失败只告警，不影响固定限额配置。
 */
export function writeEquivalentTokenUsage(
  target: DesktopTokenUsageFile,
  usedTokens: number,
  desiredStartMs: number | undefined,
  windowHours: number,
): void {
  const currentUsed = target.counter.inputTokens + target.counter.outputTokens;
  const startMatches =
    desiredStartMs === undefined ||
    Math.abs(target.counter.windowStartMs - desiredStartMs) <= REALIGN_TOLERANCE_MS;
  if (currentUsed === usedTokens && startMatches) return;
  try {
    const data = JSON.parse(readFileSync(target.file, "utf8")) as Record<string, unknown>;
    const current = parseCounter(data.__token_usage) ?? target.counter;
    const equivalent = core.quota.equivalentDesktopTokenCounter(
      current,
      usedTokens,
      desiredStartMs,
      windowHours,
    );
    const next = { ...data, __token_usage: equivalent };
    const tmp = `${target.file}.shipcat-tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    renameSync(tmp, target.file);
  } catch (error) {
    console.warn("[tokenlimit] 写入 Desktop 等效计数失败:", error);
  }
}

export class TokenLimitService {
  private readonly getOutcome: TokenLimitServiceOptions["getOutcome"];
  private readonly home?: string;

  constructor(options: TokenLimitServiceOptions) {
    this.getOutcome = options.getOutcome;
    if (options.home !== undefined) this.home = options.home;
  }

  /** 网关启动、额度刷新和设置保存时调用；异常只记录，不影响后续同步。 */
  async sync(): Promise<boolean> {
    try {
      return await this.syncUnsafe();
    } catch (error) {
      console.warn("[tokenlimit] 同步失败:", error);
      return false;
    }
  }

  private async syncUnsafe(): Promise<boolean> {
    const settings = loadSettings(this.home);
    const appliedId = core.profiles.meta({ ...(this.home === undefined ? {} : { home: this.home }) })
      .appliedId;
    if (appliedId === null) return false;

    if (!settings.tokenLimit.enabled) {
      return this.clearSafe(appliedId);
    }

    let profile: HarborProfile;
    try {
      profile = core.profiles.get(
        appliedId,
        this.home === undefined ? undefined : { home: this.home },
      );
    } catch {
      return false;
    }
    if (profile.mode === "readOnly") return false;

    // 直接跟随额度页的选择：保存的 id 失效时回落到第一个启用的额度配置。
    const record = this.resolveLimitProfile(settings);
    if (record === null || !record.profile.enabled) return this.clearSafe(appliedId);

    let outcome: QuotaQueryOutcome;
    try {
      outcome = await this.getOutcome(record.entry.id);
    } catch {
      return this.clearSafe(appliedId);
    }

    const spec = core.quota.computeTokenLimit({
      outcome,
      warningPercent: settings.tokenLimit.warningPercent,
    });
    if (spec === null) return this.clearSafe(appliedId);

    const usageFile = readDesktopTokenUsage(this.home);
    if (usageFile !== null) {
      writeEquivalentTokenUsage(usageFile, spec.usedTokens, spec.windowStartMs, spec.windowHours);
    }

    return this.setSafe(appliedId, {
      maxTokens: spec.maxTokens,
      windowHours: spec.windowHours,
      warningPercent: spec.warningPercent,
    });
  }

  /**
   * 解析要跟随的额度配置：额度页保存的 id 优先，失效时回落到第一个启用的。
   */
  private resolveLimitProfile(
    settings: ReturnType<typeof loadSettings>,
  ): { entry: core.limitProfiles.LimitProfileEntry; profile: core.limitProfiles.LimitProfile } | null {
    const opts = this.home === undefined ? undefined : { home: this.home };
    const saved = settings.quota.selectedLimitProfileId;
    if (saved !== null) {
      try {
        return core.limitProfiles.getById(saved, opts);
      } catch {
        /* 已删除的旧选择回落到默认 */
      }
    }
    for (const entry of core.limitProfiles.list(opts)) {
      try {
        const record = core.limitProfiles.getById(entry.id, opts);
        if (record.profile.enabled) return record;
      } catch {
        /* 跳过损坏档案 */
      }
    }
    return null;
  }

  /**
   * 保险解锁：先把计数清零，再移除限额配置。
   * Desktop 可能仍缓存旧 cap；只要它重读计数，0 / 旧 cap 就不会阻止发送。
   */
  private clearSafe(profileId: string): boolean {
    const usageFile = readDesktopTokenUsage(this.home);
    if (usageFile !== null) {
      // 清零时用 720h（Desktop 上限）做窗口校验，避免误判过期再移动起点。
      writeEquivalentTokenUsage(usageFile, 0, undefined, 720);
    }
    return this.setSafe(profileId, null);
  }

  private setSafe(
    profileId: string,
    spec: { maxTokens: number; windowHours: number; warningPercent: number } | null,
  ): boolean {
    try {
      return core.profiles.setTokenLimit(
        profileId,
        spec,
        this.home === undefined ? undefined : { home: this.home },
      );
    } catch (error) {
      console.warn("[tokenlimit] 写入限额字段失败:", error);
      return false;
    }
  }
}
