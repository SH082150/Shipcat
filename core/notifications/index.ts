/** 系统通知运行状态；只存去重标记与阈值，不含密钥或脚本。 */

import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { dirname } from "node:path";

import { atomicWriteJson, NORMAL_MODE } from "../archive/fs/index.ts";
import { harborPaths } from "../archive/paths/index.ts";
import {
  createQuotaNotificationState,
  normalizeQuotaNotificationState,
  removeQuotaNotificationProfile,
} from "../quota/notifications.ts";
import type { QuotaNotificationState } from "../quota/notifications.ts";

export interface NotificationStateOptions {
  readonly home?: string;
}

function stateFile(opts?: NotificationStateOptions): string {
  return harborPaths(opts?.home).quotaNotificationState;
}

export function loadQuotaNotificationState(
  opts?: NotificationStateOptions,
): QuotaNotificationState {
  const file = stateFile(opts);
  if (!existsSync(file)) return createQuotaNotificationState();
  try {
    return normalizeQuotaNotificationState(JSON.parse(readFileSync(file, "utf8")) as unknown);
  } catch {
    // 状态损坏不影响查询；保留备份便于排查，再以空状态重新开始。
    try {
      renameSync(file, `${file}.bak-${Date.now()}`);
    } catch {
      // 备份失败时仍返回空状态，下一次保存会原子替换损坏文件。
    }
    return createQuotaNotificationState();
  }
}

export function saveQuotaNotificationState(
  state: QuotaNotificationState,
  opts?: NotificationStateOptions,
): QuotaNotificationState {
  const normalized = normalizeQuotaNotificationState(state);
  const file = stateFile(opts);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  atomicWriteJson(file, normalized, NORMAL_MODE);
  return normalized;
}

export function clearQuotaNotificationProfile(
  profileId: string,
  opts?: NotificationStateOptions,
): void {
  const state = loadQuotaNotificationState(opts);
  if (state.profiles[profileId] === undefined) return;
  saveQuotaNotificationState(removeQuotaNotificationProfile(state, profileId), opts);
}
