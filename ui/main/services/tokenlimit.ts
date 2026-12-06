/**
 * 自适应用量提醒：把供应商额度换算成 Desktop 本地 token 限额并注入当前档案。
 *
 * 规则（按供应商触发，不改档案，只看 5 小时窗口）：
 * - 遍历当前激活档案引用的每个供应商，取 5h 已用百分比最高且有数据的；
 * - 已用 ≥ 预警线：读 Desktop 自己的 token 计数器（cowork_account_settings.json
 *   的 `__token_usage`），cap = 计数 ÷ 使用率 × 1.05，使 Desktop 显示的百分比
 *   贴近供应商 5h 口径；
 * - 已用 < 预警线：注入极大上限（10 亿），显示≈0%、永不触顶，配置键保持存在
 *   以维持 2 分钟热刷新；
 * - 完全没有 5h 额度数据 → 移除注入字段（等同未配置）。
 *
 * 重置时刻对齐：windowHours 只接受整数小时，凑不出准确分钟，所以直接把
 * 供应商窗口起点（resetAt − 5h）写进计数器文件的 windowStartMs；Desktop 每次
 * 读设置都会重读该文件，无需重启。旧窗口已过期时计数一并归零。
 * 热刷新固定 2 分钟由生成器写入。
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
/** 起点偏差超过 1 分钟才重写文件，避免每 2 分钟的无谓写入。 */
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
 * 把计数器文件的窗口起点对齐到供应商窗口（保留文件里的其他字段，原子写入）。
 * 偏差在容忍范围内时不动。写失败只告警，不影响限额注入。
 */
export function writeAlignedTokenUsage(
  target: DesktopTokenUsageFile,
  desiredStartMs: number,
  windowHours: number,
): void {
  if (Math.abs(target.counter.windowStartMs - desiredStartMs) <= REALIGN_TOLERANCE_MS) return;
  try {
    const data = JSON.parse(readFileSync(target.file, "utf8")) as Record<string, unknown>;
    const current = parseCounter(data.__token_usage) ?? target.counter;
    const aligned = core.quota.alignDesktopTokenCounter(current, desiredStartMs, windowHours);
    const next = { ...data, __token_usage: aligned };
    const tmp = `${target.file}.shipcat-tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    renameSync(tmp, target.file);
  } catch (error) {
    console.warn("[tokenlimit] 对齐 Desktop 计数器窗口失败:", error);
  }
}

export class TokenLimitService {
  private readonly getOutcome: TokenLimitServiceOptions["getOutcome"];
  private readonly home?: string;

  constructor(options: TokenLimitServiceOptions) {
    this.getOutcome = options.getOutcome;
    if (options.home !== undefined) this.home = options.home;
  }

  /**
   * 检查并注入激活档案。全局开关关闭或无符合条件的供应商时移除字段。
   * 网关启动、额度刷新时调用；返回是否发生了配置变化。
   */
  async sync(): Promise<boolean> {
    const settings = loadSettings(this.home);
    const appliedId = core.profiles.meta({ ...(this.home === undefined ? {} : { home: this.home }) })
      .appliedId;
    if (appliedId === null) return false;

    if (!settings.tokenLimit.enabled) {
      return this.setSafe(appliedId, null);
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

    const providerIds = [
      ...new Set(
        profile.inferenceModels
          .map((model) => (model as { provider?: unknown }).provider)
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      ),
    ];

    // 按供应商检查：有启用的额度档案且有 5h 数据即参与，取 5h 已用最高的。
    // 是否达到预警线由 computeTokenLimit 内部判断（低于则给极大上限）。
    let best: { providerId: string; outcome: QuotaQueryOutcome; usedPercent: number } | null = null;
    for (const providerId of providerIds) {
      const record = core.limitProfiles.getByProvider(
        providerId,
        this.home === undefined ? undefined : { home: this.home },
      );
      if (record === null || !record.profile.enabled) continue;
      let outcome: QuotaQueryOutcome;
      try {
        outcome = await this.getOutcome(record.entry.id);
      } catch {
        continue;
      }
      const usedPercent = core.quota.fiveHourUsedPercent(outcome);
      if (usedPercent === null) continue;
      if (best === null || usedPercent > best.usedPercent) {
        best = { providerId, outcome, usedPercent };
      }
    }

    if (best === null) return this.setSafe(appliedId, null);

    const usageFile = readDesktopTokenUsage(this.home);
    const spec = core.quota.computeTokenLimit({
      outcome: best.outcome,
      desktopUsage:
        usageFile === null
          ? null
          : {
              used: usageFile.counter.inputTokens + usageFile.counter.outputTokens,
              windowStartMs: usageFile.counter.windowStartMs,
            },
      warningPercent: settings.tokenLimit.warningPercent,
    });

    // 精确对齐重置时刻：把供应商窗口起点写进 Desktop 计数器文件。
    if (spec !== null && spec.windowStartMs !== undefined && usageFile !== null) {
      writeAlignedTokenUsage(usageFile, spec.windowStartMs, spec.windowHours);
    }

    return this.setSafe(
      appliedId,
      spec === null
        ? null
        : {
            maxTokens: spec.maxTokens,
            windowHours: spec.windowHours,
            warningPercent: spec.warningPercent,
          },
    );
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
