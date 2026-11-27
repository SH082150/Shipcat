/**
 * 主进程额度查询服务：统一缓存、在途请求与后台频率。
 *
 * IPC 和调度器共用 execute；脚本测试不经过这里。通知只订阅新鲜完成且
 * 未被后续配置变更淘汰的结果，缓存命中不会重复评估。
 */

import * as core from "../../../core/index.ts";
import type { QuotaQueryOutcome } from "../../../core/quota/script/types.ts";

export type LimitProfileRecord = ReturnType<typeof core.limitProfiles.getById>;

export interface LimitFreshEvent {
  readonly record: LimitProfileRecord;
  readonly outcome: QuotaQueryOutcome;
}

export interface LimitServiceOptions {
  readonly list?: typeof core.limitProfiles.list;
  readonly get?: typeof core.limitProfiles.getById;
  readonly execute?: (record: LimitProfileRecord) => Promise<QuotaQueryOutcome>;
  readonly now?: () => number;
  readonly schedule?: (callback: () => void, delayMs: number) => unknown;
  readonly unschedule?: (timer: unknown) => void;
  readonly onFresh?: (event: LimitFreshEvent) => void;
  readonly onChanged?: (profileId: string) => void;
}

interface ScheduleEntry {
  nextAt: number;
  intervalMinutes: number;
  running: boolean;
  rerunImmediately: boolean;
}

interface InflightEntry {
  readonly promise: Promise<QuotaQueryOutcome>;
  readonly globalGeneration: number;
  readonly profileGeneration: number;
}

const MINUTE_MS = 60_000;

export class LimitService {
  private readonly list: NonNullable<LimitServiceOptions["list"]>;
  private readonly load: NonNullable<LimitServiceOptions["get"]>;
  private readonly execute: NonNullable<LimitServiceOptions["execute"]>;
  private readonly now: () => number;
  private readonly scheduleTimer: NonNullable<LimitServiceOptions["schedule"]>;
  private readonly unscheduleTimer: NonNullable<LimitServiceOptions["unschedule"]>;
  private readonly onFresh?: (event: LimitFreshEvent) => void;
  private readonly onChanged?: (profileId: string) => void;

  private readonly cache = new Map<string, { at: number; outcome: QuotaQueryOutcome }>();
  private readonly inflight = new Map<string, InflightEntry>();
  private readonly schedules = new Map<string, ScheduleEntry>();
  private readonly profileGenerations = new Map<string, number>();
  private globalGeneration = 0;
  private timer: unknown = null;
  private running = false;
  private disposed = false;

  constructor(options: LimitServiceOptions = {}) {
    this.list = options.list ?? core.limitProfiles.list;
    this.load = options.get ?? core.limitProfiles.getById;
    this.execute =
      options.execute ??
      ((record) =>
        core.quota.script.queryProfileQuota({
          id: record.entry.id,
          providerId: record.profile.providerId,
          script: record.profile.script,
          timeoutMs: record.profile.timeoutMs,
          enabled: record.profile.enabled,
        }));
    this.now = options.now ?? Date.now;
    this.scheduleTimer =
      options.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    this.unscheduleTimer =
      options.unschedule ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
    this.onFresh = options.onFresh;
    this.onChanged = options.onChanged;
  }

  start(): void {
    if (this.disposed || this.running) return;
    this.running = true;
    this.syncSchedules();
  }

  private profileGeneration(profileId: string): number {
    return this.profileGenerations.get(profileId) ?? 0;
  }

  private syncSchedules(): void {
    if (!this.running || this.disposed) return;
    const found = new Set<string>();
    for (const entry of this.list()) {
      try {
        const record = this.load(entry.id);
        if (!record.profile.enabled) continue;
        found.add(entry.id);
        const intervalMinutes = record.profile.queryIntervalMinutes;
        const existing = this.schedules.get(entry.id);
        if (existing === undefined) {
          this.schedules.set(entry.id, {
            nextAt: this.now(),
            intervalMinutes,
            running: false,
            rerunImmediately: false,
          });
        } else if (existing.intervalMinutes !== intervalMinutes) {
          existing.intervalMinutes = intervalMinutes;
          existing.nextAt = this.now();
          if (existing.running) existing.rerunImmediately = true;
        }
      } catch (error) {
        console.warn(`[limit] 跳过失效额度配置 ${entry.id}:`, error);
      }
    }
    for (const id of this.schedules.keys()) {
      if (!found.has(id)) this.schedules.delete(id);
    }
    this.armTimer();
  }

