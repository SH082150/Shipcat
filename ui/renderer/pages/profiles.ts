/**
 * 档案页：列表、详情与字段弹窗。
 *
 * 路由约定：#profiles 渲染列表，#profiles/:id 由宿主调用 renderDetail。
 * 样式由同目录 profiles.css 提供，需由宿主页面引入。
 */

import { escapeHtml } from "../components/html.ts";
import { iconSvg } from "../components/icons.ts";
import { DEMO_PROVIDERS } from "./providers.ts";
import type { Language } from "../components/i18n.ts";
import type { PageContext } from "./types.ts";

export type ProfileMode = "standard" | "readOnly" | "advanced";
export type GatewayAuthScheme = "x-api-key" | "bearer";
export type ModelTier = "haiku" | "sonnet" | "opus" | "fable" | "mythos";
export type MaxEffort = "low" | "medium" | "high" | "xhigh" | "max";

/** 模型条目的展示模型：键名贴近 core 的 ModelEntry / AdvancedModelEntry。 */
export interface ProfileModelDraft {
  readonly name: string;
  readonly labelOverride?: string;
  readonly descriptionOverride?: string;
  readonly provider?: string;
  readonly providerName?: string;
  readonly upstreamModel?: string;
  readonly fastUpstreamModel?: string;
  readonly supports1m?: boolean;
  readonly supportsFastMode?: boolean;
  readonly prefer1m?: boolean;
  readonly anthropicFamilyTier?: ModelTier;
  readonly isFamilyDefault?: boolean;
  readonly behavesAs?: string;
  readonly maxEffort?: MaxEffort;
}

/**
 * 单个配置档案的展示模型；name 对应 meta entries[].name，不另设配置名称。
 * 正式接线由主进程经进程间调用 core/index.ts，再映射到此结构；渲染器不直接读文件。
 */
export interface ProfileDraft {
  readonly id: string;
  readonly name: string;
  readonly mode: ProfileMode;
  readonly applied: boolean;
  readonly port?: number;
  readonly gatewayToken?: string;
  readonly gatewayAuthScheme?: GatewayAuthScheme;
  readonly models?: readonly ProfileModelDraft[];
  readonly claude?: Record<string, unknown>;
}

export interface ProviderOption {
  readonly id: string;
  readonly name: string;
}

export interface ProfilesDemo {
  readonly activeId: string | null;
  readonly gatewayEnabled: boolean;
  readonly profiles: readonly ProfileDraft[];
  /** 与 Claude Desktop 的配置不一致、需要同步的档案 id。 */
  readonly pendingSync?: readonly string[];
  /** 供应商下拉选项；缺省使用演示供应商。 */
  readonly providers?: readonly ProviderOption[];
}

const STANDARD_PROFILE: ProfileDraft = {
  id: "prf-standard",
  name: "Claude 官方直连",
  mode: "standard",
  applied: false,
  models: [
    {
      name: "claude-sonnet-main",
      labelOverride: "Sonnet 主力",
      providerName: "Anthropic 官方",
      anthropicFamilyTier: "sonnet",
      isFamilyDefault: true,
      supports1m: true,
      maxEffort: "high",
    },
    {
      name: "claude-haiku-fast",
      labelOverride: "Haiku 快速",
      providerName: "Anthropic 官方",
      anthropicFamilyTier: "haiku",
      maxEffort: "low",
    },
  ],
};

const ADVANCED_PROFILE: ProfileDraft = {
  id: "prf-gateway",
  name: "DeepSeek 网关",
  mode: "advanced",
  applied: true,
  port: 4318,
  gatewayToken: "harbor-demo-token",
  gatewayAuthScheme: "bearer",
  models: [
    {
      name: "claude-sonnet-gateway",
      labelOverride: "DeepSeek 主力",
      descriptionOverride: "DeepSeek · deepseek-chat · 1M",
      providerName: "DeepSeek",
      upstreamModel: "deepseek-chat",
      anthropicFamilyTier: "sonnet",
      isFamilyDefault: true,
      supports1m: true,
      prefer1m: true,
      behavesAs: "claude-sonnet-4-5",
      maxEffort: "max",
    },
    {
      name: "claude-opus-gateway",
      labelOverride: "DeepSeek 推理",
      providerName: "DeepSeek",
      upstreamModel: "deepseek-reasoner",
      anthropicFamilyTier: "opus",
      behavesAs: "claude-opus-4-1",
      maxEffort: "xhigh",
    },
  ],
};

const READONLY_PROFILE: ProfileDraft = {
  id: "prf-shared",
  name: "团队共享（只读）",
  mode: "readOnly",
  applied: false,
  models: [
    {
      name: "claude-team-sonnet",
      labelOverride: "团队 Sonnet",
      anthropicFamilyTier: "sonnet",
    },
    {
      name: "claude-team-opus",
      labelOverride: "团队 Opus",
      anthropicFamilyTier: "opus",
    },
  ],
};

const BACKUP_PROFILE: ProfileDraft = {
  id: "prf-qwen",
  name: "Qwen 备用网关",
  mode: "advanced",
  applied: false,
  port: 4319,
  gatewayToken: "harbor-demo-backup",
  gatewayAuthScheme: "x-api-key",
  models: [
    {
      name: "claude-qwen-main",
      labelOverride: "Qwen 主力",
      providerName: "通义千问",
      upstreamModel: "qwen3-max",
      anthropicFamilyTier: "sonnet",
      maxEffort: "high",
    },
  ],
};

