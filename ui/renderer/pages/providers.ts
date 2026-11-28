/**
 * 供应商列表与详情页。纯渲染：不读取 core、不发请求；默认展示演示数据，
 * 接入时通过 `render(context, { providers })` 与 `renderDetail(context, id, detail)` 注入。
 */

import { escapeHtml, iconSlot } from "../components/html.ts";
import { iconSvg } from "../components/icons.ts";
import type { LimitProfileDetailDto } from "../../shared/ipc.ts";
import type { PageContext } from "./types.ts";

export type ProviderAuthScheme = "x-api-key" | "bearer";

/** 列表行需要的最小数据：对齐 core Provider + _meta 的 id/name。 */
export interface ProviderView {
  readonly id: string;
  readonly name: string;
  readonly inferenceGatewayBaseUrl: string;
  readonly inferenceGatewayAuthScheme: ProviderAuthScheme;
}

/** 详情页额外携带明文密钥；由调用方注入，页面本身不持久化任何数据。 */
export interface ProviderDetail extends ProviderView {
  readonly inferenceGatewayApiKey: string;
  readonly inferenceGatewayHeaders?: Readonly<Record<string, string>>;
}

export interface ProvidersPageOptions {
  readonly providers?: readonly ProviderView[];
}

export const DEMO_PROVIDERS: readonly ProviderView[] = [
  {
    id: "deepseek",
    name: "DeepSeek",
    inferenceGatewayBaseUrl: "https://api.deepseek.com/anthropic",
    inferenceGatewayAuthScheme: "x-api-key",
  },
  {
    id: "kimi",
    name: "Kimi",
    inferenceGatewayBaseUrl: "https://api.moonshot.cn/anthropic",
    inferenceGatewayAuthScheme: "bearer",
  },
  {
    id: "glm",
    name: "GLM",
    inferenceGatewayBaseUrl: "https://open.bigmodel.cn/api/anthropic",
    inferenceGatewayAuthScheme: "x-api-key",
  },
];

interface LimitGuideText {
  readonly title: string;
  readonly intro: string;
  readonly entryTitle: string;
  readonly entryBody: string;
  readonly contextTitle: string;
  readonly contextBody: string;
  readonly fetchTitle: string;
  readonly fetchBody: string;
  readonly returnTitle: string;
  readonly returnBody: string;
  readonly flowTitle: string;
  readonly flowBody: string;
  readonly exampleTitle: string;
  readonly exampleBody: string;
}

interface ProvidersText {
  readonly search: string;
  readonly closeSearch: string;
  readonly listLabel: string;
  readonly back: string;
  readonly detailDescription: string;
  readonly sectionConnection: string;
  readonly nameLabel: string;
  readonly nameHint: string;
  readonly baseUrlLabel: string;
  readonly baseUrlHint: string;
  readonly apiKeyLabel: string;
  readonly apiKeyHint: string;
  readonly authLabel: string;
  readonly authHint: string;
  readonly schemeApiKey: string;
  readonly schemeBearer: string;
  readonly authApiKeyHeader: string;
  readonly authBearerToken: string;
  readonly headersTitle: string;
  readonly headersHint: string;
  readonly headerNamePlaceholder: string;
  readonly headerValuePlaceholder: string;
  readonly headerAdd: string;
  readonly headerRemove: string;
  readonly save: string;
  readonly createTitle: string;
  readonly createAction: string;
  readonly namePlaceholder: string;
  readonly delete: string;
  readonly notFoundTitle: string;
  readonly notFoundBody: string;
  readonly emptyTitle: string;
  readonly emptyBody: string;
  readonly limitTitle: string;
  readonly limitDescription: string;
  readonly limitNameLabel: string;
  readonly limitEnabled: string;
  readonly limitTimeoutLabel: string;
  readonly limitQueryIntervalLabel: string;
  readonly limitQueryIntervalHint: string;
  readonly limitMinutes: string;
  readonly limitScriptLabel: string;
  readonly limitScriptHint: string;
  readonly limitGuide: LimitGuideText;
  readonly limitTest: string;
  readonly limitSave: string;
  readonly limitDelete: string;
}

