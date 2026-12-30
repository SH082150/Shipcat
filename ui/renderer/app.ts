/**
 * 渲染器入口：唯一拥有 DOM 的模块。
 *
 * - 标题栏（drag region）里放侧栏开关，按钮自身 no-drag；
 * - 侧栏状态交给 state/sidebar.ts，这里只把 pointer 事件与订阅接上；
 * - 路由由 state/navigation.ts 解析：`#providers/:id` 与 `#profiles/:id`
 *   走页面模块的 renderDetail，回到列表仍用 data-page；
 * - 容器状态只写 data-view-*（viewPage/viewDetail/viewSearch/…），与事件委托的
 *   data-page、data-usage-range 等动作属性严格分离，点击容器空白不会触发导航；
 * - 页面只输出字符串，通用动作统一走事件委托；
 * - 账户菜单、齿轮与页面设置入口统一派发 window 的 open-settings 事件，
 *   由本文件挂载 settings/settings.ts 的弹窗，避免各组件直接耦合设置层。
 */

import { createSidebar } from "./state/sidebar.ts";
import {
  isDetailPage,
  navigate,
  parseRoute,
  routeHash,
  sameRoute,
} from "./state/navigation.ts";
import type { PageId, Route } from "./state/navigation.ts";
import { createTheme } from "./state/theme.ts";
import type { ResolvedTheme, ThemePreference } from "./state/theme.ts";

import { createTranslator, isLanguage, LANGUAGE_STORAGE_KEY } from "./components/i18n.ts";
import type { Language, Translator } from "./components/i18n.ts";
import { iconSvg } from "./components/icons.ts";
import { PAGE_TITLE_KEYS } from "./components/navigation.ts";
import { renderSidebar } from "./components/sidebar.ts";
import { pickGreeting } from "./greeting.ts";
import {
  catForTime,
  makeClip,
  mascotSource,
  mascotStillSource,
  msUntilNextHour,
  pickClickAction,
} from "./components/mascot.ts";
import type { GreetingWeather } from "./greeting.ts";
import {
  autoModeApi,
  gatewayApi,
  limitProfilesApi,
  overviewApi,
  profilesApi,
  providersApi,
  syncApi,
  usageApi,
  tokenLimitApi,
} from "./api/core.ts";
import { createSyncModal } from "./sync/sync-modal.ts";
import type { SyncDecisions, SyncPlan } from "../../core/sync/index.ts";
import type {
  AutoModeSettingsDto,
  ModelEntry as ModelEntryDto,
  ModelInput,
  ProfileDetail as ProfileDetailDto,
  ProfileSummary,
  ProviderDetail as ProviderDetailDto,
  ProviderSummary,
} from "../shared/ipc.ts";
import { createLanguageModal } from "./components/language-modal.ts";
import { createConfirmDialog } from "./components/confirm-dialog.ts";
import type { ConfirmDialogOptions } from "./components/confirm-dialog.ts";
import { showFloatingNotice } from "./components/floating-notice.ts";
import { trapFocus } from "./components/focus-trap.ts";
import {
  persistUserAvatar,
  persistUserName,
  readUserIdentity,
} from "./state/user-identity.ts";
import {
  OPEN_SETTINGS_EVENT,
  dispatchOpenSettings,
  normalizeClientInfo,
  normalizeOpenSettingsDetail,
  normalizeSettingsSection,
} from "./components/events.ts";
import type { ClientInfo, OpenSettingsDetail } from "./components/events.ts";
import {
  ACTION_SELECTOR,
  isShellContainer,
  resolvePageExport,
} from "./components/ui-actions.ts";

import { render as renderOverview } from "./pages/overview.ts";
import { PROVIDER_CREATE_ID, render as renderProviders } from "./pages/providers.ts";
import * as providersModule from "./pages/providers.ts";
import {
  PROFILE_CREATE_ID,
  claudeEmptyText,
  modelsEmptyText,
  render as renderProfiles,
  renderAddModelEntry,
  renderClaudeFieldEntry,
} from "./pages/profiles.ts";
import type {
  ProfileDraft,
  ProfileModelDraft,
  ProfilesDemo,
  ProviderOption,
} from "./pages/profiles.ts";
import * as profilesModule from "./pages/profiles.ts";
import {
  DEFAULT_USAGE_STATE,
  render as renderUsage,
  updateUsageDaily,
  updateUsageHeatmap,
  updateUsageOverall,
  updateUsageView,
} from "./pages/usage.ts";
import { renderMonitorPage } from "./pages/monitor.ts";
import { mountMonitorView, unmountMonitorView } from "./pages/monitor-view.ts";
import type { UsageViewState } from "./pages/usage.ts";
import type { TokenLimitSettingsDto, UsageViewDto, UsageViewQuery } from "../shared/ipc.ts";
import type { PageContext } from "./pages/types.ts";

import { createSettingsModal } from "./settings/settings.ts";
import { collectAutoModeModelCandidates } from "../../lab/automode/settings-panel.ts";
import type { SettingsTheme, UsageSourceOption } from "./settings/settings.ts";

interface ClaudeHarborBridge {
  getUsername?(): string;
  getTheme?(): Promise<unknown>;
  setTheme?(mode: ThemePreference): Promise<unknown>;
  onThemeChange?(callback: (theme: ResolvedTheme) => void): (() => void) | void;
  clientInfo?: ClientInfo;
  getClientInfo?(): ClientInfo | Promise<ClientInfo>;
  openSettings?(detail: OpenSettingsDetail): void;
  pickAvatarFile?(): Promise<string | null>;
  getWeather?(): Promise<GreetingWeather | null>;
  system?: {
    get?(): Promise<{ launchAtLogin?: boolean; backgroundOnClose?: boolean; hideDock?: boolean }>;
    setLaunchAtLogin?(value: boolean): Promise<boolean>;
    setBackgroundOnClose?(value: boolean): Promise<boolean>;
    setHideDock?(value: boolean): Promise<boolean>;
  };
  usage?: {
    getSources?(): Promise<{ ok: boolean; value?: UsageSourceOption[]; error?: { message?: string } }>;
    saveSources?(
      sources: readonly UsageSourceOption[],
    ): Promise<{ ok: boolean; value?: UsageSourceOption[]; error?: { message?: string } }>;
    getConfig?(): Promise<{
      ok: boolean;
      value?: { timezone: string; syncIntervalMinutes: number };
      error?: { message?: string };
    }>;
    saveConfig?(config: {
      timezone: string;
      syncIntervalMinutes: number;
    }): Promise<{
      ok: boolean;
      value?: { timezone: string; syncIntervalMinutes: number };
      error?: { message?: string };
    }>;
  };
  dialog?: {
    pickDirectory?(): Promise<{ ok: boolean; value?: string | null; error?: { message?: string } }>;
  };
}

declare global {
  interface Window {
    claudeHarbor?: ClaudeHarborBridge;
  }
}

interface DetailRenderer {
  (context: PageContext, id: string, detail?: unknown, providers?: unknown): unknown;
}

/**
 * 页面模块的详情/弹窗/热力图扩展是可选的：页面未提供时，路由回落到列表，
 * 通用动作安静 no-op，shell 不会白屏。
 */
const DETAIL_RENDERERS: Readonly<Partial<Record<PageId, DetailRenderer | null>>> = {
  providers: resolvePageExport<DetailRenderer>(providersModule, "renderDetail"),
  profiles: resolvePageExport<DetailRenderer>(profilesModule, "renderDetail"),
};

const root = document.querySelector<HTMLElement>("#app");
if (!root) throw new Error("Shipcat renderer root #app is missing");

root.innerHTML = `<div class="app-shell" data-sidebar="collapsed">
  <header class="titlebar" data-drag-region data-role="titlebar"></header>
  <button
    type="button"
    class="sidebar-toggle"
    data-action="toggle-sidebar"
    aria-controls="app-sidebar"
    aria-expanded="false"
    aria-pressed="false"
    aria-label="Toggle sidebar"
  >${iconSvg("sidebar", "toggle-icon")}</button>
  <div class="sidebar-slot" id="sidebar-slot"></div>
  <main class="workspace" id="workspace"></main>
</div>`;

function must<T>(value: T | null, label: string): T {
  if (value === null) throw new Error(`Shipcat renderer is missing ${label}`);
  return value;
}

const shell = must(root.querySelector<HTMLElement>(".app-shell"), ".app-shell");
const sidebarSlot = must(root.querySelector<HTMLElement>("#sidebar-slot"), "#sidebar-slot");
const workspace = must(root.querySelector<HTMLElement>("#workspace"), "#workspace");
const toggleButton = must(
  root.querySelector<HTMLButtonElement>(".sidebar-toggle"),
  ".sidebar-toggle",
);

// 标题栏按钮直接绑定，避免悬浮层/拖拽区或事件委托的命中问题。
toggleButton.addEventListener("click", (event) => {
  event.stopPropagation();
  menuOpen = false;
  sidebar.toggle();
  renderSidebarView();
  syncChrome();
});

/** 事件委托作用于 #app，但 shell 容器本身只是布局节点，不是动作目标。 */
const SHELL_CONTAINERS = [root, shell, sidebarSlot, workspace] as const;

const bridge = window.claudeHarbor;
const sidebar = createSidebar();
const theme = createTheme();

let route: Route = parseRoute(window.location.hash);
let page: PageId = route.page;
let language: Language = readLanguage();
let translator: Translator = createTranslator(language);
let userIdentity = readUserIdentity();
let localClientInfo: ClientInfo = readClientInfo();
let clientInfo: ClientInfo = withCustomName(localClientInfo);
let menuOpen = false;
let settingsOverlay: HTMLElement | null = null;
let syncOverlay: HTMLElement | null = null;
let languageOverlay: HTMLElement | null = null;
let confirmOverlay: HTMLElement | null = null;
let disposeConfirmTrap: (() => void) | null = null;
let disposeLanguageTrap: (() => void) | null = null;
let disposeThemeChange: (() => void) | void;
let disposeGatewayStatus: (() => void) | void;
let greetingWeather: GreetingWeather | null = null;
let greetingTimer: number | null = null;
let mascotTimer: number | null = null;
let usageState: UsageViewState = { ...DEFAULT_USAGE_STATE };
let usageView: UsageViewDto | null = null;
let usageChangedOff: (() => void) | null = null;
let usagePendingUpdate = false;
let usageRequestSeq = 0;
let systemSettings = { launchAtLogin: false, backgroundOnClose: false, hideDock: false };