export const demoProfiles: ProfilesDemo = {
  activeId: ADVANCED_PROFILE.id,
  gatewayEnabled: true,
  profiles: [STANDARD_PROFILE, ADVANCED_PROFILE, READONLY_PROFILE, BACKUP_PROFILE],
};

interface Copy {
  readonly title: string;
  readonly subtitle: string;
  readonly search: string;
  readonly closeSearch: string;
  readonly create: string;
  readonly activated: string;
  readonly notActivated: string;
  readonly statusReadOnly: string;
  readonly listName: string;
  readonly status: string;
  readonly openProfile: string;
  readonly type: string;
  readonly mode: string;
  readonly apply: string;
  readonly gateway: string;
  readonly gatewaySwitch: string;
  readonly running: string;
  readonly paused: string;
  readonly port: string;
  readonly gatewayToken: string;
  readonly authScheme: string;
  readonly authBearer: string;
  readonly authApiKey: string;
  readonly back: string;
  readonly addField: string;
  readonly basicInfo: string;
  readonly models: string;
  readonly addModel: string;
  readonly modelsEmpty: string;
  readonly save: string;
  readonly saveNote: string;
  readonly readOnlyNote: string;
  readonly fieldKeyPlaceholder: string;
  readonly fieldValuePlaceholder: string;
  readonly removeField: string;
  readonly notFoundTitle: string;
  readonly notFoundBody: string;
  readonly modelId: string;
  readonly labelOverride: string;
  readonly descriptionOverride: string;
  readonly provider: string;
  readonly upstreamModel: string;
  readonly fastUpstreamModel: string;
  readonly supports1m: string;
  readonly supportsFastMode: string;
  readonly familyTier: string;
  readonly familyDefault: string;
  readonly behavesAs: string;
  readonly maxEffort: string;
  readonly countSuffix: string;
  readonly createTitle: string;
  readonly createDescription: string;
  readonly createAction: string;
  readonly chooseProvider: string;
  readonly untitledModel: string;
  readonly removeModel: string;
  readonly claudeFields: string;
  readonly claudeEmpty: string;
  readonly deleteProfile: string;
  readonly namePlaceholder: string;
  readonly pendingSync: string;
  readonly modeLabels: Record<ProfileMode, string>;
}

const COPY: Record<Language, Copy> = {
  zh: {
    title: "档案",
    subtitle: "管理 Claude Desktop 的档案、模型映射与网关路由。",
    search: "搜索档案",
    closeSearch: "关闭搜索",
    create: "添加档案",
    activated: "已激活",
    notActivated: "未激活",
    statusReadOnly: "只读",
    listName: "名称",
    status: "状态",
    openProfile: "打开档案",
    type: "类型",
    mode: "模式",
    apply: "应用",
    gateway: "本地网关",
    gatewaySwitch: "网关开关",
    running: "运行中",
    paused: "已暂停",
    port: "端口",
    gatewayToken: "网关 Token",
    authScheme: "鉴权方案",
    authBearer: "Bearer Token",
    authApiKey: "API Key 请求头",
    back: "返回",
    addField: "添加项",
    basicInfo: "基本信息",
    models: "模型",
    addModel: "添加模型",
    modelsEmpty: "还没有模型",
    save: "保存修改",
    saveNote: "保存后立即生效，并同步到 Claude Desktop。",
    readOnlyNote: "只读档案 · 所有字段不可编辑",
    fieldKeyPlaceholder: "例如 modelCatalogUrl",
    fieldValuePlaceholder: "例如 300 或 https://…",
    removeField: "删除条目",
    notFoundTitle: "找不到这个档案",
    notFoundBody: "档案可能已被删除，或链接中的 ID 不正确。",
    modelId: "模型 ID",
    labelOverride: "显示名称",
    descriptionOverride: "描述",
    provider: "供应商",
    upstreamModel: "上游模型",
    fastUpstreamModel: "Fast 上游模型",
    supports1m: "支持 1M 上下文",
    supportsFastMode: "支持 Fast mode",
    familyTier: "模型档位",
    familyDefault: "档位默认项",
    behavesAs: "兼容模型",
    maxEffort: "思考强度上限",
    countSuffix: "项",
    createTitle: "添加档案",
    createDescription: "创建供 Claude Desktop 使用的档案。",
    createAction: "添加",
    chooseProvider: "选择供应商",
    untitledModel: "未命名模型",
    removeModel: "删除模型",
    claudeFields: "Claude 透传",
    claudeEmpty: "没有自定义透传字段。",
    deleteProfile: "删除档案",
    namePlaceholder: "例如 deepseek-gateway",
    pendingSync: "待同步",
    modeLabels: {
      standard: "标准直连",
      advanced: "网关路由",
      readOnly: "只读镜像",
    },
  },
  en: {
    title: "Profiles",
    subtitle: "Manage Claude Desktop profiles, model mappings, and gateway routes.",
    search: "Search profiles",
    closeSearch: "Close search",
    create: "Add profile",
    activated: "Active",
    notActivated: "Inactive",
    statusReadOnly: "Read only",
    listName: "Name",
    status: "Status",
    openProfile: "Open profile",
    type: "Type",
    mode: "Mode",
    apply: "Apply",
    gateway: "Local gateway",
    gatewaySwitch: "Gateway switch",
    running: "Running",
    paused: "Paused",
    port: "Port",
    gatewayToken: "Gateway token",
    authScheme: "Auth scheme",
    authBearer: "Bearer token",
    authApiKey: "API key header",
    back: "Back",
    addField: "Add field",
    basicInfo: "Details",
    models: "Models",
    addModel: "Add model",
    modelsEmpty: "No models yet",
    save: "Save changes",
    saveNote: "Takes effect immediately and syncs to Claude Desktop.",
    readOnlyNote: "Read-only profile · every field is disabled",
    fieldKeyPlaceholder: "e.g. modelCatalogUrl",
    fieldValuePlaceholder: "e.g. 300 or https://…",
    removeField: "Remove field",
    notFoundTitle: "Profile not found",
    notFoundBody: "It may have been removed, or the ID in the link is incorrect.",
    modelId: "Model ID",
    labelOverride: "Label override",
    descriptionOverride: "Description",
    provider: "Provider",
    upstreamModel: "Upstream model",
    fastUpstreamModel: "Fast upstream model",
    supports1m: "Supports 1M context",
    supportsFastMode: "Supports fast mode",
    familyTier: "Family tier",
    familyDefault: "Family default",
    behavesAs: "Behaves as",
    maxEffort: "Max effort",
    countSuffix: "items",
    createTitle: "Add profile",
    createDescription: "Create a configuration for Claude Desktop.",
    createAction: "Add",
    chooseProvider: "Choose a provider",
    untitledModel: "Untitled model",
    removeModel: "Remove model",
    claudeFields: "Claude passthrough",
    claudeEmpty: "No custom passthrough fields.",
    deleteProfile: "Delete profile",
    namePlaceholder: "e.g. deepseek-gateway",
    pendingSync: "Sync needed",
    modeLabels: {
      standard: "Direct",
      advanced: "Gateway",
      readOnly: "Read-only mirror",
    },
  },
};