const EN_TEXT: ProvidersText = {
  search: "Search providers",
  closeSearch: "Close search",
  listLabel: "Provider list",
  back: "Providers",
  detailDescription:
    "Configure the address, key and authentication scheme the local gateway uses for this provider.",
  sectionConnection: "Connection",
  nameLabel: "Name",
  nameHint: "Shown when this provider is referenced from a profile.",
  baseUrlLabel: "Base URL",
  baseUrlHint: "An Anthropic-compatible endpoint. The gateway forwards requests here.",
  apiKeyLabel: "API key",
  apiKeyHint: "Stored on this machine only; the interface never reveals it.",
  authLabel: "Authentication",
  authHint: "Sets the header the gateway uses when sending the key upstream.",
  schemeApiKey: "API Key",
  schemeBearer: "Bearer",
  authApiKeyHeader: "API key header",
  authBearerToken: "Bearer token",
  headersTitle: "Custom request headers",
  headersHint:
    "Sent only to this provider. Use a fixed value, or {{sessionId}} for a stable per-conversation ID. For example, x-opencode-session = {{sessionId}}. Authentication and managed transport headers are not overridden.",
  headerNamePlaceholder: "Header name",
  headerValuePlaceholder: "Value or {{sessionId}}",
  headerAdd: "Add header",
  headerRemove: "Remove",
  save: "Save",
  createTitle: "Add provider",
  createAction: "Add",
  namePlaceholder: "e.g. deepseek",
  delete: "Delete provider",
  notFoundTitle: "Provider not found",
  notFoundBody: "It may have been deleted, or the link is no longer valid.",
  emptyTitle: "No providers yet",
  emptyBody: "Add a provider and it will appear here.",
  limitTitle: "Limit query",
  limitDescription:
    "Optional. Write a script to query this provider's quota. Shipcat ships no vendor templates and never stores keys in the script config.",
  limitNameLabel: "Name",
  limitEnabled: "Enabled",
  limitTimeoutLabel: "Timeout (ms)",
  limitQueryIntervalLabel: "Query frequency",
  limitQueryIntervalHint:
    "How often Shipcat runs this saved query in the background. The same interval controls cache freshness and notification checks. Test always runs immediately.",
  limitMinutes: "minutes",
  limitScriptLabel: "Script",
  limitScriptHint:
    "Use ctx.apiKey / ctx.baseUrl / ctx.fetch; return windows (5h / 7d / 30d) and/or balance.",
  limitGuide: {
    title: "Script writing guide",
    intro:
      "Shipcat supplies the provider credentials and a restricted HTTPS client. Your script calls the provider's own API, maps its response to the shape below, and returns it. No vendor template or API key is built into this form.",
    entryTitle: "1. Entry point",
    entryBody:
      "Define a global query(ctx) function. Return at least one recognized window or balance. Numeric readings must be finite, non-negative numbers; resetAt is Unix time in milliseconds, not seconds.",
    contextTitle: "2. Values available in ctx",
    contextBody:
      "apiKey is injected when the query runs and is never saved in this limit profile. baseUrl and providerId identify the current provider. now is this query's start time in Unix milliseconds.",
    fetchTitle: "3. Calling the provider with ctx.fetch",
    fetchBody:
      "Only HTTPS URLs and redirects are allowed. Responses are limited to 1 MiB. A non-2xx response still resolves, so check res.ok or res.status yourself. Note that text is a string property and json() is synchronous; this is not the browser Response API.",
    returnTitle: "4. Values returned to Shipcat",
    returnBody:
      "unit defaults to tokens. If one of used, limit or remaining is missing, Shipcat derives it when the other two are present. resetAt enables local usage for [resetAt - window duration, resetAt] and identifies the notification cycle; without it, only transition-based notifications are possible. For percentage notifications, percent windows use remaining (or 100 - used); other units use remaining / limit. Balance notifications compare balance.amount directly.",
    flowTitle: "5. Where the result goes",
    flowBody:
      "Test runs the unsaved editor contents once and displays the normalized result. It does not populate the cache or send notifications. After saving, scheduled query results feed the Limit page and the global notification rules. You do not call a Shipcat IPC endpoint from the script: return the object from query(ctx).",
    exampleTitle: "6. Complete generic example",
    exampleBody:
      "Replace /quota and the data.* field mappings with the provider's actual API. This example demonstrates the contract; it is not a vendor preset.",
  },
  limitTest: "Test",
  limitSave: "Save",
  limitDelete: "Delete query",
};

