/** Electron 原生通知适配：额度规则与调度都在 LimitService/core，本层只负责展示。 */

import { app, Notification } from "electron";

import * as core from "../../../core/index.ts";
import type { LimitFreshEvent } from "./limit.ts";
import type { QuotaNotificationEvent } from "../../../core/quota/notifications.ts";

export type NotificationLanguage = "zh" | "en";

const WINDOW_LABELS: Record<string, { zh: string; en: string }> = {
  "5h": { zh: "5 小时额度", en: "5-hour quota" },
  "7d": { zh: "7 天额度", en: "7-day quota" },
  "30d": { zh: "30 天额度", en: "30-day quota" },
};

export class NotificationService {
  private language: NotificationLanguage;

  constructor(private readonly onOpen: (profileId: string) => void) {
    this.language = app.getLocale().toLowerCase().startsWith("zh") ? "zh" : "en";
  }

  setLanguage(language: NotificationLanguage): void {
    this.language = language;
  }

  private providerName(event: LimitFreshEvent): string {
    try {
      return (
        core.providers.list().find((provider) => provider.id === event.record.profile.providerId)
          ?.name ?? event.record.entry.name
      );
    } catch {
      return event.record.entry.name;
    }
  }

  private formatReset(resetAt: number): string {
    let timeZone: string | undefined;
    try {
      timeZone = core.usage.loadUsageConfig(core.usage.usageRoot()).timezone;
    } catch {
      timeZone = undefined;
    }
    return new Intl.DateTimeFormat(this.language === "zh" ? "zh-CN" : "en-GB", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      ...(timeZone === undefined ? {} : { timeZone }),
    }).format(resetAt);
  }

  private copy(
    event: QuotaNotificationEvent,
    name: string,
  ): { readonly title: string; readonly body: string } {
    const zh = this.language === "zh";
    const title = zh
      ? `${name} · 额度${event.severity === "warning" ? "警告" : "提醒"}`
      : `${name} · Quota ${event.severity === "warning" ? "warning" : "reminder"}`;
    const threshold = zh
      ? `阈值 ${event.threshold}${event.kind === "window" ? "%" : ""}`
      : `threshold ${event.threshold}${event.kind === "window" ? "%" : ""}`;
    if (event.kind === "balance") {
      const currency = event.currency === undefined || event.currency.length === 0 ? "" : ` ${event.currency}`;
      return {
        title,
        body: zh
          ? `余额 ${event.value}${currency}，已低于${threshold}。`
          : `Balance ${event.value}${currency}, below the ${threshold}.`,
      };
    }
    const label = WINDOW_LABELS[event.windowKey ?? "5h"]?.[this.language] ?? event.windowKey ?? "Quota";
    const reset =
      event.resetAt === undefined
        ? ""
        : zh
          ? ` 将于 ${this.formatReset(event.resetAt)} 重置。`
          : ` Resets at ${this.formatReset(event.resetAt)}.`;
    return {
      title,
      body: zh
        ? `${label}剩余 ${event.value.toFixed(1)}%，已低于${threshold}。${reset}`
        : `${label} remaining ${event.value.toFixed(1)}%, below the ${threshold}.${reset}`,
    };
  }

  /** 只处理新鲜查询；缓存命中不会进入这里。 */
  handleFresh(event: LimitFreshEvent): void {
    const settings = core.settings.loadSettings().notifications;
    if (!settings.enabled || !event.outcome.ok || event.outcome.result === undefined) return;
    if (!Notification.isSupported()) return;
    const previous = core.notifications.loadQuotaNotificationState();
    const evaluated = core.quota.evaluateQuotaNotifications(event.outcome, settings, previous);
    const name = this.providerName(event);
    for (const item of evaluated.events) {
      const copy = this.copy(item, name);
      const notification = new Notification(copy);
      notification.on("click", () => this.onOpen(item.profileId));
      notification.show();
    }
    // 无事件也要保存恢复/阈值变化，否则下次启动会沿用旧武装状态。
    core.notifications.saveQuotaNotificationState(evaluated.state);
  }

  /** 显式测试不经过阈值、调度或去重状态。 */
  sendTest(): void {
    if (!Notification.isSupported()) {
      throw new Error(
        this.language === "zh"
          ? "当前系统不支持通知，或 Shipcat 没有通知权限。请检查系统通知设置。"
          : "Notifications are unsupported or not permitted for Shipcat. Check the system notification settings.",
      );
    }
    const zh = this.language === "zh";
    new Notification({
      title: zh ? "Shipcat 通知测试" : "Shipcat notification test",
      body: zh
        ? "这是一条测试通知，不影响额度查询与提醒状态。"
        : "This test does not affect quota queries or reminder state.",
    }).show();
  }
}