if (window.location.hash !== routeHash(route)) {
  window.history.replaceState(null, "", routeHash(route));
}

applyTheme(theme.getResolved());
disposeThemeChange = bridge?.onThemeChange?.(applyTheme);
theme.subscribe((snapshot) => applyTheme(snapshot.resolved));

void bridge?.system?.get?.().then((value) => {
  if (!value) return;
  systemSettings = {
    launchAtLogin: Boolean(value.launchAtLogin),
    backgroundOnClose: Boolean(value.backgroundOnClose),
    hideDock: Boolean(value.hideDock),
  };
}).catch(() => undefined);

function refreshWelcome(): void {
  if (page !== "overview") return;
  const greeting = workspace.querySelector<HTMLElement>(".ov-greeting");
  if (greeting) {
    greeting.textContent = pickGreeting({
      language,
      username: clientInfo.username,
      weather: greetingWeather,
    });
  }
}

const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

let mascotCat = 0;
let mascotPlaying = false;
let mascotStillTimer: number | null = null;

function mascotImage(): HTMLImageElement | null {
  return workspace.querySelector<HTMLImageElement>("[data-role=overview-mascot]");
}

function mascotButton(): HTMLElement | null {
  return workspace.querySelector<HTMLElement>("[data-role=overview-mascot-button]");
}

function showMascotStill(cat: number): void {
  const mascot = mascotImage();
  if (!mascot) return;
  mascot.dataset.clip = `cat-${cat}-still`;
  mascot.src = mascotStillSource(cat);
}

/** 播一次 GIF：先把 src 指回静态图，再挂动图，保证每次从第一帧开始只播一遍。 */
function playMascotAction(action: "blink" | "tail"): void {
  const mascot = mascotImage();
  if (!mascot || mascotPlaying) return;
  const clip = makeClip(mascotCat, action);
  mascotPlaying = true;
  mascot.dataset.clip = clip.id;
  mascot.src = mascotStillSource(clip.cat);
  window.setTimeout(() => {
    if (mascot.isConnected) mascot.src = mascotSource(clip);
  }, 16);
  if (mascotStillTimer !== null) window.clearTimeout(mascotStillTimer);
  mascotStillTimer = window.setTimeout(() => {
    mascotPlaying = false;
    showMascotStill(mascotCat);
  }, clip.durationMs + 30);
}

function handleMascotClick(): void {
  if (reduceMotion.matches || mascotPlaying) return;
  const action = pickClickAction();
  if (action !== null) playMascotAction(action);
}

function paintMascot(): void {
  if (mascotTimer !== null) {
    window.clearTimeout(mascotTimer);
    mascotTimer = null;
  }
  if (page !== "overview") return;

  const mascot = mascotImage();
  if (!mascot) return;

  const cat = catForTime();
  mascotCat = cat;
  if (!mascotPlaying) showMascotStill(cat);
  const button = mascotButton();
  if (button) button.onclick = handleMascotClick;

  mascotTimer = window.setTimeout(paintMascot, msUntilNextHour());
}

void bridge?.getWeather?.().then((weather) => {
  if (!weather) return;
  greetingWeather = weather;
  refreshWelcome();
}).catch(() => undefined);

greetingTimer = window.setInterval(refreshWelcome, 5 * 60_000);
paintMascot();

try {
  disposeGatewayStatus = (
    bridge as unknown as
      | { gateway?: { onStatus?: (callback: (status: unknown) => void) => () => void } }
      | undefined
  )?.gateway?.onStatus?.(() => {
    if (page === "overview" || page === "profiles") void renderWorkspace();
  });
} catch {
  // 浏览器预览或旧 preload 没有网关事件时忽略。
}

// 让原生窗口背景与已保存的偏好保持一致（主进程只在变化时广播）。
syncNativeTheme(theme.getPreference());
void loadClientInfoFromBridge();

renderSidebarView();
initSyncWatch();
void renderWorkspace(true);
syncChrome();

sidebar.subscribe((state) => {
  const expanded = state.pinned || state.preview;
  if (!expanded && menuOpen) {
    menuOpen = false;
    renderSidebarView();
  }
  syncChrome();
});

toggleButton.addEventListener("pointerenter", () => sidebar.pointerEnter("trigger"));
toggleButton.addEventListener("pointerleave", () => sidebar.pointerLeave("trigger"));
sidebarSlot.addEventListener("pointerenter", () => sidebar.pointerEnter("panel"));
sidebarSlot.addEventListener("pointerleave", () => sidebar.pointerLeave("panel"));

// 添加档案页：模式切换只在本页切换进阶字段的可见性。
workspace.addEventListener("change", (event) => {
  const target = event.target;

  if (target instanceof HTMLInputElement && target.dataset.role === "gateway-switch") {
    const bar = target.closest<HTMLElement>('[data-role="gateway-bar"]');
    const profileId = bar?.dataset.profileId;
    if (!profileId) return;
    void (async () => {
      try {
        if (target.checked) {
          await gatewayApi.start(profileId);
          showFloatingNotice({ title: "本地网关已开启", tone: "success" });
        } else {
          await gatewayApi.stop();
          showFloatingNotice({ title: "本地网关已暂停", tone: "info" });
        }
        await renderWorkspace();
      } catch (error) {
        console.error("gateway toggle failed", error);
        target.checked = !target.checked;
        showFloatingNotice({
          title: "网关操作失败",
          message: "网关操作失败，请检查档案与供应商配置后重试。",
          tone: "danger",
        });
      }
    })();
    return;
  }

  if (!(target instanceof HTMLSelectElement)) return;

  if (target.dataset.field === "provider") {
    const entry = target.closest<HTMLElement>('[data-role="profile-add-model-entry"]');
    const label = entry?.querySelector<HTMLElement>('[data-role="model-summary-provider"]');
    if (label) label.textContent = target.value;
    return;
  }

  if (target.dataset.role === "profile-mode") {
    const pageElement = workspace.querySelector<HTMLElement>('[data-role="page-profile-add"]');
    if (!pageElement) return;
    pageElement.dataset.mode = target.value === "advanced" ? "advanced" : "standard";
    return;
  }

  const entry = target.closest<HTMLElement>('[data-role="profile-add-model-entry"]');
  if (!entry) return;
  if (target.dataset.field === "anthropicFamilyTier") {
    const badge = entry.querySelector<HTMLElement>('[data-role="model-summary-tier"]');
    if (badge) {
      badge.textContent = target.value;
      badge.hidden = target.value.length === 0;
    }
  }
});

workspace.addEventListener("change", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement) || target.dataset.field !== "supports1m") return;
  const entry = target.closest<HTMLElement>('[data-role="profile-add-model-entry"]');
  const badge = entry?.querySelector<HTMLElement>('[data-role="model-summary-1m"]');
  if (badge) badge.hidden = !target.checked;
});

workspace.addEventListener("input", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement) || target.dataset.field !== "modelName") return;
  const entry = target.closest<HTMLElement>('[data-role="profile-add-model-entry"]');
  const name = entry?.querySelector<HTMLElement>('[data-role="model-summary-name"]');
  if (!entry || !name) return;
  name.textContent = target.value.trim() || entry.dataset.untitled || "";
});

