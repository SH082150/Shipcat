/**
 * 剩余百分比口径：额度页、token 限额换算共用。
 *
 * unit 为 percent 时直接取 remaining / 100−used；其余按 remaining/limit 计算。
 * 无法可靠计算时返回 null。
 */

import type { QuotaWindowReading } from "./script/types.ts";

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
