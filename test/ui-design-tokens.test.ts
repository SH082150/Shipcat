import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) => readFileSync(new URL(`../ui/renderer/${path}`, import.meta.url), "utf8");

test("全局表面使用官方 neutral gray，accent 与 Meter 令牌一致", () => {
  const css = read("styles.css");
  assert.match(css, /--harbor-bg:\s*#f9f9f9/);
  assert.match(css, /--harbor-sidebar:\s*#f6f6f6/);
  assert.match(css, /--harbor-text-secondary:\s*#515151/);
  assert.match(css, /--harbor-accent:\s*#2370cd/);
  assert.match(css, /--harbor-accent-track:\s*#257de0/);
  assert.match(css, /--harbor-ease:\s*cubic-bezier\(0\.165, 0\.84, 0\.44, 1\)/);
});

test("共享控件在页面样式前加载，并覆盖焦点与减弱动效", () => {
  const html = read("index.html");
  assert.ok(html.indexOf("controls.css") > html.indexOf("styles.css"));
  assert.ok(html.indexOf("controls.css") < html.indexOf("pages/overview.css"));
  const css = read("controls.css");
  for (const selector of [".harbor-button", ".harbor-icon-button", ".harbor-input", ".harbor-search", ".harbor-segmented"]) {
    assert.ok(css.includes(selector), `缺少 ${selector}`);
  }
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.match(css, /0 0 0 3px var\(--harbor-focus\)/);
});