const ZH_TEXT: ProvidersText = {
  search: "搜索供应商",
  closeSearch: "关闭搜索",
  listLabel: "供应商列表",
  back: "供应商",
  detailDescription: "配置本地网关连接这家供应商时使用的地址、密钥与认证方式。",
  sectionConnection: "连接",
  nameLabel: "名称",
  nameHint: "在档案中引用这家供应商时显示的名字。",
  baseUrlLabel: "Base URL",
  baseUrlHint: "Anthropic 兼容端点，网关会把请求转发到这里。",
  apiKeyLabel: "API Key",
  apiKeyHint: "只保存在这台机器上；界面不会回显明文。",
  authLabel: "认证方式",
  authHint: "决定网关向上游发送密钥时使用的请求头。",
  schemeApiKey: "API Key",
  schemeBearer: "Bearer",
  authApiKeyHeader: "API Key 请求头",
  authBearerToken: "Bearer Token",
  headersTitle: "自定义请求头",
  headersHint:
    "只发送给当前供应商。可填写固定值，或用 {{sessionId}} 表示每个对话稳定的会话 ID，例如 x-opencode-session = {{sessionId}}。认证与传输托管头不会被覆盖。",
  headerNamePlaceholder: "Header 名",
  headerValuePlaceholder: "值或 {{sessionId}}",
  headerAdd: "添加 Header",
  headerRemove: "移除",
  save: "保存",
  createTitle: "添加供应商",
  createAction: "添加",
  namePlaceholder: "例如 deepseek",
  delete: "删除供应商",
  notFoundTitle: "找不到这家供应商",
  notFoundBody: "它可能已被删除，或链接已经失效。",
  emptyTitle: "还没有供应商",
  emptyBody: "添加一家供应商后，它会出现在这里。",
  limitTitle: "额度查询",
  limitDescription:
    "可选。写一段脚本查询这家供应商的额度；Shipcat 不内置供应商模板，也不会把密钥写进脚本配置。",
  limitNameLabel: "名称",
  limitEnabled: "启用",
  limitTimeoutLabel: "超时（毫秒）",
  limitQueryIntervalLabel: "查询频率",
  limitQueryIntervalHint:
    "Shipcat 按此周期在后台执行已保存的查询；同一周期也决定缓存有效期和通知检查时间。「测试」始终立即执行。",
  limitMinutes: "分钟",
  limitScriptLabel: "脚本",
  limitScriptHint:
    "可用 ctx.apiKey / ctx.baseUrl / ctx.fetch；返回 windows（5h / 7d / 30d）和/或 balance。",
  limitGuide: {
    title: "脚本编写指南",
    intro:
      "Shipcat 提供当前供应商的凭证和受限 HTTPS 客户端。脚本负责请求供应商自己的接口，把响应映射成下面的结构并返回。此表单不内置供应商模板，也不会保存 API Key。",
    entryTitle: "1. 入口函数",
    entryBody:
      "必须定义全局 query(ctx) 函数，至少返回一个受支持的窗口或余额。数值读数必须是有限、非负数字；resetAt 使用 Unix 毫秒时间戳，不是秒。",
    contextTitle: "2. ctx 中可用的值",
    contextBody:
      "apiKey 在查询时注入，不会保存到额度配置；baseUrl 和 providerId 来自当前供应商；now 是本次查询开始时的 Unix 毫秒时间戳。",
    fetchTitle: "3. 使用 ctx.fetch 请求供应商",
    fetchBody:
      "只允许 HTTPS 地址与 HTTPS 重定向，响应体上限 1 MiB。HTTP 非 2xx 也会正常返回，请自行检查 res.ok 或 res.status。注意 text 是字符串属性，json() 是同步方法；这里不是浏览器的 Response 接口。",
    returnTitle: "4. 返回给 Shipcat 的值",
    returnBody:
      "unit 缺省为 tokens。used、limit、remaining 缺其中一项时，Shipcat 会在另外两项齐全时自动推导。resetAt 会启用 [resetAt - 窗口时长, resetAt] 的本地用量统计，并标识通知周期；没有 resetAt 时，只能按跨越阈值的方式通知。比例通知中，percent 窗口使用 remaining（或 100 - used），其他单位使用 remaining / limit；余额通知直接比较 balance.amount。",
    flowTitle: "5. 数据发送到哪里",
    flowBody:
      "「测试」只执行当前未保存的脚本并显示归一化结果，不写缓存、不触发通知。保存后，定时查询结果会进入额度页和全局通知规则。脚本不需要调用 Shipcat 的 IPC 接口，只要从 query(ctx) 返回对象即可。",
    exampleTitle: "6. 完整通用示例",
    exampleBody:
      "请把 /quota 和 data.* 字段映射替换成供应商真实接口的内容。示例只演示契约，不是任何供应商的预设模板。",
  },
  limitTest: "测试",
  limitSave: "保存",
  limitDelete: "删除查询",
};

