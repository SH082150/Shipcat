import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  clearQuotaNotificationProfile,
  loadQuotaNotificationState,
  saveQuotaNotificationState,
} from "../core/notifications/index.ts";
import {
  createQuotaNotificationState,
  evaluateQuotaNotifications,
  remainingPercentOf,
} from "../core/quota/notifications.ts";
import type { QuotaNotificationState } from "../core/quota/notifications.ts";
import type { QuotaQueryOutcome, QuotaQueryResult } from "../core/quota/script/types.ts";
import {
  defaultNotificationSettings,
  defaultSettings,
  normalizeSettings,
  saveSettings,
} from "../core/settings/index.ts";
import type { NotificationSettings } from "../core/settings/index.ts";

const RESET_AT = Date.UTC(2026, 10, 27, 12);

function notificationSettings(): NotificationSettings {
  return { ...defaultNotificationSettings(), enabled: true };
}

function outcome(result: QuotaQueryResult, fetchedAt = 1000): QuotaQueryOutcome {
  return { queryId: "profile-1", providerId: "provider-1", ok: true, fetchedAt, result };
}

function windowResult(remaining: number, resetAt?: number): QuotaQueryResult {
  return {
    windows: {
      "5h": {
        remaining,
        limit: 100,
        unit: "tokens",
        ...(resetAt === undefined ? {} : { resetAt }),
      },
    },
  };
}

function evaluate(
  result: QuotaQueryResult,
  state: QuotaNotificationState = createQuotaNotificationState(),
  settings: NotificationSettings = notificationSettings(),
) {
  return evaluateQuotaNotifications(outcome(result), settings, state);
}

test("剩余百分比：percent 与绝对单位沿用额度页口径，缺字段不猜值", () => {
  assert.equal(remainingPercentOf({ unit: "percent", remaining: 18 }), 18);
  assert.equal(remainingPercentOf({ unit: "percent", used: 82 }), 18);
  assert.equal(remainingPercentOf({ remaining: 20, limit: 100 }), 20);
  assert.equal(remainingPercentOf({ used: 80, limit: 100 }), 20);
  assert.equal(remainingPercentOf({ remaining: -5, limit: 100 }), 0);
  assert.equal(remainingPercentOf({ remaining: 120, limit: 100 }), 100);
  assert.equal(remainingPercentOf({ remaining: 20 }), null);
  assert.equal(remainingPercentOf({ remaining: 20, limit: 0 }), null);
  assert.equal(remainingPercentOf({ unit: "percent" }), null);
});

test("有 resetAt：首次越线、跨两级都发、同周期去重，新周期重新允许", () => {
  const first = evaluate(windowResult(8, RESET_AT));
  assert.deepEqual(first.events.map((event) => event.severity), ["reminder", "warning"]);
  assert.deepEqual(first.events.map((event) => event.value), [8, 8]);
  assert.equal(first.events[0]?.windowKey, "5h");
  assert.equal(first.events[0]?.resetAt, RESET_AT);

  const repeated = evaluate(windowResult(7, RESET_AT), first.state);
  assert.equal(repeated.events.length, 0);

  const recovered = evaluate(windowResult(100, RESET_AT), first.state);
  const sameCycle = evaluate(windowResult(5, RESET_AT), recovered.state);
  assert.equal(sameCycle.events.length, 0, "同一周期恢复后也不能重复提醒");

  const nextCycle = evaluate(windowResult(8, RESET_AT + 5 * 60 * 60 * 1000), repeated.state);
  assert.deepEqual(nextCycle.events.map((event) => event.severity), ["reminder", "warning"]);
});

test("无 resetAt：恢复某条阈值以上只重新武装该条规则", () => {
  const first = evaluate(windowResult(8));
  assert.deepEqual(first.events.map((event) => event.severity), ["reminder", "warning"]);
  assert.equal(evaluate(windowResult(7), first.state).events.length, 0);

  const warningRecovered = evaluate(windowResult(15), first.state);
  const warningAgain = evaluate(windowResult(8), warningRecovered.state);
  assert.deepEqual(warningAgain.events.map((event) => event.severity), ["warning"]);

  const bothRecovered = evaluate(windowResult(25), warningAgain.state);
  const bothAgain = evaluate(windowResult(8), bothRecovered.state);
  assert.deepEqual(bothAgain.events.map((event) => event.severity), ["reminder", "warning"]);
});

test("余额：两条独立阈值、首次低值提醒、恢复后再越线，币种只随结果展示", () => {
  const first = evaluate({ balance: { amount: 8, currency: "USD" } });
  assert.deepEqual(first.events.map((event) => event.severity), ["reminder", "warning"]);
  assert.deepEqual(first.events.map((event) => event.currency), ["USD", "USD"]);
  assert.equal(evaluate({ balance: { amount: 7, currency: "USD" } }, first.state).events.length, 0);

  const recovered = evaluate({ balance: { amount: 30, currency: "USD" } }, first.state);
  const anotherCurrency = evaluate(
    { balance: { amount: 8, currency: "CNY" } },
    recovered.state,
  );
  assert.equal(anotherCurrency.events.length, 2, "不换算币种，也不按币种分开静默");
  assert.ok(anotherCurrency.events.every((event) => event.currency === "CNY"));
});