const TIERS: readonly { value: string; label: string }[] = [
  { value: "", label: "—" },
  { value: "haiku", label: "haiku" },
  { value: "sonnet", label: "sonnet" },
  { value: "opus", label: "opus" },
  { value: "fable", label: "fable" },
  { value: "mythos", label: "mythos" },
];

const EFFORTS: readonly { value: string; label: string }[] = [
  { value: "", label: "—" },
  { value: "low", label: "low" },
  { value: "medium", label: "medium" },
  { value: "high", label: "high" },
  { value: "xhigh", label: "xhigh" },
  { value: "max", label: "max" },
];

function schemes(copy: Copy): readonly { value: string; label: string }[] {
  return [
    { value: "bearer", label: copy.authBearer },
    { value: "x-api-key", label: copy.authApiKey },
  ];
}

export function profileHref(id: string): string {
  return `#profiles/${encodeURIComponent(id)}`;
}

export function render(context: PageContext, data: ProfilesDemo = demoProfiles): string {
  const copy = COPY[context.language];
  const active = data.profiles.find((profile) => profile.id === data.activeId) ?? null;

  return `<article class="page page--profiles profiles-page" data-role="page-profiles">
    <header class="profiles-band profiles-head-band">
      <div class="profiles-gutter profiles-head">
        <div class="profiles-heading">
          <h1>${escapeHtml(copy.title)}</h1>
          <p class="profiles-subtitle">${escapeHtml(copy.subtitle)}</p>
        </div>
        <div class="profiles-actions">
          <div class="harbor-search profile-search" data-role="page-search" data-page-search data-open="false">
            <button type="button" class="harbor-search-toggle profile-search-toggle" data-action="search-profiles" aria-label="${escapeHtml(copy.search)}" title="${escapeHtml(copy.search)}">${iconSvg("search", "profile-search-icon")}</button>
            <div class="harbor-search-field profile-search-field">
              ${iconSvg("search", "profile-search-icon")}
              <input type="search" data-role="profile-search" placeholder="${escapeHtml(copy.search)}" aria-label="${escapeHtml(copy.search)}" autocomplete="off" spellcheck="false">
              <button type="button" class="harbor-search-close profile-search-close" data-action="search-toggle" aria-label="${escapeHtml(copy.closeSearch)}">${iconSvg("close", "profile-search-close-icon")}</button>
            </div>
          </div>
          <button type="button" class="harbor-button harbor-button--primary profile-button profile-button--primary" data-action="create-profile">${iconSvg("plus", "profile-button-icon")}<span>${escapeHtml(copy.create)}</span></button>
        </div>
      </div>
    </header>

    <section class="profiles-band profiles-active" data-role="active-profile"${active ? ` data-profile-id="${active.id}"` : ""}>
      <div class="profiles-gutter">
        ${active ? renderActiveHero(active, data.gatewayEnabled, copy) : `<p class="profiles-active-empty">${escapeHtml(copy.notActivated)}</p>`}
      </div>
    </section>

    <section class="profiles-band profiles-list" aria-label="${escapeHtml(copy.title)}">
      <div class="profile-list-head">
        <div class="profiles-gutter profile-grid">
          <span>${escapeHtml(copy.listName)}</span>
          <span>${escapeHtml(copy.type)}</span>
          <span>${escapeHtml(copy.status)}</span>
        </div>
      </div>
      <div class="profiles-rows profiles-gutter">
        ${data.profiles.map((profile) => renderRow(profile, copy, data.pendingSync)).join("")}
      </div>
    </section>

  </article>`;
}