const TEXT: Record<PageContext["language"], ProvidersText> = {
  zh: ZH_TEXT,
  en: EN_TEXT,
};

function textFor(context: PageContext): ProvidersText {
  return TEXT[context.language] ?? EN_TEXT;
}

function renderRow(provider: ProviderView, strings: ProvidersText): string {
  const scheme =
    provider.inferenceGatewayAuthScheme === "bearer" ? strings.schemeBearer : strings.schemeApiKey;
  const id = escapeHtml(provider.id);
  return `<li class="pv-row" data-role="provider-row">
    <button type="button" class="pv-row-button" data-action="open-provider" data-provider-id="${id}">
      <span class="pv-row-copy">
        <span class="pv-row-name">${escapeHtml(provider.name)}</span>
        <span class="pv-row-url">${escapeHtml(provider.inferenceGatewayBaseUrl)}</span>
      </span>
      <span class="pv-row-scheme">${escapeHtml(scheme)}</span>
      ${iconSvg("chevron-right", "pv-icon pv-chevron")}
    </button>
  </li>`;
}

function renderEmpty(strings: ProvidersText): string {
  return `<section class="pv-empty" data-role="providers-empty">
    ${iconSlot("pv-icon pv-empty-icon")}
    <h2>${escapeHtml(strings.emptyTitle)}</h2>
    <p>${escapeHtml(strings.emptyBody)}</p>
  </section>`;
}

export function render(context: PageContext, options: ProvidersPageOptions = {}): string {
  const strings = textFor(context);
  const providers = options.providers ?? DEMO_PROVIDERS;
  const list =
    providers.length === 0
      ? renderEmpty(strings)
      : `<ul class="pv-list" data-role="provider-list" aria-label="${escapeHtml(strings.listLabel)}">${providers
          .map((provider) => renderRow(provider, strings))
          .join("")}</ul>`;

  return `<article class="page page--providers" data-role="page-providers">
    <header class="pv-head">
      <div class="pv-head-copy">
        <h1>${escapeHtml(context.t.t("providers.title"))}</h1>
        <p class="pv-lede">${escapeHtml(context.t.t("providers.description"))}</p>
      </div>
      <div class="pv-head-actions">
        <div class="harbor-search pv-search" data-role="page-search" data-page-search data-open="false">
          <button type="button" class="harbor-search-toggle pv-search-toggle" data-action="search-providers" aria-label="${escapeHtml(strings.search)}" title="${escapeHtml(strings.search)}">${iconSvg("search", "pv-icon pv-search-icon")}</button>
          <div class="harbor-search-field pv-search-field">
            ${iconSvg("search", "pv-icon pv-search-icon")}
            <input
              type="search"
              data-role="provider-search"
              placeholder="${escapeHtml(strings.search)}"
              aria-label="${escapeHtml(strings.search)}"
              autocomplete="off"
              spellcheck="false"
            />
            <button type="button" class="harbor-search-close pv-search-close" data-action="search-toggle" aria-label="${escapeHtml(strings.closeSearch)}">${iconSvg("close", "pv-icon pv-search-close-icon")}</button>
          </div>
        </div>
        <button type="button" class="harbor-button harbor-button--primary pv-button pv-button--primary" data-action="add-provider">
          ${iconSvg("plus", "pv-icon pv-add-icon")}<span>${escapeHtml(context.t.t("providers.add"))}</span>
        </button>
      </div>
    </header>

    <div class="pv-toolbar" aria-hidden="true"></div>

    ${list}
  </article>`;
}

