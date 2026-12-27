import type {
  AutoModeSettingsDto,
  ProfileDetail,
  ProfileSummary,
  ProviderSummary,
} from "../../ui/shared/ipc.ts";

export const AUTO_MODE_PANEL_TIMEOUT_MIN_MS = 500;
export const AUTO_MODE_PANEL_TIMEOUT_MAX_MS = 60_000;
export const AUTO_MODE_PANEL_TIMEOUT_DEFAULT_MS = 30_000;

export interface AutoModePanelOptions {
  readonly language: "zh" | "en";
  readonly autoMode?: AutoModeSettingsDto;
  readonly autoModeProviders?: readonly ProviderSummary[];
  readonly autoModeModelCandidates?: Readonly<Record<string, readonly string[]>>;
  readonly onSaveAutoMode?: (
    settings: AutoModeSettingsDto,
  ) => Promise<{ ok: boolean; value?: AutoModeSettingsDto; error?: string }>;
}

export interface AutoModePanelCopy {
  readonly title: string;
  readonly hint: string;
  readonly enabledLabel: string;
  readonly enabledHint: string;
  readonly providerLabel: string;
  readonly providerHint: string;
  readonly providerPlaceholder: string;
  readonly providerInvalid: string;
  readonly modelLabel: string;
  readonly modelHint: string;
  readonly timeoutLabel: string;
  readonly timeoutHint: string;
  readonly needConfigError: string;
  readonly modelRequiredError: string;
  readonly saveError: string;
}

export const AUTOMODE_PANEL_COPY: Record<"zh" | "en", AutoModePanelCopy> = {
  zh: {
    title: "Auto mode 安全审查",
    hint: "全局实验功能，默认关闭；保存后重启网关生效。分类器调用按所选供应商 API 计费，规则与待评工具参数完整送审。",
    enabledLabel: "启用 Auto mode 安全审查",
    enabledHint: "开启前请先配置分类器供应商与上游真实模型 ID；保存后需在档案页重启 Shipcat 网关。",
    providerLabel: "分类器供应商",
    providerHint: "只存供应商 ID，不复制密钥；候选模型来自本地档案中的该供应商模型。",
    providerPlaceholder: "请选择供应商",
    providerInvalid: "原供应商已失效，请重新选择",
    modelLabel: "上游真实模型 ID",
    modelHint: "填写供应商侧真实模型名（如 deepseek-chat），不是档案路由别名。",
    timeoutLabel: "分类器超时（毫秒）",
    timeoutHint: "500–60000 毫秒的整数，默认 30000；超时后返回 unavailable(timeout)，不自动放行。",
    needConfigError: "开启前请先选择分类器供应商并填写上游模型 ID",
    modelRequiredError: "Auto mode 开启时模型 ID 不能为空",
    saveError: "保存失败，请重试。",
  },
  en: {
    title: "Auto mode safety checks",
    hint: "Global experimental feature, off by default; restart the gateway after saving to apply changes. Classifier calls are billed by the selected provider.",
    enabledLabel: "Enable Auto mode safety checks",
    enabledHint: "Select a classifier provider and upstream model first; restart the Shipcat gateway from Profiles to apply.",
    providerLabel: "Classifier provider",
    providerHint: "Only the provider ID is stored, never keys. Model suggestions come from local profiles.",
    providerPlaceholder: "Select a provider",
    providerInvalid: "Previous provider is no longer available; choose again",
    modelLabel: "Upstream model ID",
    modelHint: "Use the provider's real model ID (e.g. deepseek-chat), not the client route alias.",
    timeoutLabel: "Classifier timeout (ms)",
    timeoutHint: "Integer between 500 and 60000 ms, default 30000. Timeouts return unavailable(timeout) and never auto-approve.",
    needConfigError: "Choose a classifier provider and enter an upstream model ID before turning this on",
    modelRequiredError: "Model ID cannot be empty while Auto mode checks are enabled",
    saveError: "Could not save. Try again.",
  },
};

let panelSeq = 0;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export async function collectAutoModeModelCandidates(
  profiles: readonly ProfileSummary[],
  loadDetail: (id: string) => Promise<ProfileDetail>,
): Promise<Record<string, string[]>> {
  const sets = new Map<string, Set<string>>();
  for (const summary of profiles) {
    if (summary.mode === "readOnly") continue;
    let detail: ProfileDetail;
    try {
      detail = await loadDetail(summary.id);
    } catch {
      continue;
    }
    for (const model of detail.models) {
      if (!isNonEmptyString(model.provider)) continue;
      const candidate =
        typeof model.upstreamModel === "string" && model.upstreamModel.trim() !== ""
          ? model.upstreamModel.trim()
          : model.name;
      let bucket = sets.get(model.provider);
      if (bucket === undefined) {
        bucket = new Set<string>();
        sets.set(model.provider, bucket);
      }
      if (candidate !== "") bucket.add(candidate);
    }
  }
  return Object.fromEntries([...sets].map(([providerId, values]) => [providerId, [...values].sort()]));
}

