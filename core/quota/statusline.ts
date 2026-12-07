/**
 * Desktop 状态栏文案：把额度视图渲染成一行文本，原子写入状态文件。
 *
 * Desktop 的 sessionStatusLine 程序只读状态文件第一行；所有格式化逻辑
 * 都在这里（可测试），安装到 /opt 的脚本永远不用变。查不到额度时写空
 * 文件，状态行自动消失，不展示过期数据。
 */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { atomicWriteText, NORMAL_MODE } from "../archive/fs/index.ts";
import { harborPaths } from "../archive/paths/index.ts";
import type { PlatformOptions } from "../platform/index.ts";
import { remainingPercentOf } from "./remaining.ts";
import type { QuotaWindowReading } from "./script/types.ts";

/** 渲染输入：结构类型，LimitView 与脚本直接输出都满足。 */
export interface StatusLineWindow {
  readonly key: string;
  readonly remote: QuotaWindowReading;
}

export interface StatusLineView {
  readonly ok: boolean;
  readonly windows: readonly StatusLineWindow[];
}

/** Desktop 状态行上限 200 字符，留 1 字符余量。 */
export const STATUS_LINE_MAX_CHARS = 199;

/** 状态栏程序的安装路径（root 拥有，Desktop 的安全要求）；写进档案透传块。 */
export const STATUS_LINE_COMMAND = "/opt/shipcat/bin/status-line";

const ESC = "\u001b";
const COLOR_RESET = `${ESC}[0m`;
/** Desktop 只认 31-36 / 91-96；其余颜色显示为灰。 */
const COLOR_BY_LEVEL = { ok: 32, reminder: 33, warning: 31 } as const;

type Level = keyof typeof COLOR_BY_LEVEL;

/** 状态行变色阈值（剩余百分比）。 */
export interface StatusLineThresholds {
  readonly reminder: number | null;
  readonly warning: number | null;
}


function levelOf(remainingPercent: number, thresholds: StatusLineThresholds): Level {
  if (thresholds.warning !== null && remainingPercent <= thresholds.warning) return "warning";
  if (thresholds.reminder !== null && remainingPercent <= thresholds.reminder) return "reminder";
  return "ok";
}

/** 窗口 key 的短标签：状态行用紧凑格式，原样展示 key。 */
const WINDOW_LABEL: Record<string, string> = { "5h": "5h", "7d": "7d", "30d": "30d" };

/**
 * 默认格式：`5h 96% · 7d 53%`（剩余百分比，整数）；颜色跟最差窗口。
 * 没有任何可计算的窗口时返回空串（不显示状态行）。
 */
export function renderStatusLine(
  view: StatusLineView,
  thresholds: StatusLineThresholds,
): string {
  if (!view.ok) return "";
  const parts: { text: string; remaining: number }[] = [];
  for (const window of view.windows) {
    const remaining = remainingPercentOf(window.remote);
    if (remaining === null) continue;
    const label = WINDOW_LABEL[window.key] ?? window.key;
    parts.push({ text: `${label} ${Math.round(remaining)}%`, remaining });
  }
  if (parts.length === 0) return "";

  const worst = Math.min(...parts.map((part) => part.remaining));
  const color = COLOR_BY_LEVEL[levelOf(worst, thresholds)];
  const line = `${ESC}[${color}m${parts.map((part) => part.text).join(" · ")}${COLOR_RESET}`;
  return line.length > STATUS_LINE_MAX_CHARS ? line.slice(0, STATUS_LINE_MAX_CHARS) : line;
}

/** 写状态文件：text 为空串时写空文件（Desktop 读不到第一行就不显示）。 */
export function writeStatusLineFile(text: string, home?: string, opts?: PlatformOptions): void {
  const file = harborPaths(home, opts).statusLineFile;
  mkdirSync(dirname(file), { recursive: true });
  atomicWriteText(file, text.length === 0 ? "" : `${text}\n`, NORMAL_MODE);
}