function renderSchemeOption(
  value: ProviderAuthScheme,
  active: ProviderAuthScheme,
  strings: ProvidersText,
): string {
  const checked = value === active ? " checked" : "";
  const label = value === "bearer" ? strings.authBearerToken : strings.authApiKeyHeader;
  return `<label class="pv-scheme-option">
    <input
      type="radio"
      name="inferenceGatewayAuthScheme"
      value="${value}"
      data-auth-scheme="${value}"${checked}
    />
    <span>${escapeHtml(label)}</span>
  </label>`;
}

function renderMissing(id: string, strings: ProvidersText): string {
  return `<article class="page page--provider-detail" data-role="page-provider-detail" data-provider-id="${escapeHtml(id)}">
    <div class="pv-topbar">
      <button type="button" class="pv-back" data-page="providers">
        ${iconSvg("back", "pv-icon pv-back-icon")}<span>${escapeHtml(strings.back)}</span>
      </button>
    </div>

    <section class="pv-missing" data-role="provider-detail-missing">
      ${iconSlot("pv-icon pv-missing-icon")}
      <h1>${escapeHtml(strings.notFoundTitle)}</h1>
      <p>${escapeHtml(strings.notFoundBody)}</p>
    </section>
  </article>`;
}

/** 创建模式使用的虚拟 id：路由 #providers/new。 */
export const PROVIDER_CREATE_ID = "new";

const LIMIT_ENTRY_SNIPPET = `async function query(ctx) {
  // Call the provider, then return windows and/or balance.
}`;

const LIMIT_CONTEXT_SNIPPET = `ctx.apiKey      // string: current provider key, injected at runtime
ctx.baseUrl     // string: current provider base URL
ctx.providerId  // string: provider archive UUID
ctx.now         // number: query start time, Unix milliseconds
ctx.fetch       // restricted HTTPS request function`;

const LIMIT_FETCH_SNIPPET = `const res = await ctx.fetch(url, {
  method: "GET",                 // optional; GET by default
  headers: { "x-header": "..." }, // optional string map
  body: "...",                   // optional string body
  timeoutMs: 5000,               // optional request timeout
});

res.status;   // number
res.ok;       // boolean
res.headers;  // string map
res.url;      // final URL
res.text;     // string property, not text()
const data = res.json(); // synchronous; throws on invalid JSON`;

const LIMIT_RETURN_SNIPPET = `return {
  windows: {
    "5h": { // also "7d" and/or "30d"
      used: 0,          // optional number
      limit: 0,         // optional number
      remaining: 0,     // optional number
      resetAt: 0,       // optional Unix milliseconds
      unit: "tokens",   // tokens | requests | percent | currency
      note: "...",      // optional string
    },
  },
  balance: {
    amount: 0,          // required number
    currency: "CNY",   // string; no currency conversion
    note: "...",       // optional string
  },
};`;