test("失败、禁用、缺字段与总开关关闭都不产生通知或虚假状态", () => {
  const initial = createQuotaNotificationState();
  const failed: QuotaQueryOutcome = {
    queryId: "profile-1",
    providerId: "provider-1",
    ok: false,
    fetchedAt: 1,
    error: "offline",
  };
  assert.deepEqual(
    evaluateQuotaNotifications(failed, notificationSettings(), initial),
    { events: [], state: initial },
  );
  assert.deepEqual(evaluate({ windows: { "5h": { resetAt: RESET_AT } } }), {
    events: [],
    state: initial,
  });
  assert.deepEqual(evaluate(windowResult(5, RESET_AT), initial, defaultNotificationSettings()), {
    events: [],
    state: initial,
  });
});

test("阈值编辑与禁用不会被旧去重标记吞掉", () => {
  const first = evaluate(windowResult(15, RESET_AT));
  assert.deepEqual(first.events.map((event) => event.severity), ["reminder"]);
  const settings = notificationSettings();
  const edited: NotificationSettings = {
    ...settings,
    quota: {
      ...settings.quota,
      remainingPercent: { reminder: 30, warning: null },
    },
  };
  const second = evaluate(windowResult(15, RESET_AT), first.state, edited);
  assert.deepEqual(second.events.map((event) => [event.severity, event.threshold]), [["reminder", 30]]);

  const disabled: NotificationSettings = {
    ...edited,
    quota: { ...edited.quota, remainingPercent: { reminder: null, warning: null } },
  };
  const cleared = evaluate(windowResult(15, RESET_AT), second.state, disabled);
  assert.equal(cleared.events.length, 0);
  assert.equal(cleared.state.profiles["profile-1"]?.windows["5h"]?.rules.reminder.threshold, null);
  assert.equal(evaluate(windowResult(15, RESET_AT), cleared.state, edited).events.length, 1);
});

test("设置归一：默认关闭、可留空、非法警告对安全禁用，章节损坏互不影响", () => {
  const defaults = defaultSettings();
  assert.equal(defaults.notifications.enabled, false);
  assert.deepEqual(defaults.notifications.quota.remainingPercent, { reminder: 20, warning: 10 });

  const normalized = normalizeSettings({
    version: 1,
    usage: { sources: "broken" },
    notifications: {
      enabled: true,
      quota: {
        remainingPercent: { reminder: 20, warning: 20 },
        balance: { reminder: null, warning: -1 },
      },
    },
  });
  assert.equal(normalized.usage.sources[0]?.id, "claude-desktop");
  assert.equal(normalized.notifications.enabled, true);
  assert.deepEqual(normalized.notifications.quota.remainingPercent, { reminder: 20, warning: null });
  assert.deepEqual(normalized.notifications.quota.balance, { reminder: null, warning: 10 });

  const usageOnly = normalizeSettings({
    version: 1,
    usage: { sources: [] },
    notifications: { enabled: true, quota: { balance: { reminder: 50, warning: 5 } } },
  });
  assert.deepEqual(usageOnly.usage.sources, []);
  assert.equal(usageOnly.notifications.enabled, true);
  assert.deepEqual(usageOnly.notifications.quota.balance, { reminder: 50, warning: 5 });
});

test("通知状态：原子保存、重启恢复、损坏备份与配置删除清理", () => {
  const home = mkdtempSync(join(tmpdir(), "shipcat-notifications-"));
  try {
    const first = evaluate(windowResult(8, RESET_AT));
    saveQuotaNotificationState(first.state, { home });
    assert.deepEqual(loadQuotaNotificationState({ home }), first.state);
    assert.deepEqual(evaluate(windowResult(7, RESET_AT), loadQuotaNotificationState({ home })).events, []);

    const file = join(home, ".claudeharbor", "notifications", "quota-state.json");
    const persisted = readFileSync(file, "utf8");
    assert.doesNotMatch(persisted, /apiKey|script/);
    clearQuotaNotificationProfile("profile-1", { home });
    assert.deepEqual(loadQuotaNotificationState({ home }), createQuotaNotificationState());

    writeFileSync(file, "{ broken", "utf8");
    assert.deepEqual(loadQuotaNotificationState({ home }), createQuotaNotificationState());
    assert.ok(readdirSync(dirname(file)).some((name) => name.startsWith("quota-state.json.bak-")));
    saveQuotaNotificationState(first.state, { home });
    assert.equal(existsSync(file), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("保存其他设置时通知配置原样保留", () => {
  const home = mkdtempSync(join(tmpdir(), "shipcat-notification-settings-"));
  try {
    const settings = defaultSettings();
    const custom: typeof settings = {
      ...settings,
      notifications: {
        enabled: true,
        quota: { remainingPercent: { reminder: 35, warning: 5 }, balance: { reminder: 40, warning: 4 } },
      },
    };
    saveSettings(custom, home);
    const next = { ...custom, usage: { sources: [] } };
    saveSettings(next, home);
    assert.deepEqual(loadNotificationSettings(home), next.notifications);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

function loadNotificationSettings(home: string): NotificationSettings {
  return normalizeSettings(JSON.parse(readFileSync(join(home, ".claudeharbor", "settings.json"), "utf8"))).notifications;
}