  private armTimer(): void {
    if (this.timer !== null) {
      this.unscheduleTimer(this.timer);
      this.timer = null;
    }
    if (!this.running || this.disposed) return;
    const due = [...this.schedules.values()]
      .filter((entry) => !entry.running)
      .map((entry) => entry.nextAt)
      .filter(Number.isFinite);
    if (due.length === 0) return;
    const delay = Math.max(0, Math.min(...due) - this.now());
    this.timer = this.scheduleTimer(() => {
      this.timer = null;
      this.tick();
    }, delay);
  }

  private tick(): void {
    if (!this.running || this.disposed) return;
    const now = this.now();
    for (const [id, entry] of this.schedules) {
      if (!entry.running && entry.nextAt <= now) void this.runScheduled(id, entry);
    }
    this.armTimer();
  }

  private async runScheduled(id: string, entry: ScheduleEntry): Promise<void> {
    entry.running = true;
    entry.rerunImmediately = false;
    this.armTimer();
    try {
      // 到期任务必须查询；若相同配置的请求已在途，get 会共享它。
      await this.get(id, true);
    } catch (error) {
      console.warn(`[limit] 定时查询 ${id} 失败:`, error);
    } finally {
      if (this.schedules.get(id) === entry) {
        entry.running = false;
        entry.nextAt = entry.rerunImmediately
          ? this.now()
          : this.now() + entry.intervalMinutes * MINUTE_MS;
        entry.rerunImmediately = false;
        this.armTimer();
      }
    }
  }

  async get(profileId: string, force = false): Promise<QuotaQueryOutcome> {
    const record = this.load(profileId);
    const cached = this.cache.get(profileId);
    const maxAge = record.profile.queryIntervalMinutes * MINUTE_MS;
    if (!force && cached !== undefined && this.now() - cached.at < maxAge) {
      return cached.outcome;
    }

    const globalGeneration = this.globalGeneration;
    const profileGeneration = this.profileGeneration(profileId);
    const existing = this.inflight.get(profileId);
    if (
      existing !== undefined &&
      existing.globalGeneration === globalGeneration &&
      existing.profileGeneration === profileGeneration
    ) {
      return existing.promise;
    }

    const pending = this.execute(record).then((outcome) => {
      if (
        this.disposed ||
        this.globalGeneration !== globalGeneration ||
        this.profileGeneration(profileId) !== profileGeneration
      ) {
        return outcome;
      }
      this.cache.set(profileId, { at: this.now(), outcome });
      try {
        this.onFresh?.({ record, outcome });
      } catch (error) {
        console.error(`[limit] 通知评估失败 ${profileId}:`, error);
      }
      try {
        this.onChanged?.(profileId);
      } catch (error) {
        console.warn(`[limit] 推送查询结果失败 ${profileId}:`, error);
      }
      return outcome;
    });
    const entry: InflightEntry = {
      promise: pending,
      globalGeneration,
      profileGeneration,
    };
    this.inflight.set(profileId, entry);
    try {
      return await pending;
    } finally {
      if (this.inflight.get(profileId) === entry) this.inflight.delete(profileId);
    }
  }

  /** 配置或供应商变更：旧请求可结束，但不能写缓存或触发通知。 */
  invalidate(profileId?: string): void {
    if (profileId === undefined) {
      this.globalGeneration += 1;
      this.cache.clear();
      for (const entry of this.schedules.values()) {
        entry.nextAt = this.now();
        if (entry.running) entry.rerunImmediately = true;
      }
    } else {
      this.profileGenerations.set(profileId, this.profileGeneration(profileId) + 1);
      this.cache.delete(profileId);
      const entry = this.schedules.get(profileId);
      if (entry !== undefined) {
        entry.nextAt = this.now();
        if (entry.running) entry.rerunImmediately = true;
      }
    }
    this.syncSchedules();
  }

  remove(profileId: string): void {
    this.profileGenerations.set(profileId, this.profileGeneration(profileId) + 1);
    this.cache.delete(profileId);
    this.schedules.delete(profileId);
    this.armTimer();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.running = false;
    this.globalGeneration += 1;
    if (this.timer !== null) this.unscheduleTimer(this.timer);
    this.timer = null;
    this.cache.clear();
    this.schedules.clear();
  }
}