root.addEventListener("click", (event) => {
  const target = event.target;
  // 图标是 SVG 时 target 不是 HTMLElement，委托必须按 Element 判断。
  if (!(target instanceof Element)) return;

  // 用量页的区间/视图按钮：需要重新取数或只重绘按天卡片。
  const usageControl = target.closest<HTMLElement>(
    "button[data-usage-range], button[data-chart-range], button[data-chart-mode]",
  );
  if (usageControl) {
    event.preventDefault();
    handleUsageControl(usageControl);
    return;
  }

  // 用量页手动同步：时钟触发之外的唯一补救入口。
  const usageSync = target.closest<HTMLElement>('[data-role="usage-sync-button"]');
  if (usageSync) {
    event.preventDefault();
    void manualSyncUsage(usageSync);
    return;
  }

  const candidate = target.closest<HTMLElement>(ACTION_SELECTOR);
  const actionable = isShellContainer(candidate, SHELL_CONTAINERS) ? null : candidate;

  if (!actionable) {
    if (target.closest(".sidebar")) pinPreview();
    if (menuOpen) closeMenu();
    closePageSearchUnless(target);
    return;
  }

  const action = actionable.dataset.action ?? "";
  const insideSidebar = actionable.closest(".sidebar") !== null;
  const insideMenu = actionable.closest(".account-menu") !== null;

  if (insideSidebar) pinPreview();
  if (menuOpen && !insideMenu && action !== "account") closeMenu();
  closePageSearchUnless(actionable);

  if (actionable.dataset.route) {
    navigateRoute(parseRoute(actionable.dataset.route), false);
    return;
  }

  switch (action) {
    case "toggle-sidebar": {
      menuOpen = false;
      sidebar.toggle();
      renderSidebarView();
      syncChrome();
      return;
    }
    case "account": {
      menuOpen = !menuOpen;
      renderSidebarView();
      syncChrome();
      if (menuOpen) focusFirstMenuItem();
      return;
    }
    case "open-language": {
      openLanguageModal();
      return;
    }
    case "settings":
    case "learn-more": {
      const section = normalizeSettingsSection(
        actionable.dataset.section ?? (action === "learn-more" ? "client-info" : "general"),
      );
      if (menuOpen) closeMenu();
      dispatchOpenSettings({
        section,
        source: actionable.dataset.source ?? "renderer",
        clientInfo,
      });
      return;
    }
    case "search-toggle": {
      handleSearchToggle(actionable);
      return;
    }
    case "search-profiles":
    case "search-providers": {
      handleSearchToggle(actionable);
      return;
    }
    case "remove-claude-field": {
      const profileId = route.detailId;
      const key = actionable.dataset.claudeKey;
      if (profileId && key) void removeClaudeField(profileId, key);
      return;
    }
    case "remove-claude-draft": {
      event.preventDefault();
      const entry = actionable.closest<HTMLElement>('[data-role="claude-field-entry"]');
      const host = entry?.closest<HTMLElement>('[data-role="page-profile-detail"]');
      entry?.remove();
      if (host) {
        syncClaudeCount(host);
        restoreClaudeEmpty(host);
      }
      return;
    }
    case "delete-profile": {
      const profileId = actionable.dataset.profileId?.trim() ?? route.detailId ?? "";
      const name = workspace.querySelector<HTMLElement>(".profile-detail-heading h1")?.textContent ?? "该档案";
      openConfirmDialog({
        title: "删除档案",
        message: `确定要删除「${name}」吗？已应用的档案需要先切换后再删除。`,
        confirmLabel: "删除",
        tone: "danger",
        onConfirm: () => {
          void (async () => {
            try {
              await profilesApi.remove(profileId);
              showFloatingNotice({ title: "已删除档案", tone: "success" });
              navigateRoute({ page: "profiles", detailId: null }, false);
            } catch (error) {
              console.error("delete profile failed", error);
              showFloatingNotice({
                title: "删除档案失败",
                message: "删除失败，请稍后重试。",
                tone: "danger",
              });
            }
          })();
        },
      });
      return;
    }
    case "add-profile-model": {
      appendAddModelEntry();
      return;
    }
    case "add-model": {
      appendDetailModelEntry();
      return;
    }
    case "remove-profile-model": {
      event.preventDefault();
      const item = actionable.closest<HTMLElement>('[data-role="model-item"]');
      const profileId = route.detailId;
      const modelName = item?.dataset.originalName;
      if (!profileId || !modelName) return;
      void (async () => {
        try {
          await profilesApi.removeModel(profileId, modelName);
          showFloatingNotice({ title: "已移除模型", tone: "success" });
          await renderWorkspace();
        } catch (error) {
          console.error("remove model failed", error);
          showFloatingNotice({
            title: "移除模型失败",
            message: "移除失败，请稍后重试。",
            tone: "danger",
          });
        }
      })();
      return;
    }
    case "remove-add-model": {
      event.preventDefault();
      const entry = actionable.closest<HTMLElement>('[data-role="profile-add-model-entry"]');
      const host = entry?.closest<HTMLElement>(
        '[data-role="page-profile-add"], [data-role="page-profile-detail"]',
      );
      entry?.remove();
      if (host) {
        syncModelCount(host);
        restoreModelsEmpty(host);
      }
      return;
    }
    case "add-provider-header": {
      addProviderHeaderRow();
      return;
    }
    case "remove-provider-header": {
      actionable.closest<HTMLElement>('[data-role="provider-header-row"]')?.remove();
      return;
    }
    case "save-provider":
    case "create-provider": {
      void submitProviderForm(action === "create-provider");
      return;
    }
    case "save-limit-profile": {
      void submitLimitProfile();
      return;
    }
    case "test-limit-profile": {
      void testLimitProfile();
      return;
    }
    case "delete-limit-profile": {
      event.preventDefault();
      const section = workspace.querySelector<HTMLElement>('[data-role="limit-profile-form"]');
      const profileId = actionable.dataset.limitProfileId ?? section?.dataset.limitProfileId ?? "";
      if (!profileId) return;
      openConfirmDialog({
        title: "删除额度查询",
        message: "确定要删除这家供应商的额度查询配置吗？脚本会一并删除，供应商本身不受影响。",
        confirmLabel: "删除",
        tone: "danger",
        onConfirm: () => {
          void (async () => {
            try {
              await limitProfilesApi.remove(profileId);
              showFloatingNotice({ title: "已删除额度查询", tone: "success" });
              await renderWorkspace();
            } catch (error) {
              console.error("delete limit profile failed", error);
              showFloatingNotice({
                title: "删除额度查询失败",
                message: "删除失败，请稍后重试。",
                tone: "danger",
              });
            }
          })();
        },
        onClose: () => {
          actionable.focus();
        },
      });
      return;
    }
    case "save-profile":
    case "create-profile-submit": {
      void submitProfileForm(action === "create-profile-submit");
      return;
    }
    case "apply-profile": {
      const profileId = actionable.dataset.profileId?.trim();
      if (!profileId) return;
      void (async () => {
        try {
          await gatewayApi.stop();
          await profilesApi.apply(profileId);
          const name =
            actionable
              .closest<HTMLElement>(".profile-row")
              ?.querySelector<HTMLElement>(".profile-row-name")?.textContent ?? "该档案";
          showFloatingNotice({ title: `已应用「${name}」`, tone: "success" });
          await renderWorkspace();
        } catch (error) {
          console.error("apply profile failed", error);
          showFloatingNotice({
            title: "应用档案失败",
            message: "应用失败，请检查档案配置后重试。",
            tone: "danger",
          });
        }
      })();
      return;
    }
    case "delete-provider": {
      event.preventDefault();
      const name =
        workspace.querySelector<HTMLElement>(".pv-detail-head h1")?.textContent?.trim() ?? "该供应商";
      openConfirmDialog({
        title: "删除供应商",
        message: `确定要删除「${name}」吗？将从本机和 Claude Desktop 的配置中一并移除，重启 Claude Desktop 后生效。`,
        confirmLabel: "删除",
        tone: "danger",
        onConfirm: () => {
          void (async () => {
            const id = actionable.dataset.providerId ?? route.detailId ?? "";
            try {
              await providersApi.remove(id);
              showFloatingNotice({ title: "已删除供应商", tone: "success" });
              navigateRoute({ page: "providers", detailId: null }, false);
            } catch (error) {
              console.error("delete provider failed", error);
              showFloatingNotice({
                title: "删除供应商失败",
                message: "删除失败，请稍后重试。",
                tone: "danger",
              });
            }
          })();
        },
        onClose: () => {
          actionable.focus();
        },
      });
      return;
    }
    case "gateway-start": {
      showFloatingNotice({
        title: "正在重新连接网关。",
        message: "请检查档案与供应商配置后重试。",
        tone: "info",
      });
      return;
    }
    case "create-profile": {
      navigateRoute({ page: "profiles", detailId: PROFILE_CREATE_ID }, false);
      return;
    }
    case "add-field": {
      appendClaudeFieldEntry();
      return;
    }
    case "add-provider": {
      navigateRoute({ page: "providers", detailId: PROVIDER_CREATE_ID }, false);
      return;
    }
    case "open-provider": {
      const providerId = actionable.dataset.providerId?.trim();
      if (providerId) {
        navigateRoute({ page: "providers", detailId: providerId }, false);
      }
      return;
    }
    case "open-profile": {
      const profileId = actionable.dataset.profileId?.trim();
      if (profileId) {
        navigateRoute({ page: "profiles", detailId: profileId }, false);
      }
      return;
    }
    case "profiles-back": {
      event.preventDefault();
      navigateRoute({ page: "profiles", detailId: null }, true);
      return;
    }
    case "navigate":
    default: {
      if (actionable.dataset.page) {
        const targetPage = navigate(actionable.dataset.page);
        const detailId = actionable.dataset.id?.trim() ?? "";
        const opensDetail = isDetailPage(targetPage) && detailId.length > 0;
        navigateRoute(
          {
            page: targetPage,
            detailId: opensDetail ? detailId : null,
          },
          !opensDetail,
        );
      }
      return;
    }
  }
});

// 键盘：⌘/Ctrl+B 切换侧栏，Esc 关闭弹窗/菜单/预览，菜单内上下键移动。
document.addEventListener("keydown", (event) => {  if (event.defaultPrevented) return;
  const primary = event.metaKey || event.ctrlKey;

  if (primary && event.key === ",") {
    event.preventDefault();
    if (!settingsOverlay) {
      dispatchOpenSettings({ section: "general", source: "shortcut", clientInfo });
    }
    return;
  }

  if (primary && /^[1-5]$/.test(event.key) && !settingsOverlay) {
    const target = (["overview", "providers", "profiles", "usage", "monitor"] as const)[Number(event.key) - 1];
    if (target) {
      event.preventDefault();
      navigateRoute({ page: target, detailId: null }, true);
      return;
    }
  }

  if (primary && event.key.toLowerCase() === "b" && !settingsOverlay) {
    event.preventDefault();
    menuOpen = false;
    sidebar.toggle();
    renderSidebarView();
    syncChrome();
    return;
  }

  if (event.key === "Escape" && !settingsOverlay) {
    if (menuOpen) {
      event.preventDefault();
      closeMenu(true);
      return;
    }
    const state = sidebar.getState();
    if (state.preview) {
      event.preventDefault();
      sidebar.pointerLeave("panel");
      sidebar.pointerLeave("trigger");
    }
  }
});