export const PROFILE_CREATE_ID = "new";

function providerOptionsOf(providers?: readonly ProviderOption[]): readonly ProviderOption[] {
  return providers ?? DEMO_PROVIDERS.map((provider) => ({ id: provider.id, name: provider.name }));
}

function providerSelectRow(
  copy: Copy,
  providers: readonly ProviderOption[],
  value: string,
  disabled = false,
): string {
  const options = providers
    .map(
      (provider) =>
        `<option value="${escapeHtml(provider.id)}"${provider.id === value ? " selected" : ""}>${escapeHtml(provider.name)}</option>`,
    )
    .join("");
  return `<label class="profile-field-row">
    <span class="profiles-gutter profile-field-grid">
      <span class="profile-field-label">${escapeHtml(copy.provider)}</span>
      <select class="harbor-input profile-input profile-select" data-field="provider"${disabled ? " disabled" : ""}>
        <option value="">${escapeHtml(copy.chooseProvider)}</option>
        ${options}
      </select>
    </span>
  </label>`;
}

function renderCreateProfile(context: PageContext): string {
  const copy = COPY[context.language];
  return `<article class="page page--profiles profiles-page profile-detail profile-add-page" data-role="page-profile-add" data-mode="standard">
    <header class="profiles-band profile-detail-top">
      <div class="profiles-gutter profile-detail-top-inner">
        <a class="profile-back" href="#profiles" data-action="profiles-back">${iconSvg("back", "profile-back-icon")}<span>${escapeHtml(copy.back)}</span></a>
      </div>
    </header>

    <div class="profiles-band profile-detail-heading">
      <div class="profiles-gutter">
        <h1>${escapeHtml(copy.createTitle)}</h1>
        <p class="profile-create-lede">${escapeHtml(copy.createDescription)}</p>
      </div>
    </div>

    <section class="profiles-band profile-section" aria-labelledby="profile-create-basic">
      <div class="profiles-gutter">
        <div class="profile-section-head">
          <h2 id="profile-create-basic">${escapeHtml(copy.basicInfo)}</h2>
        </div>
      </div>
      <div class="profile-form">
        <label class="profile-field-row">
          <span class="profiles-gutter profile-field-grid">
            <span class="profile-field-label">${escapeHtml(copy.listName)}</span>
            <input class="harbor-input profile-input" type="text" data-field="name" placeholder="${escapeHtml(copy.namePlaceholder)}" autocomplete="off" spellcheck="false">
          </span>
        </label>
        <label class="profile-field-row">
          <span class="profiles-gutter profile-field-grid">
            <span class="profile-field-label">${escapeHtml(copy.mode)}</span>
            <select class="harbor-input profile-input profile-select" data-role="profile-mode">
              <option value="standard" selected>${escapeHtml(copy.modeLabels.standard)}</option>
              <option value="advanced">${escapeHtml(copy.modeLabels.advanced)}</option>
            </select>
          </span>
        </label>
        <div class="profile-add-advanced">
          ${fieldRow(copy.port, "port", "", false, "number")}
          ${fieldRow(copy.gatewayToken, "gatewayToken", "", false)}
          ${selectRow(copy.authScheme, "gatewayAuthScheme", "bearer", schemes(copy), false)}
        </div>
      </div>
    </section>

    <section class="profiles-band profile-section profile-section--models" aria-labelledby="profile-create-models">
      <div class="profiles-gutter">
        <div class="profile-section-head">
          <h2 id="profile-create-models">${escapeHtml(copy.models)}</h2>
          <div class="profile-section-tools">
            <span class="profile-count" data-role="profile-add-model-count">0 ${escapeHtml(copy.countSuffix)}</span>
            <button type="button" class="harbor-button harbor-button--ghost profile-button profile-button--ghost profile-section-action" data-action="add-profile-model">${iconSvg("plus", "profile-button-icon")}<span>${escapeHtml(copy.addModel)}</span></button>
          </div>
        </div>
      </div>
      <div class="profile-models">
        <div class="profile-add-model-list" data-role="profile-add-model-list"></div>
      </div>
    </section>

    <div class="profile-savebar profiles-band" data-role="savebar">
      <div class="profiles-gutter profile-savebar-inner">
        <span class="profile-savebar-note">${escapeHtml(copy.saveNote)}</span>
        <button type="button" class="harbor-button harbor-button--primary profile-button profile-button--primary profile-save" data-action="create-profile-submit">${escapeHtml(copy.createAction)}</button>
      </div>
    </div>
  </article>`;
}