export function createAutoModeSettingsSection(
  pane: HTMLElement,
  options: AutoModePanelOptions,
): void {
  const copy = AUTOMODE_PANEL_COPY[options.language] ?? AUTOMODE_PANEL_COPY.en;
  const create = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className?: string,
  ): HTMLElementTagNameMap[K] => {
    const element = document.createElement(tag);
    if (className !== undefined) element.className = className;
    return element;
  };

  const section = create("section", "ch-settings-section");
  section.setAttribute("data-role", "auto-mode-section");
  pane.appendChild(section);

  const head = create("div", "ch-settings-section-head");
  const heading = create("h3", "ch-settings-section-heading");
  heading.textContent = copy.title;
  const hint = create("p", "ch-settings-section-hint");
  hint.textContent = copy.hint;
  head.append(heading, hint);
  section.appendChild(head);

  const createRow = (title: string, rowHint: string, role: string): { row: HTMLElement; control: HTMLElement } => {
    const row = create("div", "ch-settings-row");
    row.setAttribute("data-role", role);
    const main = create("div", "ch-settings-row-main");
    const titleEl = create("h4", "ch-settings-row-title");
    titleEl.textContent = title;
    const hintEl = create("p", "ch-settings-row-hint");
    hintEl.textContent = rowHint;
    main.append(titleEl, hintEl);
    const control = create("div", "ch-settings-row-control");
    row.append(main, control);
    section.appendChild(row);
    return { row, control };
  };

  let autoModeState: AutoModeSettingsDto = options.autoMode ?? {
    enabled: false,
    providerId: null,
    model: "",
    timeoutMs: AUTO_MODE_PANEL_TIMEOUT_DEFAULT_MS,
  };
  let committedState: AutoModeSettingsDto = { ...autoModeState };
  let draftVersion = 0;
  let lastSentVersion = -1;
  let saveChain: Promise<void> = Promise.resolve();

  const errorEl = create("p", "ch-settings-error");
  errorEl.setAttribute("data-role", "auto-mode-error");
  errorEl.hidden = true;

  const showError = (message: string): void => {
    errorEl.textContent = message;
    errorEl.hidden = false;
  };
  const clearError = (): void => {
    errorEl.hidden = true;
  };

  let switchControl: { button: HTMLButtonElement; setChecked(value: boolean): void } | null = null;
  const enabledRow = createRow(copy.enabledLabel, copy.enabledHint, "auto-mode-enabled-row");
  switchControl = createPanelSwitch("auto-mode-enabled", copy.enabledLabel, autoModeState.enabled, async (enabled) => {
    if (enabled && (autoModeState.providerId === null || autoModeState.model.trim() === "")) {
      showError(copy.needConfigError);
      return false;
    }
    autoModeState = { ...autoModeState, enabled };
    draftVersion += 1;
    syncControls();
    await enqueueSave();
    return autoModeState.enabled;
  });
  enabledRow.control.appendChild(switchControl.button);

  const providerRow = createRow(copy.providerLabel, copy.providerHint, "auto-mode-provider-row");
  const providerSelect = create("select", "ch-settings-select");
  providerSelect.setAttribute("data-role", "auto-mode-provider");
  providerRow.control.appendChild(providerSelect);

  const modelRow = createRow(copy.modelLabel, copy.modelHint, "auto-mode-model-row");
  const modelInput = create("input", "harbor-input ch-settings-input");
  modelInput.type = "text";
  const listId = `auto-mode-model-list-${++panelSeq}`;
  modelInput.setAttribute("list", listId);
  modelInput.setAttribute("data-role", "auto-mode-model");
  const datalist = create("datalist");
  datalist.id = listId;
  datalist.setAttribute("data-role", "auto-mode-model-list");
  modelRow.control.append(modelInput, datalist);

  const timeoutRow = createRow(copy.timeoutLabel, copy.timeoutHint, "auto-mode-timeout-row");
  const timeoutInput = create("input", "harbor-input ch-settings-input ch-settings-input--number");
  timeoutInput.type = "number";
  timeoutInput.min = String(AUTO_MODE_PANEL_TIMEOUT_MIN_MS);
  timeoutInput.max = String(AUTO_MODE_PANEL_TIMEOUT_MAX_MS);
  timeoutInput.step = "500";
  timeoutInput.setAttribute("data-role", "auto-mode-timeout");
  timeoutRow.control.appendChild(timeoutInput);

  section.appendChild(errorEl);

  const renderDatalist = (): void => {
    for (const child of Array.from(datalist.children)) (child as HTMLElement).remove();
    const candidates =
      autoModeState.providerId === null
        ? []
        : (options.autoModeModelCandidates?.[autoModeState.providerId] ?? []);
    for (const candidate of candidates) {
      const option = create("option");
      option.value = candidate;
      option.setAttribute("value", candidate);
      datalist.appendChild(option);
    }
  };

  const renderProviderOptions = (): void => {
    for (const child of Array.from(providerSelect.children)) (child as HTMLElement).remove();
    const addOption = (value: string, label: string): void => {
      const option = create("option");
      option.value = value;
      option.setAttribute("value", value);
      option.textContent = label;
      providerSelect.appendChild(option);
    };
    addOption("", copy.providerPlaceholder);
    const providers = options.autoModeProviders ?? [];
    for (const provider of providers) addOption(provider.id, provider.name);
    const currentId = autoModeState.providerId;
    if (currentId !== null && currentId !== "" && !providers.some((p) => p.id === currentId)) {
      addOption(currentId, copy.providerInvalid);
    }
  };

  function syncControls(): void {
    switchControl?.setChecked(autoModeState.enabled);
    renderProviderOptions();
    providerSelect.value = autoModeState.providerId ?? "";
    modelInput.value = autoModeState.model;
    modelInput.disabled = autoModeState.providerId === null;
    timeoutInput.value = String(autoModeState.timeoutMs);
    renderDatalist();
  }

  function enqueueSave(): Promise<void> {
    const run = saveChain.then(runOneSave);
    saveChain = run.catch(() => {});
    return run;
  }

  async function runOneSave(): Promise<void> {
    if (draftVersion === lastSentVersion) return;
    lastSentVersion = draftVersion;
    const sentVersion = draftVersion;
    const next: AutoModeSettingsDto = { ...autoModeState };
    if (options.onSaveAutoMode === undefined) {
      committedState = next;
      syncControls();
      clearError();
      return;
    }
    try {
      const result = await options.onSaveAutoMode(next);
      if (!result.ok) {
        if (draftVersion === sentVersion) {
          autoModeState = { ...committedState };
          syncControls();
          showError(result.error ?? copy.saveError);
        }
        return;
      }
      committedState = { ...(result.value ?? next) };
      if (draftVersion === sentVersion) autoModeState = { ...committedState };
      syncControls();
      clearError();
    } catch {
      if (draftVersion === sentVersion) {
        autoModeState = { ...committedState };
        syncControls();
        showError(copy.saveError);
      }
    }
  }

  providerSelect.addEventListener("change", () => {
    const value = providerSelect.value;
    autoModeState = {
      ...autoModeState,
      providerId: value === "" ? null : value,
      ...(value === "" ? { enabled: false } : {}),
    };
    draftVersion += 1;
    if (value === "") switchControl?.setChecked(false);
    syncControls();
    void enqueueSave();
  });

  modelInput.addEventListener("change", () => {
    const trimmed = modelInput.value.trim();
    if (autoModeState.enabled && trimmed === "") {
      showError(copy.modelRequiredError);
      modelInput.value = autoModeState.model;
      return;
    }
    autoModeState = { ...autoModeState, model: trimmed };
    draftVersion += 1;
    syncControls();
    void enqueueSave();
  });

  timeoutInput.addEventListener("change", () => {
    const raw = Number(timeoutInput.value);
    if (!Number.isInteger(raw) || raw < AUTO_MODE_PANEL_TIMEOUT_MIN_MS || raw > AUTO_MODE_PANEL_TIMEOUT_MAX_MS) {
      showError(copy.timeoutHint);
      timeoutInput.value = String(autoModeState.timeoutMs);
      return;
    }
    autoModeState = { ...autoModeState, timeoutMs: raw };
    draftVersion += 1;
    syncControls();
    void enqueueSave();
  });

  syncControls();
}

function createPanelSwitch(
  role: string,
  label: string,
  checked: boolean,
  onChange: (value: boolean) => Promise<boolean>,
): { button: HTMLButtonElement; setChecked(value: boolean): void } {
  const button = document.createElement("button");
  button.type = "button";
  button.tabIndex = 0;
  button.className = "ch-settings-switch";
  button.setAttribute("role", "switch");
  button.setAttribute("data-role", role);
  button.setAttribute("aria-label", label);
  let on = checked;
  const setChecked = (value: boolean): void => {
    on = value;
    button.setAttribute("aria-checked", on ? "true" : "false");
  };
  setChecked(checked);
  button.addEventListener("click", () => {
    on = !on;
    button.setAttribute("aria-checked", on ? "true" : "false");
    void onChange(on).then((final) => {
      if (typeof final === "boolean") setChecked(final);
    });
  });
  return { button, setChecked };
}