const LIMIT_SCRIPT_EXAMPLE = `async function query(ctx) {
  const res = await ctx.fetch(ctx.baseUrl + "/quota", {
    headers: { Authorization: "Bearer " + ctx.apiKey },
    timeoutMs: 5000,
  });
  if (!res.ok) throw new Error("HTTP " + res.status);

  const data = res.json();
  return {
    windows: {
      "5h": {
        used: data.five_hour.used,
        limit: data.five_hour.limit,
        resetAt: data.five_hour.reset_at_ms,
        unit: "tokens",
      },
    },
    balance: {
      amount: data.balance.amount,
      currency: data.balance.currency,
    },
  };
}`;

function renderGuideSection(title: string, body: string, code?: string): string {
  return `<section class="pv-limit-guide-section">
    <h3>${escapeHtml(title)}</h3>
    <p>${escapeHtml(body)}</p>
    ${code === undefined ? "" : `<pre><code>${escapeHtml(code)}</code></pre>`}
  </section>`;
}

function renderLimitSection(
  context: PageContext,
  providerId: string,
  providerName: string,
  profile: LimitProfileDetailDto | null,
): string {
  const strings = textFor(context);
  const name = profile?.name ?? providerName;
  const script = profile?.script ?? "";
  const timeoutMs = profile?.timeoutMs ?? 8000;
  const queryIntervalMinutes = profile?.queryIntervalMinutes ?? 5;
  const enabled = profile?.enabled !== false;
  return `<section class="pv-form pv-limit" data-role="limit-profile-form" data-provider-id="${providerId}" data-limit-profile-id="${profile?.id ?? ""}">
      <h2 class="pv-form-title">${escapeHtml(strings.limitTitle)}</h2>
      <p class="pv-hint pv-limit-note">${escapeHtml(strings.limitDescription)}</p>

      <div class="pv-field">
        <label class="pv-field-label" for="pv-limit-name">${escapeHtml(strings.limitNameLabel)}</label>
        <div class="pv-field-body">
          <input class="harbor-input pv-input" id="pv-limit-name" data-role="limit-name" type="text" value="${escapeHtml(name)}" autocomplete="off" spellcheck="false" />
        </div>
      </div>

      <div class="pv-field">
        <span class="pv-field-label">${escapeHtml(strings.limitScriptLabel)}</span>
        <div class="pv-field-body">
          <textarea class="pv-textarea" data-role="limit-script" rows="10" spellcheck="false" placeholder="async function query(ctx) {&#10;  const res = await ctx.fetch(...);&#10;  return { windows: { &quot;5h&quot;: { used: 0, limit: 0 } } };&#10;}">${escapeHtml(script)}</textarea>
          <p class="pv-hint">${escapeHtml(strings.limitScriptHint)}</p>
        </div>
      </div>

      <details class="pv-limit-guide" data-role="limit-script-guide">
        <summary>${escapeHtml(strings.limitGuide.title)}</summary>
        <p class="pv-limit-guide-intro">${escapeHtml(strings.limitGuide.intro)}</p>
        ${renderGuideSection(strings.limitGuide.entryTitle, strings.limitGuide.entryBody, LIMIT_ENTRY_SNIPPET)}
        ${renderGuideSection(strings.limitGuide.contextTitle, strings.limitGuide.contextBody, LIMIT_CONTEXT_SNIPPET)}
        ${renderGuideSection(strings.limitGuide.fetchTitle, strings.limitGuide.fetchBody, LIMIT_FETCH_SNIPPET)}
        ${renderGuideSection(strings.limitGuide.returnTitle, strings.limitGuide.returnBody, LIMIT_RETURN_SNIPPET)}
        ${renderGuideSection(strings.limitGuide.flowTitle, strings.limitGuide.flowBody)}
        ${renderGuideSection(strings.limitGuide.exampleTitle, strings.limitGuide.exampleBody, LIMIT_SCRIPT_EXAMPLE)}
      </details>

      <div class="pv-field">
        <span class="pv-field-label">${escapeHtml(strings.limitEnabled)}</span>
        <div class="pv-field-body pv-limit-options">
          <label class="pv-check pv-check--compact">
            <input type="checkbox" data-role="limit-enabled"${enabled ? " checked" : ""} />
          </label>
          <label class="pv-limit-timeout">
            <span>${escapeHtml(strings.limitTimeoutLabel)}</span>
            <input class="harbor-input pv-input pv-input--short" data-role="limit-timeout" type="number" min="500" max="60000" step="500" value="${timeoutMs}" />
          </label>
        </div>
      </div>

      <div class="pv-field">
        <label class="pv-field-label" for="pv-limit-query-interval">${escapeHtml(strings.limitQueryIntervalLabel)}</label>
        <div class="pv-field-body">
          <label class="pv-limit-timeout" for="pv-limit-query-interval">
            <input class="harbor-input pv-input pv-input--short" id="pv-limit-query-interval" data-role="limit-query-interval" type="number" min="1" max="1440" step="1" value="${queryIntervalMinutes}" />
            <span>${escapeHtml(strings.limitMinutes)}</span>
          </label>
          <p class="pv-hint">${escapeHtml(strings.limitQueryIntervalHint)}</p>
        </div>
      </div>

      <div class="pv-limit-actions">
        <button type="button" class="harbor-button pv-button" data-action="test-limit-profile">${escapeHtml(strings.limitTest)}</button>
        <button type="button" class="harbor-button harbor-button--primary pv-button pv-button--primary" data-action="save-limit-profile">${escapeHtml(strings.limitSave)}</button>
        ${profile === null
          ? ""
          : `<button type="button" class="pv-danger pv-limit-delete" data-action="delete-limit-profile" data-limit-profile-id="${profile.id}">${escapeHtml(strings.limitDelete)}</button>`}
      </div>
      <p class="pv-limit-result" data-role="limit-result" hidden></p>
    </section>`;
}