/** 点击“添加模型”时插入的空白模型条目；传入 standard 时不渲染 advanced 容器。 */
export function renderAddModelEntry(
  index: number,
  language: Language,
  providers?: readonly ProviderOption[],
  mode?: ProfileMode,
): string {
  const copy = COPY[language];
  const options = providerOptionsOf(providers)
    .map(
      (provider) =>
        `<option value="${escapeHtml(provider.id)}">${escapeHtml(provider.name)}</option>`,
    )
    .join("");

  return `<details class="profile-model profile-add-model-entry" data-role="profile-add-model-entry" data-model-index="${index}" data-untitled="${escapeHtml(copy.untitledModel)}" open>
    <summary class="profile-model-summary">
      <span class="profiles-gutter profile-model-summary-inner">
        <span class="profile-model-name" data-role="model-summary-name">${escapeHtml(copy.untitledModel)}</span>
        <span class="profile-model-tier" data-role="model-summary-tier" hidden></span>
        <span class="profile-model-badge" data-role="model-summary-1m" hidden>1M</span>
        <span class="profile-model-provider" data-role="model-summary-provider"></span>
        <button type="button" class="profile-model-remove" data-action="remove-add-model" aria-label="${escapeHtml(copy.removeModel)}">
          ${iconSvg("trash", "profile-model-remove-icon")}
        </button>
      </span>
    </summary>
    <div class="profile-model-body">
      ${fieldRow(copy.modelId, "modelName", "", false)}
      ${fieldRow(copy.labelOverride, "labelOverride", "", false)}
      ${fieldRow(copy.descriptionOverride, "descriptionOverride", "", false)}
      <label class="profile-field-row">
        <span class="profiles-gutter profile-field-grid">
          <span class="profile-field-label">${escapeHtml(copy.provider)}</span>
          <select class="harbor-input profile-input profile-select" data-field="provider">
            <option value="">${escapeHtml(copy.chooseProvider)}</option>
            ${options}
          </select>
        </span>
      </label>
      ${switchRow(copy.supports1m, "supports1m", false, false)}
      ${switchRow(copy.supportsFastMode, "supportsFastMode", false, false)}
      ${selectRow(copy.familyTier, "anthropicFamilyTier", "", TIERS, false)}
      ${switchRow(copy.familyDefault, "isFamilyDefault", false, false)}
      ${fieldRow(copy.behavesAs, "behavesAs", "", false)}
      ${selectRow(copy.maxEffort, "maxEffort", "", EFFORTS, false)}
      ${mode === "standard" ? "" : `<div class="profile-add-advanced">
        ${fieldRow(copy.upstreamModel, "upstreamModel", "", false)}
        ${fieldRow(copy.fastUpstreamModel, "fastUpstreamModel", "", false)}
      </div>`}
    </div>
  </details>`;
}

/** 空白模型条目的空状态文案；渲染层与事件层共用同一份拷贝。 */
export function modelsEmptyText(language: Language): string {
  return COPY[language].modelsEmpty;
}

/** 透传区空状态文案；事件层删除最后一条草稿后用它恢复。 */
export function claudeEmptyText(language: Language): string {
  return COPY[language].claudeEmpty;
}

