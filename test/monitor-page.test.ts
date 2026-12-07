/**
 * Monitor 页结构测试：只锁可观察骨架（标题、汇总卡、11 列表头、弹窗、空态）。
 * 行为在 ui-state/style 之外由主进程与手动验证覆盖。
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { createTranslator } from "../ui/renderer/components/i18n.ts";
import { renderMonitorPage } from "../ui/renderer/pages/monitor.ts";

const context = (language: "zh" | "en") => ({
  t: createTranslator(language),
  language,
  clientInfo: { platform: "darwin", hostname: "test", username: "t" },
});

test("Monitor 页：标题、三张汇总卡与 11 列表头", () => {
  const html = renderMonitorPage(context("zh"));
  assert.match(html, /page--monitor/);
  assert.match(html, /<h1>额度<\/h1>/);
  assert.match(html, /滚动窗口/);
  assert.match(html, /data-monitor-limit/);
  assert.match(html, /data-monitor-limit-select/);
  assert.equal((html.match(/class="monitor-card"/g) ?? []).length, 3);
  const headers = html.match(/<div class="monitor-head">([\s\S]*?)<\/div>/)?.[1] ?? "";
  assert.equal((headers.match(/<span[\s>]/g) ?? []).length, 11);
  for (const label of ["时间", "类型", "模块", "供应商", "模型", "新增输入", "缓存读取", "输出", "工具调用", "本轮命中率", "状态"]) {
    assert.ok(headers.includes(label), `缺少表头 ${label}`);
  }
});

test("Monitor 页：分栏、搜索、分页、弹窗与空态占位都在", () => {
  const html = renderMonitorPage(context("en"));
  for (const value of ["all", "chat", "cowork", "code"]) {
    assert.ok(html.includes(`data-monitor-tab="${value}"`), `缺少分栏 ${value}`);
  }
  assert.match(html, /data-monitor-search/);
  assert.match(html, /data-monitor-query/);
  const eventsHead = html.match(/<div class="monitor-section-head">([\s\S]*?)<\/nav>/)?.[1] ?? "";
  assert.match(eventsHead, /<h2 class="monitor-section-title">Records<\/h2>/);
  assert.match(eventsHead, /class="harbor-segmented monitor-tabs"/);
  assert.match(html, /data-monitor-action="prev"/);
  assert.match(html, /data-monitor-action="next"/);
  assert.match(html, /data-monitor-dialog/);
  assert.match(html, /data-monitor-empty/);
  assert.match(html, /No records yet/);
});

test("Monitor 页：官方字段不拼进未转义文本", () => {
  const html = renderMonitorPage(context("zh"));
  assert.equal(html.includes("<script"), false);
  assert.equal(html.includes("innerHTML"), false);
});

test("额度窗口：Desktop 风格三层布局，轨道样式唯一", () => {
  const view = readFileSync(new URL("../ui/renderer/pages/monitor-view.ts", import.meta.url), "utf8");
  const css = readFileSync(new URL("../ui/renderer/pages/monitor.css", import.meta.url), "utf8");
  const head = view.indexOf("row.append(head)");
  const track = view.indexOf("row.append(track)", head);
  const usage = view.indexOf("row.append(usage)", track);
  assert.ok(head >= 0 && track > head && usage > track);
  assert.ok(view.indexOf('"limit-window-reset"') < view.indexOf("row.append(head)"));
  assert.equal(view.includes("limit-window-identity"), false);
  assert.match(view, /"limit-window-provider",\s*t\.t\("monitor\.limit\.providerNote"/);
  assert.match(css, /\.limit-window-head \{[\s\S]*?justify-content: space-between;/);
  assert.match(css, /\.limit-window-usage \{[\s\S]*?justify-content: space-between;/);
  assert.equal(css.includes("@container (min-width: 36rem)"), false);
  assert.equal((css.match(/\.page--monitor \.limit-track \{/g) ?? []).length, 1);
  assert.match(css, /\.limit-track \{[\s\S]*?height: 8px;[\s\S]*?border-radius: 999px;/);
  assert.match(css, /background: var\(--harbor-accent\);/);
  assert.match(css, /background: var\(--harbor-accent-soft\);/);
  assert.match(view, /max\(\$\{clamped\.toFixed\(1\)\}%, 8px\)/);
  assert.equal(view.includes("fill.style.width"), false);
  assert.equal(css.includes(".limit-track-fill::after"), false);
});