sidebarSlot.addEventListener("keydown", (event) => {
  if (!menuOpen || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
  const items = [...sidebarSlot.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemradio"]')];
  if (items.length === 0) return;
  event.preventDefault();
  const active = document.activeElement;
  const index = items.indexOf(active as HTMLElement);
  const delta = event.key === "ArrowDown" ? 1 : -1;
  const next = index === -1 ? (delta > 0 ? 0 : items.length - 1) : (index + delta + items.length) % items.length;
  items[next]?.focus();
});

document.addEventListener("focusin", (event) => {
  if (!menuOpen) return;
  const target = event.target;
  if (target instanceof Element && !target.closest(".account-wrap")) closeMenu();
});

window.addEventListener(OPEN_SETTINGS_EVENT, (event) => {
  void openSettings(normalizeOpenSettingsDetail((event as CustomEvent).detail));
});

// 设置层与语言切换都可能广播客户端信息；这里只采用显式给出的字段。
window.addEventListener("client-info", (event) => {
  const next = normalizeClientInfo((event as CustomEvent).detail);
  if (Object.keys(next).length === 0) return;
  localClientInfo = { ...localClientInfo, ...next };
  clientInfo = withCustomName(localClientInfo);
  renderSidebarView();
});

window.addEventListener("language-change", (event) => {
  const detail = (event as CustomEvent).detail as { language?: unknown } | null;
  if (detail && isLanguage(detail.language) && detail.language !== language) {
    setLanguage(detail.language);
  }
});

window.addEventListener("hashchange", () => {
  const next = parseRoute(window.location.hash);
  if (sameRoute(next, route)) return;
  route = next;
  page = next.page;
  menuOpen = false;
  renderSidebarView();
  void renderWorkspace(true);
  syncChrome();
});

window.addEventListener("beforeunload", () => {
  theme.dispose();
  if (typeof disposeThemeChange === "function") disposeThemeChange();
  if (typeof disposeGatewayStatus === "function") disposeGatewayStatus();
  if (greetingTimer !== null) window.clearInterval(greetingTimer);
  if (mascotTimer !== null) window.clearTimeout(mascotTimer);
  unsubscribeUsageChanges();
  disposeLanguageTrap?.();
  disposeLanguageTrap = null;
  languageOverlay?.remove();
  languageOverlay = null;
  sidebar.dispose();
});

function renderSidebarView(): void {
  sidebarSlot.innerHTML = renderSidebar({
    t: translator,
    page,
    language,
    menuOpen,
    clientInfo,
    avatar: userIdentity.avatar,
  });
}

async function renderWorkspace(resetScroll = false): Promise<void> {
  // 容器状态只写 data-view-*；data-page / data-usage-range 等是动作标识，
  // 一旦挂在容器上，点击空白就会命中事件委托并重渲染整页。
  workspace.dataset.viewPage = page;
  if (route.detailId) {
    workspace.dataset.viewDetail = route.detailId;
  } else {
    workspace.removeAttribute("data-view-detail");
  }

  workspace.innerHTML = await renderPageContent({
    t: translator,
    language,
    clientInfo,
  });
  if (resetScroll) workspace.scrollTop = 0;
  paintMascot();
  if (page === "usage") {
    subscribeUsageChanges();
    // 补一次：覆盖“初次取数后、订阅建立前”刚提交的 revision。
    void reloadUsageView();
  } else {
    unsubscribeUsageChanges();
  }
  if (page === "monitor") {
    mountMonitorView(workspace, language);
  } else {
    unmountMonitorView();
  }
  if (page === "profiles" && route.detailId && route.detailId !== PROFILE_CREATE_ID) {
    void openSyncForDetail(route.detailId);
  }
}

function usageQuery(): UsageViewQuery {
  return { heatmapRange: usageState.heatmapRange, dailyDays: usageState.dailyDays };
}

function emptyUsageView(): UsageViewDto {
  return { revision: 0, lastSyncedAt: null, heatmap: [], daily: [], warnings: [] };
}

/** 进入用量页后订阅入库 revision；离开页面由 renderWorkspace 取消。 */
function subscribeUsageChanges(): void {
  if (usageChangedOff !== null) return;
  try {
    usageChangedOff = usageApi.onChanged((revision) => {
      if (page !== "usage") {
        unsubscribeUsageChanges();
        return;
      }
      if (usageView !== null && revision === usageView.revision) return;
      // 悬停时挂起，鼠标离开热力图后再补一次，避免格子被替换。
      if (workspace.querySelector(".usage-cell:hover")) {
        usagePendingUpdate = true;
        return;
      }
      void reloadUsageView();
    });
  } catch (error) {
    console.error("subscribe usage changes failed", error);
    usageChangedOff = null;
  }
}

function unsubscribeUsageChanges(): void {
  usageChangedOff?.();
  usageChangedOff = null;
  usagePendingUpdate = false;
}

async function reloadUsageView(): Promise<void> {
  if (page !== "usage") return;
  const seq = ++usageRequestSeq;
  try {
    const view = await usageApi.getView(usageQuery());
    if (page !== "usage" || seq !== usageRequestSeq) return;
    usageView = view;
    const root = workspace.querySelector<HTMLElement>('[data-role="page-usage"]');
    if (!root) return;
    updateUsageView(root, view, usageState);
  } catch (error) {
    console.error("refresh usage failed", error);
  }
}

/** 手动同步：调用主进程跑一轮，再重新取数；期间按钮禁用并转圈。 */
async function manualSyncUsage(button: HTMLElement): Promise<void> {
  if (page !== "usage" || button.hasAttribute("data-syncing")) return;
  button.setAttribute("data-syncing", "true");
  button.setAttribute("disabled", "disabled");
  button.classList.add("is-syncing");
  try {
    await usageApi.refresh();
    await reloadUsageView();
    showFloatingNotice({ title: "用量已同步", tone: "success" });
  } catch (error) {
    console.error("manual usage sync failed", error);
    showFloatingNotice({
      title: "同步失败",
      message: "同步用量失败，请稍后重试。",
      tone: "danger",
    });
  } finally {
    button.removeAttribute("data-syncing");
    button.removeAttribute("disabled");
    button.classList.remove("is-syncing");
  }
}

async function loadUsageRange(kind: "heatmap" | "daily"): Promise<void> {
  if (page !== "usage") return;
  const seq = ++usageRequestSeq;
  try {
    const view = await usageApi.getView(usageQuery());
    if (page !== "usage" || seq !== usageRequestSeq) return;
    usageView = view;
    const root = workspace.querySelector<HTMLElement>('[data-role="page-usage"]');
    if (!root) return;
    if (kind === "heatmap") {
      updateUsageHeatmap(root, view, usageState);
      updateUsageOverall(root, view, usageState);
    } else {
      updateUsageDaily(root, view, usageState);
    }
  } catch (error) {
    console.error("load usage view failed", error);
    showFloatingNotice({
      title: "读取用量失败",
      message: "读取失败，请稍后重试。",
      tone: "danger",
    });
  }
}

/** 用量页的区间/视图按钮：范围变化要重新取数，图表模式只重绘前端。 */
function handleUsageControl(button: HTMLElement): void {
  const pageElement = button.closest<HTMLElement>('[data-role="page-usage"]');
  if (!pageElement) return;

  const rawRange = button.dataset.usageRange;
  if (rawRange !== undefined) {
    if (rawRange !== "30min" && rawRange !== "1h" && rawRange !== "1d") return;
    if (usageState.heatmapRange === rawRange) return;
    usageState = { ...usageState, heatmapRange: rawRange };
    void loadUsageRange("heatmap");
    return;
  }

  const rawDays = button.dataset.chartRange;
  if (rawDays !== undefined) {
    const days = Number(rawDays);
    if (days !== 7 && days !== 30 && days !== 90) return;
    if (usageState.dailyDays === days) return;
    usageState = { ...usageState, dailyDays: days };
    void loadUsageRange("daily");
    return;
  }

  const mode = button.dataset.chartMode;
  if (mode !== "chart" && mode !== "table") return;
  if (usageState.dailyMode === mode || usageView === null) return;
  usageState = { ...usageState, dailyMode: mode };
  updateUsageDaily(pageElement, usageView, usageState);
}

// 悬停结束（鼠标离开热力图）时补一次挂起的更新。
workspace.addEventListener("mouseout", (event) => {
  if (!usagePendingUpdate) return;
  const to = event.relatedTarget as Node | null;
  if (to && (to as HTMLElement).closest?.(".usage-heatmap-host")) return;
  usagePendingUpdate = false;
  if (page === "usage") void reloadUsageView();
});

function hasSyncDrift(plan: SyncPlan): boolean {
  return (
    plan.fileMissing ||
    plan.basic.length > 0 ||
    plan.models.length > 0 ||
    plan.passthrough.length > 0
  );
}

/** 收集编辑页里尚未保存的值：模型字段按 data-model-index 拼回 plan 的 path。 */
function collectSyncDrafts(): {
  values: Record<string, string>;
  passthrough: { key: string; value: string }[];
} {
  const values: Record<string, string> = {};
  const pageElement = workspace.querySelector<HTMLElement>('[data-role="page-profile-detail"]');
  if (!pageElement) return { values, passthrough: [] };

  for (const field of ["port", "gatewayToken", "gatewayAuthScheme"] as const) {
    const input = pageElement.querySelector<HTMLInputElement | HTMLSelectElement>(
      `[data-field="${field}"]`,
    );
    if (input) values[field] = input.value;
  }

  for (const item of pageElement.querySelectorAll<HTMLElement>('[data-role="model-item"]')) {
    const index = Number(item.dataset.modelIndex);
    if (!Number.isInteger(index)) continue;
    for (const input of item.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-field]")) {
      const field = input.dataset.field;
      if (!field) continue;
      const value =
        input instanceof HTMLInputElement && input.type === "checkbox"
          ? String(input.checked)
          : input.value;
      values[`inferenceModels[${index}].${field}`] = value;
    }
  }

  const passthrough = [...pageElement.querySelectorAll<HTMLElement>('[data-role="claude-field-entry"]')]
    .map((row) => ({
      key: row.querySelector<HTMLInputElement>('[data-field="claudeKey"]')?.value.trim() ?? "",
      value: row.querySelector<HTMLInputElement>('[data-field="claudeValue"]')?.value ?? "",
    }))
    .filter((item) => item.key.length > 0);

  return { values, passthrough };
}

function closeSyncPrompt(): void {
  syncOverlay?.remove();
  syncOverlay = null;
  workspace.inert = false;
}

/** 打开档案时检查漂移；有差异就锁表单并弹出需要同步。 */
async function openSyncForDetail(profileId: string): Promise<void> {
  if (syncOverlay !== null) return;
  let plan: SyncPlan;
  try {
    plan = await syncApi.plan(profileId);
  } catch {
    return;
  }
  if (!hasSyncDrift(plan)) return;

  const overlay = createSyncModal({
    plan,
    language,
    providers: profileProviderCache,
    drafts: collectSyncDrafts(),
    onApply: async (decisions: SyncDecisions) => {
      await syncApi.apply(plan.id, decisions);
      if (syncOverlay === overlay) closeSyncPrompt();
      await renderWorkspace(true);
    },
    onClose: () => {
      if (syncOverlay === overlay) closeSyncPrompt();
      navigateRoute({ page: "profiles", detailId: null }, false);
    },
  });
  syncOverlay = overlay;
  workspace.inert = true;
  document.body.appendChild(overlay);
}

async function handleClaudeFileChange(): Promise<void> {
  if (page === "profiles" && route.detailId && route.detailId !== PROFILE_CREATE_ID) {
    if (syncOverlay === null) await openSyncForDetail(route.detailId);
    return;
  }
  if (page === "profiles" || page === "overview") {
    await renderWorkspace(false);
  }
}

function initSyncWatch(): void {
  try {
    syncApi.onChanged(() => {
      void handleClaudeFileChange();
    });
  } catch {
    // bridge 不可用（例如纯浏览器预览）时跳过监听。
  }
}

function providerView(provider: ProviderSummary): {
  id: string;
  name: string;
  inferenceGatewayBaseUrl: string;
  inferenceGatewayAuthScheme: "x-api-key" | "bearer";
} {
  return {
    id: provider.id,
    name: provider.name,
    inferenceGatewayBaseUrl: provider.baseUrl,
    inferenceGatewayAuthScheme: provider.scheme,
  };
}

function providerPageDetail(provider: ProviderDetailDto): {
  id: string;
  name: string;
  inferenceGatewayBaseUrl: string;
  inferenceGatewayAuthScheme: "x-api-key" | "bearer";
  inferenceGatewayApiKey: string;
  inferenceGatewayHeaders: Readonly<Record<string, string>>;
} {
  return {
    ...providerView(provider),
    inferenceGatewayApiKey: provider.apiKey,
    inferenceGatewayHeaders: provider.headers,
  };
}

async function renderProvidersPage(context: PageContext, detailId: string | null): Promise<string> {
  const renderer = DETAIL_RENDERERS.providers;
  try {
    if (detailId !== null && detailId !== PROVIDER_CREATE_ID && renderer) {
      const [detail, limitProfile] = await Promise.all([
        providersApi.get(detailId),
        limitProfilesApi.getByProvider(detailId).catch(() => null),
      ]);
      const html = renderer(context, detailId, providerPageDetail(detail), limitProfile);
      if (typeof html === "string" && html.trim().length > 0) return html;
    }
    if (detailId === PROVIDER_CREATE_ID && renderer) {
      const html = renderer(context, detailId);
      if (typeof html === "string" && html.trim().length > 0) return html;
    }
    const providers = await providersApi.list();
    return renderProviders(context, { providers: providers.map(providerView) });
  } catch (error) {
    console.error("read providers failed", error);
    showFloatingNotice({
      title: "读取供应商失败",
      message: "读取失败，请稍后重试。",
      tone: "danger",
    });
    if (detailId !== null && renderer) {
      const html = renderer(context, detailId);
      if (typeof html === "string" && html.trim().length > 0) return html;
    }
    return renderProviders(context, { providers: [] });
  }
}

function profileModelDraft(model: ModelEntryDto): ProfileModelDraft {
  return {
    name: model.name,
    ...(model.labelOverride === undefined ? {} : { labelOverride: model.labelOverride }),
    ...(model.descriptionOverride === undefined ? {} : { descriptionOverride: model.descriptionOverride }),
    ...(model.supports1m === undefined ? {} : { supports1m: model.supports1m }),
    ...(model.supportsFastMode === undefined ? {} : { supportsFastMode: model.supportsFastMode }),
    ...(model.prefer1m === undefined ? {} : { prefer1m: model.prefer1m }),
    ...(model.anthropicFamilyTier === undefined
      ? {}
      : { anthropicFamilyTier: model.anthropicFamilyTier as ProfileModelDraft["anthropicFamilyTier"] }),
    ...(model.isFamilyDefault === undefined ? {} : { isFamilyDefault: model.isFamilyDefault }),
    ...(model.behavesAs === undefined ? {} : { behavesAs: model.behavesAs }),
    ...(model.maxEffort === undefined
      ? {}
      : { maxEffort: model.maxEffort as ProfileModelDraft["maxEffort"] }),
    ...(model.provider === undefined ? {} : { provider: model.provider }),
    ...(model.providerName === undefined ? {} : { providerName: model.providerName }),
    ...(model.upstreamModel === undefined ? {} : { upstreamModel: model.upstreamModel }),
    ...(model.fastUpstreamModel === undefined ? {} : { fastUpstreamModel: model.fastUpstreamModel }),
  };
}

function profileDraft(summary: ProfileSummary, detail?: ProfileDetailDto): ProfileDraft {
  return {
    id: summary.id,
    name: summary.name,
    mode: summary.mode,
    applied: summary.applied,
    ...(summary.port === undefined ? {} : { port: summary.port }),
    ...(detail?.gatewayToken === undefined ? {} : { gatewayToken: detail.gatewayToken }),
    ...(detail?.gatewayAuthScheme === undefined
      ? {}
      : { gatewayAuthScheme: detail.gatewayAuthScheme }),
    models: (detail?.models ?? []).map(profileModelDraft),
    ...(detail?.claude === undefined ? {} : { claude: detail.claude }),
  };
}

function providerOptions(providers: readonly ProviderSummary[]): ProviderOption[] {
  return providers.map((provider) => ({ id: provider.id, name: provider.name }));
}

async function renderProfilesPage(context: PageContext, detailId: string | null): Promise<string> {
  const renderer = DETAIL_RENDERERS.profiles;
  try {
    const summaries = await profilesApi.list();
    const providers = await providersApi.list();
    const drift = await syncApi.inspect().catch(() => null);
    const pendingSync = drift?.profiles.map((item) => item.id) ?? [];
    const options = providerOptions(providers);
    profileProviderCache = options;
    const gateway = await gatewayApi.status();
    const activeId = summaries.find((item) => item.applied)?.id ?? null;

    if (detailId === PROFILE_CREATE_ID && renderer) {
      const data: ProfilesDemo = { activeId, gatewayEnabled: gateway.running, profiles: [], providers: options, pendingSync };
      const html = renderer(context, detailId, data, options);
      if (typeof html === "string" && html.trim().length > 0) return html;
    }

    if (detailId !== null && detailId !== PROFILE_CREATE_ID && renderer) {
      const detail = await profilesApi.get(detailId);
      const summary = summaries.find((item) => item.id === detailId) ?? {
        id: detail.id,
        name: detail.name,
        mode: detail.mode,
        applied: detail.applied,
        modelCount: detail.modelCount,
        ...(detail.port === undefined ? {} : { port: detail.port }),
      };
      const data: ProfilesDemo = {
        activeId,
        gatewayEnabled: gateway.running,
        profiles: [profileDraft(summary, detail)],
        providers: options,
        pendingSync,
      };
      const html = renderer(context, detailId, data, options);
      if (typeof html === "string" && html.trim().length > 0) return html;
    }

    const activeDetail = activeId ? await profilesApi.get(activeId) : null;
    const data: ProfilesDemo = {
      activeId,
      gatewayEnabled: gateway.running,
      profiles: summaries.map((summary) =>
        profileDraft(summary, summary.id === activeId ? activeDetail ?? undefined : undefined),
      ),
      providers: options,
      pendingSync,
    };
    return renderProfiles(context, data);
  } catch (error) {
    console.error("read profiles failed", error);
    showFloatingNotice({
      title: "读取档案失败",
      message: "读取失败，请稍后重试。",
      tone: "danger",
    });
    return renderProfiles(context, { activeId: null, gatewayEnabled: false, profiles: [] });
  }
}

async function renderOverviewPage(context: PageContext): Promise<string> {
  try {
    const data = await overviewApi.get();
    const drift = await syncApi.inspect().catch(() => null);
    return renderOverview({
      ...context,
      overview: {
        greeting: pickGreeting({
          language,
          username: clientInfo.username,
          weather: greetingWeather,
        }),
        activeProfile: data.activeProfile?.name ?? null,
        ...(data.activeProfile?.id === undefined ? {} : { activeProfileId: data.activeProfile.id }),
        mode: data.activeProfile?.mode === "advanced" ? "advanced" : "standard",
        gatewayEnabled: data.gateway.running,
        ...(data.gateway.error === undefined ? {} : { gatewayError: data.gateway.error }),
        ...(drift && drift.profiles.length > 0 ? { syncPending: drift.profiles.length } : {}),
      },
    });
  } catch (error) {
    console.error("read overview failed", error);
    showFloatingNotice({
      title: "读取概览失败",
      message: "读取失败，请稍后重试。",
      tone: "danger",
    });
    return renderOverview(context);
  }
}

async function renderUsagePage(context: PageContext): Promise<string> {
  usageState = { ...DEFAULT_USAGE_STATE };
  usageView = null;
  try {
    const view = await usageApi.getView(usageQuery());
    usageView = view;
    return renderUsage(context, view, usageState);
  } catch (error) {
    console.error("read usage failed", error);
    showFloatingNotice({
      title: "读取用量失败",
      message: "读取失败，请稍后重试。",
      tone: "danger",
    });
    const view = emptyUsageView();
    usageView = view;
    return renderUsage(context, view, usageState);
  }
}

async function renderPageContent(context: PageContext): Promise<string> {
  if (page === "overview") return renderOverviewPage(context);
  if (page === "providers") return renderProvidersPage(context, route.detailId);
  if (page === "profiles") return renderProfilesPage(context, route.detailId);
  if (page === "usage") return renderUsagePage(context);
  if (page === "monitor") return renderMonitorPage(context);

  return renderOverview(context);
}

function syncChrome(): void {
  const state = sidebar.getState();
  const expanded = state.pinned || state.preview;
  const mode = state.pinned ? "pinned" : state.preview ? "preview" : "collapsed";

  shell.dataset.sidebar = mode;
  toggleButton.setAttribute("aria-expanded", String(expanded));
  toggleButton.setAttribute("aria-pressed", String(state.pinned));
  toggleButton.setAttribute("aria-label", translator.t("sidebar.toggle"));
  toggleButton.title = state.pinned
    ? translator.t("sidebar.toggleTitle.pinned")
    : state.preview
      ? translator.t("sidebar.toggleTitle.preview")
      : translator.t("sidebar.toggleTitle.collapsed");

  document.documentElement.lang = language === "zh" ? "zh-CN" : "en";
  document.documentElement.dataset.language = language;
  document.title = translator.t("app.documentTitle", {
    page: translator.t(PAGE_TITLE_KEYS[page]),
  });
}

function handleSearchToggle(actionable: HTMLElement): void {
  const container = workspace.querySelector<HTMLElement>('[data-role="page-search"]');
  if (!container) return;

  if (actionable.dataset.action === "search-toggle") {
    setPageSearchOpen(false);
    return;
  }
  if (container.dataset.open !== "true") setPageSearchOpen(true);
}

function setPageSearchOpen(open: boolean): void {
  const container = workspace.querySelector<HTMLElement>('[data-role="page-search"]');
  if (!container) return;
  container.dataset.open = String(open);
  workspace.dataset.viewSearch = open ? "open" : "closed";

  const input = container.querySelector<HTMLInputElement>("input");
  if (open) {
    requestAnimationFrame(() => input?.focus());
  } else {
    input?.blur();
  }
}

/** 点在搜索框以外的空白或其他动作上时收起；点击发生在搜索框内部则保持展开。 */
function closePageSearchUnless(target: unknown): void {
  const container = workspace.querySelector<HTMLElement>('[data-role="page-search"]');
  if (!container || container.dataset.open !== "true") return;
  if (target instanceof Element && target.closest('[data-role="page-search"]')) return;
  setPageSearchOpen(false);
}

function pinPreview(): void {
  const state = sidebar.getState();
  if (!state.pinned && state.preview) {
    sidebar.toggle();
    syncChrome();
  }
}

function navigateRoute(next: Route, focusNav: boolean): void {
  // 先经 routeHash + parseRoute 归一，保证非法详情 id 不会进入渲染。
  const normalized = parseRoute(routeHash(next));
  route = normalized;
  page = normalized.page;
  menuOpen = false;

  const hash = routeHash(route);
  if (window.location.hash !== hash) {
    window.history.replaceState(null, "", hash);
  }

  renderSidebarView();
  void renderWorkspace(true);
  syncChrome();
  if (focusNav) {
    requestAnimationFrame(() => {
      sidebarSlot.querySelector<HTMLElement>(`.nav-item[data-page="${page}"]`)?.focus();
    });
  }
}

function closeMenu(restoreFocus = false): void {
  if (!menuOpen) return;
  menuOpen = false;
  renderSidebarView();
  if (restoreFocus) {
    requestAnimationFrame(() => {
      sidebarSlot.querySelector<HTMLElement>('[data-action="account"]')?.focus();
    });
  }
}

function focusFirstMenuItem(): void {
  requestAnimationFrame(() => {
    sidebarSlot.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  });
}

function setLanguage(value: unknown): void {
  if (!isLanguage(value) || value === language) return;
  language = value;
  translator = createTranslator(language);
  persistLanguage(language);
  renderSidebarView();
  void renderWorkspace();
  syncChrome();
  disposeLanguageTrap?.();
  disposeLanguageTrap = null;
  languageOverlay?.remove();
  languageOverlay = null;
  window.dispatchEvent(new CustomEvent("language-change", { detail: { language } }));
}

/** 语言选择弹窗：菜单只负责打开，具体选项在弹窗里选择。 */
function openLanguageModal(): void {
  if (languageOverlay) return;
  closeMenu();
  const overlay = createLanguageModal({
    language,
    onSelect: (value) => setLanguage(value),
    onClose: () => {
      disposeLanguageTrap?.();
      disposeLanguageTrap = null;
      if (languageOverlay === overlay) languageOverlay = null;
      requestAnimationFrame(() => {
        sidebarSlot.querySelector<HTMLElement>('[data-action="account"]')?.focus();
      });
    },
  });
  overlay.dataset.theme = theme.getResolved();
  languageOverlay = overlay;
  document.body.appendChild(overlay);
  disposeLanguageTrap = trapFocus(overlay, { initialFocus: ".lang-option.is-selected" });
}

/** 自定义用户名优先；留空时回退到本机用户名。 */
function withCustomName(info: ClientInfo): ClientInfo {
  const name = userIdentity.name.trim();
  return name.length > 0 ? { ...info, username: name } : info;
}

function updateUserName(name: string): void {
  userIdentity = { ...userIdentity, name };
  persistUserName(name);
  clientInfo = withCustomName(localClientInfo);
  renderSidebarView();
  if (page === "overview") void renderWorkspace();
}

function updateUserAvatar(avatar: string): void {
  userIdentity = { ...userIdentity, avatar };
  persistUserAvatar(avatar);
  renderSidebarView();
}

function readModelForm(scope: HTMLElement, mode?: "standard" | "advanced"): ModelInput {
  const input = (field: string): HTMLInputElement | HTMLSelectElement | null =>
    scope.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-field="${field}"]`);
  const checked = (field: string): boolean =>
    scope.querySelector<HTMLInputElement>(`[data-field="${field}"]`)?.checked ?? false;
  return {
    name: input("modelName")?.value.replace(/\s+/g, "") ?? "",
    labelOverride: input("labelOverride")?.value.trim() || undefined,
    descriptionOverride: input("descriptionOverride")?.value.trim() || undefined,
    supports1m: checked("supports1m"),
    supportsFastMode: checked("supportsFastMode"),
    prefer1m: checked("prefer1m"),
    anthropicFamilyTier: input("anthropicFamilyTier")?.value || undefined,
    isFamilyDefault: checked("isFamilyDefault"),
    behavesAs: input("behavesAs")?.value.trim() || undefined,
    maxEffort: input("maxEffort")?.value || undefined,
    provider: input("provider")?.value || undefined,
    upstreamModel: input("upstreamModel")?.value.trim() || undefined,
    fastUpstreamModel:
      mode === "standard" ? undefined : input("fastUpstreamModel")?.value.trim() || undefined,
  };
}

async function submitProfileForm(creating: boolean): Promise<void> {
  try {
    if (creating) {
      const page = workspace.querySelector<HTMLElement>('[data-role="page-profile-add"]');
      if (!page) return;
      const name = page.querySelector<HTMLInputElement>('[data-field="name"]')?.value.trim() ?? "";
      const modeValue = page.querySelector<HTMLSelectElement>('[data-role="profile-mode"]')?.value;
      const mode = modeValue === "advanced" ? "advanced" : "standard";
      const portRaw = page.querySelector<HTMLInputElement>('[data-field="port"]')?.value.trim() ?? "";
      const token = page.querySelector<HTMLInputElement>('[data-field="gatewayToken"]')?.value ?? "";
      const gatewayAuthScheme =
        (page.querySelector<HTMLSelectElement>('[data-field="gatewayAuthScheme"]')?.value as
          | "x-api-key"
          | "bearer"
          | undefined) ?? "bearer";
      const models = [...page.querySelectorAll<HTMLElement>('[data-role="profile-add-model-entry"]')].map(
        (entry) => readModelForm(entry, mode),
      );
      const created = await profilesApi.create({
        name,
        mode,
        models,
        ...(mode === "advanced" ? { gatewayToken: token, gatewayAuthScheme } : {}),
        ...(mode === "advanced" && portRaw.length > 0 ? { port: Number(portRaw) } : {}),
      });
      showFloatingNotice({ title: "已添加档案", tone: "success" });
      navigateRoute({ page: "profiles", detailId: created.id }, false);
      return;
    }

    const profileId = route.detailId;
    const page = workspace.querySelector<HTMLElement>('[data-role="page-profile-detail"]');
    if (!profileId || !page) return;
    const mode = page.dataset.mode === "advanced" ? "advanced" : "standard";
    const newModels = [...page.querySelectorAll<HTMLElement>('[data-role="profile-add-model-entry"]')].map(
      (entry) => readModelForm(entry, mode),
    );
    if (newModels.some((model) => model.name.length === 0)) {
      showFloatingNotice({ title: "请填写模型 ID", tone: "danger" });
      return;
    }
    const claudeDrafts = [...page.querySelectorAll<HTMLElement>('[data-role="claude-field-entry"]')].map(
      (row) => ({
        key: row.querySelector<HTMLInputElement>('[data-field="claudeKey"]')?.value.trim() ?? "",
        value: row.querySelector<HTMLInputElement>('[data-field="claudeValue"]')?.value ?? "",
      }),
    );
    if (claudeDrafts.some((draft) => draft.key.length === 0)) {
      showFloatingNotice({ title: "请填写透传项名称。", tone: "danger" });
      return;
    }
    if (claudeDrafts.length > 0) {
      const detail = await profilesApi.get(profileId);
      const merged: Record<string, unknown> = { ...(detail.claude ?? {}) };
      for (const draft of claudeDrafts) merged[draft.key] = draft.value;
      await profilesApi.update(profileId, { claude: merged });
    }
    if (page.dataset.mode === "advanced") {
      const portRaw = page.querySelector<HTMLInputElement>('[data-field="port"]')?.value.trim() ?? "";
      const gatewayToken = page.querySelector<HTMLInputElement>('[data-field="gatewayToken"]')?.value ?? "";
      const gatewayAuthScheme =
        (page.querySelector<HTMLSelectElement>('[data-field="gatewayAuthScheme"]')?.value as
          | "x-api-key"
          | "bearer"
          | undefined) ?? "bearer";
      await profilesApi.update(profileId, {
        ...(portRaw.length > 0 ? { port: Number(portRaw) } : {}),
        ...(gatewayToken.length > 0 ? { gatewayToken } : {}),
        gatewayAuthScheme,
      });
    }
    for (const item of workspace.querySelectorAll<HTMLElement>('[data-role="model-item"]')) {
      const previousName = item.dataset.originalName;
      if (!previousName) continue;
      const model = readModelForm(item, mode);
      await profilesApi.updateModel(profileId, previousName, model);
    }
    for (const model of newModels) {
      await profilesApi.addModel(profileId, model);
    }
    showFloatingNotice({ title: "已保存档案", tone: "success" });
    await renderWorkspace();
  } catch (error) {
    console.error("save profile failed", error);
    showFloatingNotice({
      title: creating ? "添加档案失败" : "保存档案失败",
      message: "保存失败，请检查填写内容后重试。",
      tone: "danger",
    });
  }
}

async function removeClaudeField(profileId: string, key: string): Promise<void> {
  try {
    const detail = await profilesApi.get(profileId);
    const next = { ...(detail.claude ?? {}) };
    delete next[key];
    await profilesApi.update(profileId, {
      claude: Object.keys(next).length === 0 ? null : next,
    });
    showFloatingNotice({ title: "已移除透传字段", tone: "success" });
    await renderWorkspace();
  } catch (error) {
    console.error("remove passthrough field failed", error);
    showFloatingNotice({
      title: "移除透传字段失败",
      message: "移除失败，请稍后重试。",
      tone: "danger",
    });
  }
}

function addProviderHeaderRow(): void {
  const container = workspace.querySelector<HTMLElement>('[data-role="provider-headers"]');
  if (container === null) return;
  const row = document.createElement("div");
  row.className = "pv-header-row";
  row.dataset.role = "provider-header-row";
  const name = document.createElement("input");
  name.className = "pv-input";
  name.dataset.role = "provider-header-name";
  name.placeholder = language === "zh" ? "Header 名" : "Header name";
  name.autocomplete = "off";
  name.spellcheck = false;
  const value = document.createElement("input");
  value.className = "pv-input";
  value.dataset.role = "provider-header-value";
  value.placeholder = language === "zh" ? "值或 {{sessionId}}" : "Value or {{sessionId}}";
  value.autocomplete = "off";
  value.spellcheck = false;
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "pv-header-remove";
  remove.dataset.action = "remove-provider-header";
  remove.textContent = language === "zh" ? "移除" : "Remove";
  row.append(name, value, remove);
  container.appendChild(row);
  name.focus();
}

function readProviderForm(): {
  name: string;
  baseUrl: string;
  apiKey: string;
  scheme: "x-api-key" | "bearer";
  headers: Readonly<Record<string, string>>;
} {
  const name = workspace.querySelector<HTMLInputElement>("#pv-provider-name")?.value ?? "";
  const baseUrl = workspace.querySelector<HTMLInputElement>("#pv-provider-base-url")?.value ?? "";
  const apiKey = workspace.querySelector<HTMLInputElement>("#pv-provider-api-key")?.value ?? "";
  const checked = workspace.querySelector<HTMLInputElement>('input[name="inferenceGatewayAuthScheme"]:checked');
  const scheme = checked?.value === "bearer" ? "bearer" : "x-api-key";
  const headerEntries: Array<[string, string]> = [];
  const seenHeaders = new Set<string>();
  for (const row of workspace.querySelectorAll<HTMLElement>('[data-role="provider-header-row"]')) {
    const headerName = row.querySelector<HTMLInputElement>('[data-role="provider-header-name"]')?.value.trim() ?? "";
    const headerValue = row.querySelector<HTMLInputElement>('[data-role="provider-header-value"]')?.value.trim() ?? "";
    if (headerName === "" && headerValue === "") continue;
    if (headerName === "" || headerValue === "") {
      throw new Error(language === "zh" ? "Header 名和值需要同时填写。" : "Header name and value must be filled together.");
    }
    const normalizedName = headerName.toLowerCase();
    if (seenHeaders.has(normalizedName)) {
      throw new Error(language === "zh" ? `请求头 ${headerName} 重复。` : `Duplicate header ${headerName}.`);
    }
    seenHeaders.add(normalizedName);
    headerEntries.push([normalizedName, headerValue]);
  }
  return { name, baseUrl, apiKey, scheme, headers: Object.fromEntries(headerEntries) };
}

async function submitProviderForm(creating: boolean): Promise<void> {
  const id = route.detailId ?? "";
  try {
    const form = readProviderForm();
    if (creating) {
      const created = await providersApi.create(form);
      showFloatingNotice({ title: "已添加供应商", tone: "success" });
      navigateRoute({ page: "providers", detailId: created.id }, false);
    } else {
      await providersApi.update(id, form);
      showFloatingNotice({ title: "已保存供应商", tone: "success" });
      await renderWorkspace();
    }
  } catch (error) {
    console.error("save provider failed", error);
    showFloatingNotice({
      title: creating ? "添加供应商失败" : "保存供应商失败",
      message: error instanceof Error ? error.message : "保存失败，请检查填写内容后重试。",
      tone: "danger",
    });
  }
}

interface LimitProfileFormValues {
  readonly profileId: string;
  readonly providerId: string;
  readonly name: string;
  readonly script: string;
  readonly timeoutMs: number;
  readonly enabled: boolean;
  readonly queryIntervalMinutes: number;
}

function readLimitProfileForm(): LimitProfileFormValues | null {
  const section = workspace.querySelector<HTMLElement>('[data-role="limit-profile-form"]');
  if (section === null) return null;
  const value = (role: string): string =>
    section.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-role="${role}"]`)?.value.trim() ??
    "";
  const timeout = Number.parseInt(value("limit-timeout"), 10);
  const intervalText = value("limit-query-interval");
  const queryIntervalMinutes = intervalText === "" ? 5 : Number(intervalText);
  return {
    profileId: section.dataset.limitProfileId ?? "",
    providerId: section.dataset.providerId ?? "",
    name: value("limit-name"),
    script: section.querySelector<HTMLTextAreaElement>('[data-role="limit-script"]')?.value ?? "",
    timeoutMs: Number.isFinite(timeout) ? Math.min(60_000, Math.max(500, timeout)) : 8_000,
    enabled: section.querySelector<HTMLInputElement>('[data-role="limit-enabled"]')?.checked !== false,
    queryIntervalMinutes,
  };
}