export function renderDetail(
  context: PageContext,
  id: string,
  data: ProfilesDemo = demoProfiles,
  providers?: readonly ProviderOption[],
): string {
  const copy = COPY[context.language];
  const providerOptions = providerOptionsOf(providers ?? data.providers);
  if (id === PROFILE_CREATE_ID) return renderCreateProfile(context);
  const profile = data.profiles.find((item) => item.id === id);
  if (!profile) return renderNotFound(copy, id);

  const readOnly = profile.mode === "readOnly";
  const models = profile.models ?? [];

  return `<article class="page page--profiles profiles-page profile-detail" data-role="page-profile-detail" data-profile-id="${profile.id}" data-mode="${profile.mode}">
    <header class="profiles-band profile-detail-top">
      <div class="profiles-gutter profile-detail-top-inner">
        <a class="profile-back" href="#profiles" data-action="profiles-back">${iconSvg("back", "profile-back-icon")}<span>${escapeHtml(copy.back)}</span></a>
      </div>
    </header>

    <div class="profiles-band profile-detail-heading">
      <div class="profiles-gutter">
        <h1>${escapeHtml(profile.name)}</h1>
        <div class="profile-detail-badges">
          ${typeTag(profile, copy)}
          ${statusPill(profile, copy)}
        </div>
      </div>
    </div>

    <section class="profiles-band profile-section" aria-labelledby="profile-basic-title">
      <div class="profiles-gutter">
        <div class="profile-section-head">
          <h2 id="profile-basic-title">${escapeHtml(copy.basicInfo)}</h2>
        </div>
      </div>
      <div class="profile-form">
        ${staticRow(copy.mode, "mode", modeLabel(copy, profile.mode))}
        ${profile.mode === "advanced" ? renderGatewayFields(profile, readOnly, copy) : ""}
      </div>
    </section>

    ${
      readOnly
        ? ""
        : `<section class="profiles-band profile-section" data-role="claude-section" aria-labelledby="profile-claude-title">
      <div class="profiles-gutter">
        <div class="profile-section-head">
          <h2 id="profile-claude-title">${escapeHtml(copy.claudeFields)}</h2>
          <div class="profile-section-tools">
            <span class="profile-count" data-role="profile-claude-count">${Object.keys(profile.claude ?? {}).length} ${escapeHtml(copy.countSuffix)}</span>
            <button type="button" class="harbor-button harbor-button--ghost profile-button profile-button--ghost profile-section-action" data-action="add-field">${iconSvg("plus", "profile-button-icon")}<span>${escapeHtml(copy.addField)}</span></button>
          </div>
        </div>
      </div>
      <div class="profiles-gutter profile-claude-list" data-role="profile-claude-list">
        ${
          Object.keys(profile.claude ?? {}).length === 0
            ? `<p class="profile-claude-empty">${escapeHtml(copy.claudeEmpty)}</p>`
            : Object.entries(profile.claude ?? {})
                .map(
                  ([key, value]) => `<div class="profile-claude-row" data-role="claude-field-row" data-claude-key="${escapeHtml(key)}">
                    <span class="profile-claude-key">${escapeHtml(key)}</span>
                    <span class="profile-claude-value">${escapeHtml(typeof value === "string" ? value : "（结构化内容）")}</span>
                    <button type="button" class="profile-model-remove" data-action="remove-claude-field" data-claude-key="${escapeHtml(key)}" aria-label="${escapeHtml(copy.removeField)}">${iconSvg("trash", "profile-model-remove-icon")}</button>
                  </div>`,
                )
                .join("")
        }
      </div>
    </section>`
    }

    <section class="profiles-band profile-section profile-section--models" aria-labelledby="profile-models-title">
      <div class="profiles-gutter">
        <div class="profile-section-head">
          <h2 id="profile-models-title">${escapeHtml(copy.models)}</h2>
          <div class="profile-section-tools">
            <span class="profile-count" data-role="profile-detail-model-count">${models.length} ${escapeHtml(copy.countSuffix)}</span>
            <button type="button" class="harbor-button harbor-button--ghost profile-button profile-button--ghost profile-section-action" data-action="add-model"${readOnly ? " disabled" : ""}>${iconSvg("plus", "profile-button-icon")}<span>${escapeHtml(copy.addModel)}</span></button>
          </div>
        </div>
      </div>
      <div class="profile-models">
        ${
          models.length > 0
            ? models.map((model, index) => renderModel(model, index, profile, readOnly, copy, providerOptions)).join("")
            : `<div class="profiles-gutter"><p class="profile-models-empty">${escapeHtml(copy.modelsEmpty)}</p></div>`
        }
      </div>
    </section>

    <div class="profile-savebar profiles-band" data-role="savebar">
      <div class="profiles-gutter profile-savebar-inner">
        ${
          readOnly
            ? `<span class="profile-savebar-note">${escapeHtml(copy.readOnlyNote)}</span>`
            : `<button type="button" class="harbor-button harbor-button--danger profile-button profile-button--danger-solid" data-action="delete-profile" data-profile-id="${profile.id}">${iconSvg("trash", "profile-button-icon")}<span>${escapeHtml(copy.deleteProfile)}</span></button>`
        }
        <button type="button" class="harbor-button harbor-button--primary profile-button profile-button--primary profile-save" data-action="save-profile"${readOnly ? " disabled" : ""}>${escapeHtml(copy.save)}</button>
      </div>
    </div>
  </article>`;
}

/** 编辑页“添加项”插入的草稿行：左项右值，保存时合并进 claude 块。 */
export function renderClaudeFieldEntry(language: Language): string {
  const copy = COPY[language];
  return `<div class="profile-claude-row profile-claude-row--draft" data-role="claude-field-entry">
    <input class="harbor-input profile-input profile-claude-input" type="text" data-field="claudeKey" placeholder="${escapeHtml(copy.fieldKeyPlaceholder)}" autocomplete="off" spellcheck="false">
    <input class="harbor-input profile-input profile-claude-input" type="text" data-field="claudeValue" placeholder="${escapeHtml(copy.fieldValuePlaceholder)}" autocomplete="off" spellcheck="false">
    <button type="button" class="profile-model-remove" data-action="remove-claude-draft" aria-label="${escapeHtml(copy.removeField)}">${iconSvg("trash", "profile-model-remove-icon")}</button>
  </div>`;
}

function typeTag(profile: ProfileDraft, copy: Copy): string {
  return `<span class="profile-type-tag profile-type-tag--${profile.mode}" data-type="${profile.mode}">${escapeHtml(copy.modeLabels[profile.mode])}</span>`;
}

function modeLabel(copy: Copy, mode: ProfileMode): string {
  return copy.modeLabels[mode];
}

function statusLabel(profile: ProfileDraft, copy: Copy): string {
  if (profile.mode === "readOnly") return copy.statusReadOnly;
  return profile.applied ? copy.activated : copy.notActivated;
}

function statusPill(profile: ProfileDraft, copy: Copy): string {
  const state = profile.mode === "readOnly" ? "readonly" : profile.applied ? "active" : "idle";
  const label = statusLabel(profile, copy);
  const visible = state === "active" ? "✓" : state === "idle" ? "—" : label;
  return `<span class="profile-status profile-status--${state}" data-status="${state}" aria-label="${escapeHtml(label)}">${escapeHtml(visible)}</span>`;
}

/**
 * 列表页“当前激活档案”卡片：名称 + 模式标签，高级配置附网关信息条，
 * 下方按行列出模型摘要（档位 / 1M / 供应商 → 上游模型 + 进入箭头）。
 */