function renderProviderHeaderRow(name: string, value: string, strings: ProvidersText): string {
  return `<div class="pv-header-row" data-role="provider-header-row">
    <input class="harbor-input pv-input" data-role="provider-header-name" type="text" value="${escapeHtml(name)}" placeholder="${escapeHtml(strings.headerNamePlaceholder)}" autocomplete="off" spellcheck="false" />
    <input class="harbor-input pv-input" data-role="provider-header-value" type="text" value="${escapeHtml(value)}" placeholder="${escapeHtml(strings.headerValuePlaceholder)}" autocomplete="off" spellcheck="false" />
    <button type="button" class="pv-header-remove" data-action="remove-provider-header" aria-label="${escapeHtml(strings.headerRemove)}">${escapeHtml(strings.headerRemove)}</button>
  </div>`;
}

export function renderDetail(
  context: PageContext,
  id: string,
  detail?: ProviderDetail | null,
  limitProfile?: LimitProfileDetailDto | null,
): string {
  const strings = textFor(context);
  const creating = id === PROVIDER_CREATE_ID;
  const provider = creating ? null : (detail ?? null);
  if (!creating && !provider) return renderMissing(id, strings);

  const scheme: ProviderAuthScheme =
    provider?.inferenceGatewayAuthScheme === "bearer" ? "bearer" : "x-api-key";
  const providerId = escapeHtml(creating ? PROVIDER_CREATE_ID : id);
  const title = creating ? strings.createTitle : (provider?.name ?? "");
  const saveLabel = creating ? strings.createAction : strings.save;
  const savedHeaders = Object.entries(provider?.inferenceGatewayHeaders ?? {});
  const headerEntries: Array<readonly [string, string]> =
    savedHeaders.length > 0 ? savedHeaders : [["", ""]];
  const headerRows = headerEntries
    .map(([name, value]) => renderProviderHeaderRow(name, value, strings))
    .join("");

  return `<article class="page page--provider-detail${creating ? " page--provider-add" : ""}" data-role="${creating ? "page-provider-add" : "page-provider-detail"}" data-provider-id="${providerId}">
    <div class="pv-topbar">
      <button type="button" class="pv-back" data-page="providers">
        ${iconSvg("back", "pv-icon pv-back-icon")}<span>${escapeHtml(strings.back)}</span>
      </button>
      ${creating ? "" : `<button type="button" class="pv-danger" data-action="delete-provider" data-provider-id="${providerId}">
        ${iconSvg("trash", "pv-icon pv-trash-icon")}<span>${escapeHtml(strings.delete)}</span>
      </button>`}
    </div>

    <header class="pv-detail-head">
      <h1>${escapeHtml(title)}</h1>
      <p class="pv-lede">${escapeHtml(strings.detailDescription)}</p>
    </header>

    <section class="pv-form" data-role="provider-form" data-provider-id="${providerId}" aria-label="${escapeHtml(strings.sectionConnection)}">
      <h2 class="pv-form-title">${escapeHtml(strings.sectionConnection)}</h2>

      <div class="pv-field">
        <label class="pv-field-label" for="pv-provider-name">${escapeHtml(strings.nameLabel)}</label>
        <div class="pv-field-body">
          <input
            class="harbor-input pv-input"
            id="pv-provider-name"
            name="name"
            type="text"
            value="${escapeHtml(provider?.name ?? "")}"
            placeholder="${escapeHtml(strings.namePlaceholder)}"
            autocomplete="off"
            spellcheck="false"
          />
          <p class="pv-hint">${escapeHtml(strings.nameHint)}</p>
        </div>
      </div>

      <div class="pv-field">
        <label class="pv-field-label" for="pv-provider-base-url">${escapeHtml(strings.baseUrlLabel)}</label>
        <div class="pv-field-body">
          <input
            class="harbor-input pv-input pv-input--url"
            id="pv-provider-base-url"
            name="inferenceGatewayBaseUrl"
            type="url"
            inputmode="url"
            value="${escapeHtml(provider?.inferenceGatewayBaseUrl ?? "")}"
            placeholder="https://api.example.com/anthropic"
            autocomplete="off"
            spellcheck="false"
          />
          <p class="pv-hint">${escapeHtml(strings.baseUrlHint)}</p>
        </div>
      </div>

      <div class="pv-field">
        <label class="pv-field-label" for="pv-provider-api-key">${escapeHtml(strings.apiKeyLabel)}</label>
        <div class="pv-field-body">
          <input
            class="harbor-input pv-input"
            id="pv-provider-api-key"
            name="inferenceGatewayApiKey"
            type="password"
            value="${escapeHtml(provider?.inferenceGatewayApiKey ?? "")}"
            autocomplete="new-password"
            spellcheck="false"
          />
          <p class="pv-hint">${escapeHtml(strings.apiKeyHint)}</p>
        </div>
      </div>

      <div class="pv-field">
        <span class="pv-field-label" id="pv-auth-label">${escapeHtml(strings.authLabel)}</span>
        <div class="pv-field-body">
          <div class="pv-scheme" role="radiogroup" aria-labelledby="pv-auth-label">
            ${renderSchemeOption("x-api-key", scheme, strings)}
            ${renderSchemeOption("bearer", scheme, strings)}
          </div>
          <p class="pv-hint">${escapeHtml(strings.authHint)}</p>
        </div>
      </div>

      <div class="pv-field">
        <span class="pv-field-label">${escapeHtml(strings.headersTitle)}</span>
        <div class="pv-field-body">
          <div class="pv-headers" data-role="provider-headers">${headerRows}</div>
          <button type="button" class="harbor-button pv-button pv-header-add" data-action="add-provider-header">${escapeHtml(strings.headerAdd)}</button>
          <p class="pv-hint">${escapeHtml(strings.headersHint)}</p>
        </div>
      </div>
    </section>

    ${creating ? "" : renderLimitSection(context, providerId, provider?.name ?? "", limitProfile ?? null)}

    <div class="pv-savebar" data-role="provider-savebar">
      <button type="button" class="harbor-button harbor-button--primary pv-button pv-button--primary" data-action="${creating ? "create-provider" : "save-provider"}" data-provider-id="${providerId}">
        <span>${escapeHtml(saveLabel)}</span>
      </button>
    </div>
  </article>`;
}