async function submitLimitProfile(): Promise<void> {
  const form = readLimitProfileForm();
  if (form === null) return;
  if (form.providerId.length === 0) return;
  try {
    if (form.profileId.length > 0) {
      await limitProfilesApi.update(form.profileId, {
        name: form.name,
        script: form.script,
        timeoutMs: form.timeoutMs,
        enabled: form.enabled,
        queryIntervalMinutes: form.queryIntervalMinutes,
      });
    } else {
      await limitProfilesApi.create({
        name: form.name,
        providerId: form.providerId,
        script: form.script,
        timeoutMs: form.timeoutMs,
        enabled: form.enabled,
        queryIntervalMinutes: form.queryIntervalMinutes,
      });
    }
    showFloatingNotice({ title: "已保存额度查询", tone: "success" });
    await renderWorkspace();
  } catch (error) {
    console.error("save limit profile failed", error);
    showFloatingNotice({
      title: "保存额度查询失败",
      message: error instanceof Error ? error.message : "保存失败，请检查名称与脚本。",
      tone: "danger",
    });
  }
}

function compactAmount(value: number): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}K`;
  return String(value);
}

function formatLimitValue(value: number, unit: string, currency?: string): string {
  if (unit === "percent") return `${value.toFixed(1)}%`;
  if (unit === "currency") return `${compactAmount(value)}${currency === undefined ? "" : ` ${currency}`}`;
  return compactAmount(value);
}

async function testLimitProfile(): Promise<void> {
  const form = readLimitProfileForm();
  const section = workspace.querySelector<HTMLElement>('[data-role="limit-profile-form"]');
  const result = section?.querySelector<HTMLElement>('[data-role="limit-result"]');
  if (form === null || result === null || result === undefined) return;
  result.hidden = false;
  delete result.dataset.tone;
  result.textContent = translator.t("monitor.limit.testTesting");
  try {
    const outcome = await limitProfilesApi.test({
      providerId: form.providerId,
      script: form.script,
      timeoutMs: form.timeoutMs,
    });
    if (!outcome.ok) {
      result.dataset.tone = "error";
      result.textContent = outcome.error ?? translator.t("monitor.limit.testFailed");
      return;
    }
    const parts: string[] = [];
    for (const [key, reading] of Object.entries(outcome.result?.windows ?? {})) {
      if (reading === undefined) continue;
      const unit = reading.unit;
      const value =
        reading.remaining !== undefined
          ? translator.t("monitor.limit.testRemaining", {
              value: formatLimitValue(reading.remaining, unit),
            })
          : reading.used !== undefined
            ? translator.t("monitor.limit.testUsed", {
                value: formatLimitValue(reading.used, unit),
              })
            : reading.limit !== undefined
              ? translator.t("monitor.limit.testLimit", {
                  value: formatLimitValue(reading.limit, unit),
                })
              : reading.resetAt !== undefined
                ? translator.t("monitor.limit.testReset", {
                    value: new Date(reading.resetAt).toLocaleString(),
                  })
                : "";
      if (value.length > 0) parts.push(`${key} ${value}`);
    }
    if (outcome.result?.balance !== undefined) {
      parts.push(
        translator.t("monitor.limit.testBalance", {
          value: formatLimitValue(
            outcome.result.balance.amount,
            "currency",
            outcome.result.balance.currency,
          ),
        }),
      );
    }
    result.dataset.tone = "ok";
    result.textContent =
      parts.length === 0
        ? translator.t("monitor.limit.testEmpty")
        : translator.t("monitor.limit.testOk", { summary: parts.join(" · ") });
  } catch (error) {
    result.dataset.tone = "error";
    result.textContent = error instanceof Error ? error.message : translator.t("monitor.limit.testFailed");
  }
}

function openConfirmDialog(options: ConfirmDialogOptions): void {
  if (confirmOverlay) return;
  const overlay = createConfirmDialog({
    ...options,
    onClose: () => {
      disposeConfirmTrap?.();
      disposeConfirmTrap = null;
      confirmOverlay = null;
      options.onClose?.();
    },
  });
  overlay.dataset.theme = document.documentElement.dataset.theme ?? "light";
  confirmOverlay = overlay;
  document.body.appendChild(overlay);
  disposeConfirmTrap = trapFocus(overlay, { initialFocus: '[data-role="confirm-accept"]' });
}

let profileProviderCache: readonly ProviderOption[] = [];

function countLabel(count: number): string {
  return `${count} ${language === "zh" ? "项" : "items"}`;
}

/** 同步模型区计数：新建页数空白条目，编辑页数已有模型卡片 + 待保存条目。 */
function syncModelCount(host: HTMLElement): void {
  const detail = host.dataset.role === "page-profile-detail";
  const selector = detail
    ? '[data-role="model-item"], [data-role="profile-add-model-entry"]'
    : '[data-role="profile-add-model-entry"]';
  const counter = host.querySelector<HTMLElement>(
    detail ? '[data-role="profile-detail-model-count"]' : '[data-role="profile-add-model-count"]',
  );
  if (counter) counter.textContent = countLabel(host.querySelectorAll(selector).length);
}

/** 编辑页删掉最后一个待保存条目后，把“还没有模型”的空状态补回来。 */
function restoreModelsEmpty(host: HTMLElement): void {
  if (host.dataset.role !== "page-profile-detail") return;
  const list = host.querySelector<HTMLElement>(".profile-models");
  if (!list || list.children.length > 0) return;
  list.insertAdjacentHTML(
    "beforeend",
    `<div class="profiles-gutter"><p class="profile-models-empty">${modelsEmptyText(language)}</p></div>`,
  );
}

function appendAddModelEntry(): void {
  const pageElement = workspace.querySelector<HTMLElement>('[data-role="page-profile-add"]');
  const list = pageElement?.querySelector<HTMLElement>('[data-role="profile-add-model-list"]');
  if (!pageElement || !list) return;
  const index = list.querySelectorAll('[data-role="profile-add-model-entry"]').length;
  list.insertAdjacentHTML("beforeend", renderAddModelEntry(index, language, profileProviderCache));
  syncModelCount(pageElement);
  list
    .querySelector<HTMLElement>(`[data-model-index="${index}"]`)
    ?.querySelector<HTMLInputElement>('[data-field="modelName"]')
    ?.focus();
}

/** 编辑页插入空白模型条目：先落在页面上，点“保存修改”时才写入本机。 */
function appendDetailModelEntry(): void {
  const pageElement = workspace.querySelector<HTMLElement>('[data-role="page-profile-detail"]');
  const list = pageElement?.querySelector<HTMLElement>(".profile-models");
  if (!pageElement || !list) return;
  list.querySelector<HTMLElement>(".profile-models-empty")?.closest<HTMLElement>(".profiles-gutter")?.remove();
  const index = list.children.length;
  const mode = pageElement.dataset.mode === "advanced" ? "advanced" : "standard";
  list.insertAdjacentHTML("beforeend", renderAddModelEntry(index, language, profileProviderCache, mode));
  syncModelCount(pageElement);
  list
    .querySelector<HTMLElement>(`[data-role="profile-add-model-entry"][data-model-index="${index}"]`)
    ?.querySelector<HTMLInputElement>('[data-field="modelName"]')
    ?.focus();
}

/** 同步 Claude 透传计数：已有条目 + 待保存草稿。 */
function syncClaudeCount(host: HTMLElement): void {
  const counter = host.querySelector<HTMLElement>('[data-role="profile-claude-count"]');
  if (!counter) return;
  const rows = host.querySelectorAll('[data-role="claude-field-row"], [data-role="claude-field-entry"]');
  counter.textContent = countLabel(rows.length);
}

/** 删掉透传区最后一条后，把空状态文案补回来。 */
function restoreClaudeEmpty(host: HTMLElement): void {
  const list = host.querySelector<HTMLElement>('[data-role="profile-claude-list"]');
  if (!list || list.children.length > 0) return;
  list.insertAdjacentHTML(
    "beforeend",
    `<p class="profile-claude-empty">${claudeEmptyText(language)}</p>`,
  );
}

/** 编辑页插入透传草稿行：左项右值，点“保存修改”时才合并进 claude 块。 */
function appendClaudeFieldEntry(): void {
  const pageElement = workspace.querySelector<HTMLElement>('[data-role="page-profile-detail"]');
  const list = pageElement?.querySelector<HTMLElement>('[data-role="profile-claude-list"]');
  if (!pageElement || !list) return;
  list.querySelector<HTMLElement>(".profile-claude-empty")?.remove();
  list.insertAdjacentHTML("beforeend", renderClaudeFieldEntry(language));
  syncClaudeCount(pageElement);
  const inputs = list.querySelectorAll<HTMLInputElement>(
    '[data-role="claude-field-entry"] [data-field="claudeKey"]',
  );
  inputs[inputs.length - 1]?.focus();
}

async function openSettings(detail: OpenSettingsDetail): Promise<void> {
  settingsOverlay?.remove();
  settingsOverlay = null;

  const sourcesResult = await bridge?.usage?.getSources?.();
  const usageSources =
    sourcesResult !== undefined && sourcesResult.ok && Array.isArray(sourcesResult.value)
      ? sourcesResult.value
      : [];
  const configResult = await bridge?.usage?.getConfig?.();
  const usageSyncInterval =
    configResult !== undefined && configResult.ok && configResult.value !== undefined
      ? configResult.value.syncIntervalMinutes
      : undefined;
  const usageTimezone =
    configResult !== undefined && configResult.ok && configResult.value !== undefined
      ? configResult.value.timezone
      : undefined;


  let tokenLimitSettings: TokenLimitSettingsDto | undefined;
  try {
    tokenLimitSettings = await tokenLimitApi.get();
  } catch {
    tokenLimitSettings = undefined;
  }

  let autoModeSettings: AutoModeSettingsDto | undefined;
  try {
    autoModeSettings = await autoModeApi.get();
  } catch {
    autoModeSettings = undefined;
  }
  let autoModeProviders: readonly ProviderSummary[] | undefined;
  try {
    autoModeProviders = await providersApi.list();
  } catch {
    autoModeProviders = undefined;
  }
  let autoModeModelCandidates: Record<string, string[]> | undefined;
  try {
    autoModeModelCandidates = await collectAutoModeModelCandidates(
      await profilesApi.list(),
      (id) => profilesApi.get(id),
    );
  } catch {
    autoModeModelCandidates = undefined;
  }

  const overlay = createSettingsModal({
    language,
    usageSources,
    usageSyncInterval,
    usageTimezone,
    ...(tokenLimitSettings === undefined ? {} : { tokenLimit: tokenLimitSettings }),
    onSaveTokenLimit: async (settings) => {
      try {
        const value = await tokenLimitApi.save(settings);
        return { ok: true, value };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : language === "zh" ? "保存失败。" : "Could not save." };
      }
    },
    autoMode: autoModeSettings,
    autoModeProviders,
    autoModeModelCandidates,
    onSaveAutoMode: async (settings) => {
      try {
        const value = await autoModeApi.save(settings);
        return { ok: true, value };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : language === "zh" ? "保存失败。" : "Could not save." };
      }
    },
    onSaveUsageTimezone: async (timezone) => {
      const current = await bridge?.usage?.getConfig?.();
      if (current === undefined || !current.ok || current.value === undefined) {
        return { ok: false, error: language === "zh" ? "保存失败。" : "Save failed." };
      }
      const result = await bridge?.usage?.saveConfig?.({
        timezone,
        syncIntervalMinutes: current.value.syncIntervalMinutes,
      });
      if (result === undefined || !result.ok || result.value === undefined) {
        return {
          ok: false,
          error:
            result?.error?.message ?? (language === "zh" ? "保存失败。" : "Save failed."),
        };
      }
      return { ok: true, value: result.value.timezone };
    },
    onSaveUsageInterval: async (minutes) => {
      const current = await bridge?.usage?.getConfig?.();
      if (current === undefined || !current.ok || current.value === undefined) {
        return { ok: false, error: language === "zh" ? "保存失败。" : "Save failed." };
      }
      const result = await bridge?.usage?.saveConfig?.({
        timezone: current.value.timezone,
        syncIntervalMinutes: minutes,
      });
      if (result === undefined || !result.ok || result.value === undefined) {
        return {
          ok: false,
          error:
            result?.error?.message ?? (language === "zh" ? "保存失败。" : "Save failed."),
        };
      }
      return { ok: true, value: result.value.syncIntervalMinutes };
    },
    pickUsageDirectory: async () => {
      const result = await bridge?.dialog?.pickDirectory?.();
      return result !== undefined && result.ok ? (result.value ?? null) : null;
    },
    onSaveUsageSources: async (sources) => {
      const result = await bridge?.usage?.saveSources?.(sources);
      if (result === undefined) {
        return { ok: false, error: language === "zh" ? "保存失败。" : "Save failed." };
      }
      if (!result.ok) {
        return { ok: false, error: result.error?.message ?? (language === "zh" ? "保存失败。" : "Save failed.") };
      }
      return { ok: true, sources: result.value ?? sources };
    },
    initialTheme: theme.getPreference(),
    initialSection: detail.section,
    clientInfo,
    launchAtLogin: systemSettings.launchAtLogin,
    backgroundOnClose: systemSettings.backgroundOnClose,
    hideDock: systemSettings.hideDock,
    onLaunchAtLoginChange: (value) => {
      systemSettings = { ...systemSettings, launchAtLogin: value };
      void bridge?.system?.setLaunchAtLogin?.(value);
    },
    onBackgroundOnCloseChange: (value) => {
      systemSettings = { ...systemSettings, backgroundOnClose: value };
      void bridge?.system?.setBackgroundOnClose?.(value);
    },
    onHideDockChange: (value) => {
      systemSettings = { ...systemSettings, hideDock: value };
      void bridge?.system?.setHideDock?.(value);
    },
    customName: userIdentity.name,
    localUsername: localClientInfo.username ?? "",
    avatar: userIdentity.avatar,
    pickAvatarFile: () => bridge?.pickAvatarFile?.() ?? Promise.resolve(null),
    onUsernameChange: updateUserName,
    onAvatarChange: updateUserAvatar,
    onThemeChange: (mode: SettingsTheme) => {
      theme.setPreference(mode);
      overlay.dataset.theme = theme.getResolved();
      syncNativeTheme(mode);
    },
    onClose: () => {
      if (settingsOverlay === overlay) settingsOverlay = null;
    },
  });
  // 设置弹窗按自身 data-theme 解析颜色，显式同步一次，避免系统暗色覆盖应用内选择。
  overlay.dataset.theme = theme.getResolved();
  settingsOverlay = overlay;
  document.body.appendChild(overlay);
}

function applyTheme(resolved: ResolvedTheme): void {
  document.documentElement.dataset.theme = resolved;
}

function syncNativeTheme(preference: ThemePreference): void {
  try {
    const pending = bridge?.setTheme?.(preference);
    if (pending && typeof pending.catch === "function") {
      void pending.catch(() => {
        // 没有主进程处理器时保持 DOM 主题即可。
      });
    }
  } catch {
    // 没有 preload（浏览器预览）时保持 DOM 主题即可。
  }
}

function readLanguage(): Language {
  try {
    const stored = globalThis.localStorage?.getItem(LANGUAGE_STORAGE_KEY);
    if (isLanguage(stored)) return stored;
  } catch {
    // localStorage 不可用时保持默认语言。
  }
  return "en";
}

function persistLanguage(value: Language): void {
  try {
    globalThis.localStorage?.setItem(LANGUAGE_STORAGE_KEY, value);
  } catch {
    // 忽略隐私模式下的写入失败。
  }
}

function readClientInfo(): ClientInfo {
  const base = normalizeClientInfo(bridge?.clientInfo);
  if (base.username) return base;
  try {
    const username = bridge?.getUsername?.();
    if (typeof username === "string" && username.trim().length > 0) {
      return { ...base, username: username.trim() };
    }
  } catch {
    // preload 不可用时只显示本地账户空白。
  }
  return base;
}

async function loadClientInfoFromBridge(): Promise<void> {
  if (typeof bridge?.getClientInfo !== "function") return;
  try {
    const next = normalizeClientInfo(await bridge.getClientInfo());
    if (Object.keys(next).length === 0) return;
    localClientInfo = { ...localClientInfo, ...next };
    clientInfo = withCustomName(localClientInfo);
    renderSidebarView();
  } catch {
    // 客户端信息只用于展示，读取失败不阻塞界面。
  }
}