function renderActiveHero(profile: ProfileDraft, gatewayEnabled: boolean, copy: Copy): string {
  const models = profile.models ?? [];
  const gatewayBar =
    profile.mode === "advanced"
      ? `<div class="profiles-hero-gateway">${renderGatewayBar(profile, gatewayEnabled, copy)}</div>`
      : "";

  const rows = models
    .map((model) => {
      const tier = model.anthropicFamilyTier
        ? `<span class="profile-model-tier">${escapeHtml(model.anthropicFamilyTier)}</span>`
        : "";
      const oneM = model.supports1m ? `<span class="profile-model-badge">1M</span>` : "";
      const route =
        profile.mode === "advanced" && model.upstreamModel
          ? `${model.providerName ?? ""} → ${model.upstreamModel}`
          : (model.providerName ?? "");
      return `<li class="profiles-hero-model">
        <span class="profiles-hero-model-lead">
          <span class="profiles-hero-model-name">${escapeHtml(model.name)}</span>${tier}${oneM}
        </span>
        <span class="profiles-hero-model-route">${escapeHtml(route)}</span>
      </li>`;
    })
    .join("");

  return `<div class="profiles-hero">
    <div class="profiles-hero-head">
      <a class="profiles-hero-name" href="${profileHref(profile.id)}" data-action="open-profile" data-profile-id="${escapeHtml(profile.id)}">${escapeHtml(profile.name)}</a>
      <span class="profiles-hero-tag">${escapeHtml(modeLabel(copy, profile.mode))}</span>
    </div>
    ${gatewayBar}
    ${models.length > 0 ? `<ul class="profiles-hero-models">${rows}</ul>` : ""}
  </div>`;
}

function renderGatewayBar(profile: ProfileDraft, enabled: boolean, copy: Copy): string {
  const scheme = profile.gatewayAuthScheme === "x-api-key" ? copy.authApiKey : copy.authBearer;
  return `<div class="profile-gateway" data-role="gateway-bar" data-profile-id="${escapeHtml(profile.id)}" data-gateway-enabled="${enabled ? "true" : "false"}">
    <span class="profile-gateway-label">${escapeHtml(copy.gateway)}</span>
    <span class="profile-gateway-status">${escapeHtml(enabled ? copy.running : copy.paused)}</span>
    <span class="profile-gateway-meta">${escapeHtml(copy.port)} ${profile.port ?? "—"} · ${escapeHtml(scheme)}</span>
    <label class="profile-switch">
      <input class="profile-switch-input" type="checkbox" data-role="gateway-switch" aria-label="${escapeHtml(copy.gatewaySwitch)}"${enabled ? " checked" : ""}>
      <span class="profile-switch-track" aria-hidden="true"></span>
    </label>
  </div>`;
}

function renderRow(profile: ProfileDraft, copy: Copy, pendingSync?: readonly string[]): string {
  const status = profile.applied
    ? statusPill(profile, copy)
    : profile.mode === "readOnly"
      ? `<span class="profile-status profile-status--readonly" data-status="readonly" aria-label="${escapeHtml(copy.statusReadOnly)}"></span>`
      : `<button type="button" class="profile-apply" data-action="apply-profile" data-profile-id="${profile.id}" aria-label="${escapeHtml(`${copy.apply}: ${profile.name}`)}">${escapeHtml(copy.apply)}</button>`;
  return `<div class="profile-row profile-grid" data-profile-id="${profile.id}" data-applied="${profile.applied ? "true" : "false"}">
    <a class="profile-row-open" href="${profileHref(profile.id)}" data-action="open-profile" data-profile-id="${profile.id}" aria-label="${escapeHtml(`${copy.openProfile}: ${profile.name}`)}">
      <span class="profile-row-name">${escapeHtml(profile.name)}</span>${pendingSync?.includes(profile.id) ? `<span class="profile-row-sync">${escapeHtml(copy.pendingSync)}</span>` : ""}
      <span class="profile-row-type">${typeTag(profile, copy)}</span>
    </a>
    <span class="profile-row-status">${status}</span>
  </div>`;
}

function fieldRow(
  label: string,
  field: string,
  value: unknown,
  disabled: boolean,
  type = "text",
): string {
  return `<label class="profile-field-row">
    <span class="profiles-gutter profile-field-grid">
      <span class="profile-field-label">${escapeHtml(label)}</span>
      <input class="harbor-input profile-input" type="${type}" data-field="${field}" value="${escapeHtml(value)}"${disabled ? " disabled" : ""}>
    </span>
  </label>`;
}

function staticRow(label: string, field: string, value: string): string {
  return `<div class="profile-field-row profile-field-row--static">
    <span class="profiles-gutter profile-field-grid">
      <span class="profile-field-label">${escapeHtml(label)}</span>
      <span class="profile-field-static" data-field="${field}">${escapeHtml(value)}</span>
    </span>
  </div>`;
}

function selectRow(
  label: string,
  field: string,
  value: string,
  options: readonly { readonly value: string; readonly label: string }[],
  disabled: boolean,
): string {
  const rendered = options
    .map(
      (option) =>
        `<option value="${escapeHtml(option.value)}"${option.value === value ? " selected" : ""}>${escapeHtml(option.label)}</option>`,
    )
    .join("");
  return `<label class="profile-field-row">
    <span class="profiles-gutter profile-field-grid">
      <span class="profile-field-label">${escapeHtml(label)}</span>
      <select class="harbor-input profile-input profile-select" data-field="${field}"${disabled ? " disabled" : ""}>${rendered}</select>
    </span>
  </label>`;
}

function switchRow(label: string, field: string, checked: boolean, disabled: boolean): string {
  return `<label class="profile-field-row profile-field-row--switch">
    <span class="profiles-gutter profile-field-grid">
      <span class="profile-field-label">${escapeHtml(label)}</span>
      <span class="profile-switch">
        <input class="profile-switch-input" type="checkbox" data-field="${field}"${checked ? " checked" : ""}${disabled ? " disabled" : ""}>
        <span class="profile-switch-track" aria-hidden="true"></span>
      </span>
    </span>
  </label>`;
}

function renderGatewayFields(profile: ProfileDraft, readOnly: boolean, copy: Copy): string {
  return `${fieldRow(copy.port, "port", profile.port ?? "", readOnly, "number")}
    ${fieldRow(copy.gatewayToken, "gatewayToken", profile.gatewayToken ?? "", readOnly)}
    ${selectRow(copy.authScheme, "gatewayAuthScheme", profile.gatewayAuthScheme ?? "bearer", schemes(copy), readOnly)}`;
}

function renderModel(
  model: ProfileModelDraft,
  index: number,
  profile: ProfileDraft,
  disabled: boolean,
  copy: Copy,
  providers: readonly ProviderOption[],
): string {
  const provider =
    profile.mode === "readOnly"
      ? ""
      : `<span class="profile-model-provider">${escapeHtml(model.providerName ?? "—")}${profile.mode === "advanced" && model.upstreamModel ? ` → ${escapeHtml(model.upstreamModel)}` : ""}</span>`;

  return `<details class="profile-model" data-role="model-item" data-model-index="${index}" data-original-name="${escapeHtml(model.name)}"${index === 0 ? " open" : ""}>
    <summary class="profile-model-summary">
      <span class="profiles-gutter profile-model-summary-inner">
        <span class="profile-model-name">${escapeHtml(model.name)}</span>
        ${model.anthropicFamilyTier ? `<span class="profile-model-tier">${escapeHtml(model.anthropicFamilyTier)}</span>` : ""}
        ${model.supports1m ? `<span class="profile-model-badge">1M</span>` : ""}
        ${provider}
        ${disabled ? "" : `<button type="button" class="profile-model-remove" data-action="remove-profile-model" aria-label="${escapeHtml(copy.removeModel)}">
          ${iconSvg("trash", "profile-model-remove-icon")}
        </button>`}
      </span>
    </summary>
    <div class="profile-model-body">
      ${fieldRow(copy.modelId, "modelName", model.name, disabled)}
      ${fieldRow(copy.labelOverride, "labelOverride", model.labelOverride ?? "", disabled)}
      ${fieldRow(copy.descriptionOverride, "descriptionOverride", model.descriptionOverride ?? "", disabled)}
      ${profile.mode !== "readOnly" ? providerSelectRow(copy, providers, model.provider ?? "", disabled) : ""}
      ${profile.mode === "advanced" ? fieldRow(copy.upstreamModel, "upstreamModel", model.upstreamModel ?? "", disabled) : ""}
      ${profile.mode === "advanced" ? fieldRow(copy.fastUpstreamModel, "fastUpstreamModel", model.fastUpstreamModel ?? "", disabled) : ""}
      ${switchRow(copy.supports1m, "supports1m", model.supports1m === true, disabled)}
      ${switchRow(copy.supportsFastMode, "supportsFastMode", model.supportsFastMode === true, disabled)}
      ${selectRow(copy.familyTier, "anthropicFamilyTier", model.anthropicFamilyTier ?? "", TIERS, disabled)}
      ${switchRow(copy.familyDefault, "isFamilyDefault", model.isFamilyDefault === true, disabled)}
      ${fieldRow(copy.behavesAs, "behavesAs", model.behavesAs ?? "", disabled)}
      ${selectRow(copy.maxEffort, "maxEffort", model.maxEffort ?? "", EFFORTS, disabled)}
    </div>
  </details>`;
}

function renderNotFound(copy: Copy, id: string): string {
  return `<article class="page page--profiles profiles-page profile-detail" data-role="page-profile-detail" data-profile-id="${escapeHtml(id)}">
    <header class="profiles-band profile-detail-top">
      <div class="profiles-gutter profile-detail-top-inner">
        <a class="profile-back" href="#profiles" data-action="profiles-back">${iconSvg("back", "profile-back-icon")}<span>${escapeHtml(copy.back)}</span></a>
      </div>
    </header>
    <section class="profiles-band profile-not-found" data-role="profile-not-found">
      <div class="profiles-gutter">
        <h1>${escapeHtml(copy.notFoundTitle)}</h1>
        <p>${escapeHtml(copy.notFoundBody)}</p>
        <a class="harbor-button harbor-button--primary profile-button profile-button--primary" href="#profiles">${escapeHtml(copy.back)}</a>
      </div>
    </section>
  </article>`;
}
