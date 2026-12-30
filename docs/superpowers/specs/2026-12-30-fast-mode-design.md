# Shipcat Fast mode 设计

> 日期：2026-12-30
> 状态：设计已确认，供实现直接执行
> 协议边界：Anthropic Messages（`POST /v1/messages`）请求体 `speed` 字段、模型发现 `inferenceModels` 与网关 `/v1/models`
> 目标读者：档案与持久化、网关、主进程服务与设置页 UI、测试实现者

## 1. 背景与官方协议

### 1.1 背景与目标

Claude Desktop 在 Code 标签页提供 Fast mode（同等模型质量、更高输出速度、更高计费单价）。Desktop 侧 3P 更新日志说明：第三方/网关模型要在 Code 标签页提供 Fast mode，需要在 profile 的 `inferenceModels` 条目上设置 `supportsFastMode`。请求到达 Anthropic Messages API 时，Fast mode 通过请求体顶层字段 `speed: "fast"` 表达。

Shipcat 的用户场景是：开启 Fast mode 后客户端发出带 `speed: "fast"` 的请求，Shipcat 除了透传原生 `speed` 参数（原生 Fast），还需要支持“检测到 Fast 参数后，网关把路由目标改成另一个上游模型”的方式（独立 Fast 模型 ID），并已在讨论中确认同时支持两种形态。

本设计目标（已确认方案）：

1. 模型条目支持 `supportsFastMode?: boolean` 能力发布，让 Desktop 模型清单与网关 `/v1/models` 能声明某模型支持 Fast mode。
2. 高级配置（advanced）模型条目支持可选扩展字段 `fastUpstreamModel?: string`，配置独立的 Fast 上游模型 ID。
3. 网关 `planUpstream` 在请求 `speed === "fast"` 且目标路由配置了 `fastUpstreamModel` 时，把上游 `model` 改为 `fastUpstreamModel` 并删除请求体中的 `speed`；其余情况一律沿用 `upstreamModel` 并保留原 `speed`。
4. 能力发布与实际路由解耦：不维护模型白名单，不自动重试，不在上游失败时自动降级普通模式。

### 1.2 官方协议要点

依据官方 Fast mode 文档（链接见 1.4）核对到的协议事实：

- **原生 Fast 参数**：`POST /v1/messages` 请求体顶层携带 `speed: "fast"`。部分研究预览模型还需要 `anthropic-beta` 中的 `fast-mode-2026-02-01` beta 值（Shipcat 网关现有逻辑已原样透传客户端 `anthropic-beta` 头，本设计不改动 beta 头处理）。
- **响应侧标记**：非流式响应（以及流式最终 `message_delta` 对应的 `usage` 信息）中，`usage.speed` 表示本次实际运行的速度（`"fast"` 或 `"standard"`）。Shipcat 只透传上游返回的 `usage`，不自行编造或覆盖 `usage.speed`。
- **错误与限流**：不支持 Fast mode 的模型返回错误；超出 Fast mode 速率限制、爬坡限制或容量时返回 `429` 或 `529`，并可能携带 `retry-after` 与 `anthropic-fast-*` 系列限流响应头。官方 SDK/客户端可以按 `retry-after` 重试或去掉 `speed` 后回退普通速度——**这些重试与回退属于客户端行为，Shipcat 网关不代做**。
- **Desktop 能力开关**：Desktop 更新日志明确 `inferenceModels` 条目的 `supportsFastMode` 用于向 Code 标签页提供 Fast mode 入口；Claude Code 文档说明客户端自身在部分平台上按供应商能力做 `/fast` 可用性检查，网关侧只需按协议提供能力与转发，不干预客户端内部开关状态机。
- **Microsoft Foundry 的独立 `-fast` 模型 ID（官方平台特例）**：在 Claude in Microsoft Foundry 上，Fast mode 不是通过 `speed` 字段开启，而是使用独立的模型 ID 部署（如 `claude-fable-5-2-fast`、`claude-mythos-5-2-fast`、`claude-opus-5-5-fast`）。向这类 Fast 部署发送请求时**必须省略 `speed`**，因为部署会对它不支持的 `speed` 值报错（例如普通 `claude-opus-5-5` 部署会拒绝 `"fast"`）。
  - **通用性说明**：Foundry 的独立 `-fast` ID 只是官方平台特例。Shipcat 的 `fastUpstreamModel` **不是 Foundry 专用分支，也不绑定 Foundry 域名或模型名**；任何采用“独立模型 ID 区分 Fast/普通推理”的供应商（例如自建网关、第三方兼容服务用另一个模型 ID 表示加速通道），都可以在 advanced 模型条目上配置 `fastUpstreamModel`，利用同一条“命中映射则换 `model` 并删 `speed`”规则工作。

### 1.3 非目标与边界

- 不做自动降级：Fast 请求被上游以 4xx/5xx 拒绝（含 429/529）时，Shipcat 不把请求改回普通 `upstreamModel`、不剥 `speed` 重发、不改状态码或错误体。
- 不做网关侧重试：不新增超时重发、容量重试或跨模型重试逻辑（客户端 SDK 自己的重试不在网关控制内）。
- 不内置模型白名单或供应商白名单：不校验 `name`、`upstreamModel` 或 `fastUpstreamModel` 是否属于官方公布的某几个 Claude 型号；是否允许开启 Fast 完全由配置决定，实际可用性由上游响应决定。
- 不改协议形态：只处理 Anthropic Messages HTTP JSON 请求体顶层 `speed` 字段，不做 OpenAI/Bedrock 等其他协议转换，不解析或改写 `messages` 内部结构。
- 不做配置热读取：遵循 Shipcat 启动期快照约定，运行期路由表只读；修改模型配置后按现有档案同步与网关启动/`reload()` 流程生效。
- 本设计文档只定义契约与行为，不展开逐步实现排期。

### 1.4 官方参考链接

1. Anthropic Messages API Fast mode（`speed` 参数、`usage.speed`、错误与重试/回退、Microsoft Foundry `-fast` ID 与省略 `speed` 规则、Availability）：https://platform.claude.com/docs/en/build-with-claude/fast-mode
2. Claude Code Fast mode（`/fast` 开关、计费与供应商限制、代理/网关后的可用性检查与限流回退行为）：https://code.claude.com/docs/en/fast-mode
3. Claude Desktop 更新日志（3P `inferenceModels[].supportsFastMode` 条目说明，位于 2026-12-28/29 版本条目的 **3P** 段）：https://claude.com/docs/cowork/changelog?open_in_browser=1

## 2. 现状审计（源码核对）

以下结论已对照当前工作分支源码核实：

- **领域类型**（`core/types.ts`）：
  - `ModelEntry`（35–54 行）镜像 Desktop `inferenceModels` 条目，已有 `supports1m`、`prefer1m` 等可选布尔字段；`StandardModelEntry`（61–64 行）增加 `provider`；`AdvancedModelEntry`（71–76 行）增加 `provider` 与必填 `upstreamModel`。目前两者均无 `supportsFastMode` / `fastUpstreamModel`。
- **去程路由**（`core/gateway/3-route-out/index.ts`）：
  - `RouteEntry`（37–41 行）只有 `name/provider/upstreamModel`；`RouteTarget`（24–31 行）含 `upstreamModel` 等字段；`buildRoutes`（86–113 行）按条目构建只读 `RouteTable`。
  - `planUpstream`（123–167 行）解析 JSON 后按 `parsed.model` 查路由，当前唯一改写为 `const rewritten = { ...parsed, model: target.upstreamModel }`（149 行），随后 `JSON.stringify` 重算 body 与 `content-length`（150、156–164 行）。请求体里的 `speed` 目前原样透传，但无法切换到另一个上游模型 ID。
  - `UpstreamPlan.requestModel` 固定记录客户端原始别名 `alias`（165 行）；`POST /v1/messages` 与 `/v1/messages/count_tokens` 共用 `planUpstream`。
- **模型发现与 profile 生成**：
  - `core/gateway/models/index.ts` 的 `modelsResponse`（15–43 行）输出 `type/id/display_name/created_at`，可选 `description` 与 `supports1m`（33 行：`if (entry.supports1m === true) item.supports1m = true`），尚未输出 `supportsFastMode`。
  - `core/archive/generate/index.ts` 的 `advancedEntryOf`（26–29 行）解构剔除 `provider`、`upstreamModel`、`descriptionOverride` 后展开 `...rest`；`standardEntryOf`（32–35 行）剔除 `provider`、`descriptionOverride` 后展开 `...rest`。因此加在 `ModelEntry` 上的 `supportsFastMode` 会自动进入 Desktop `inferenceModels`，而 `fastUpstreamModel` 必须在 `advancedEntryOf` 中显式剔除才不会泄漏给 Desktop。
- **sidecar 持久化与校验**（`core/archive/profiles/index.ts`）：
  - `ProfileEntryInput`（108–124 行）显式列出可写入字段；`buildEntry`（433–446 行）**按键名白名单逐个复制**（“可选字段不设就不写入”），未知键直接丢弃。
  - core 层 `updateEntry`（938 行起，`models[idx] = built`）与 `addEntry`（908 行起，`models.push(built)`）都用 `buildEntry(entry)` 产出的新对象**整体替换/追加条目**；UI 经 IPC 调用的服务层入口是 `ui/main/services/profiles.ts` 的 `updateModel`（151 行）与 `addModel`（145 行）。因此两个新字段若不进 `ProfileEntryInput` 与 `buildEntry`（以及服务层 `modelInput`），用户每次在界面编辑保存任意模型字段都会把它们丢掉。
  - `validateEntryForMode`（453–483 行）负责 mode 级校验；`readOnly` 由 `assertWritable`（423–430 行）拒绝一切条目写入，但导入镜像的 `ReadOnlyProfile.inferenceModels` 本身类型为 `ModelEntry[]`，可原样承载 `supportsFastMode`。
- **网关启动入参**：
  - `GatewayOptions.entries` 类型已是 `readonly AdvancedModelEntry[]`（`core/gateway/0-server/index.ts:37`），`/v1/models` 与 `buildRoutes` 共用这一份 `opts.entries`（103、191 行）；`ui/main/services/gateway.ts:61` 与 `scripts/gateway-run.ts:34` 均直接传入 `profile.inferenceModels`。因此只要 `AdvancedModelEntry` 与 `RouteEntry`/`RouteTarget` 带上可选字段，`entries` 传递链路无需改签名。
- **UI DTO、服务映射与表单**（多处显式字段拷贝，缺一处即丢字段）：
  - `ui/shared/ipc.ts`：`ModelEntry` DTO（51–67 行）、`ModelInput`（69–81 行）均为显式字段列表（注意这里的接口名 `ModelEntry` 是 IPC DTO，与 `core/types.ts` 同名类型不同文件）。
  - `ui/main/services/profiles.ts`：`mapModels`（25–43 行，sidecar → DTO）与 `modelInput`（91–105 行，DTO 输入 → `core.profiles` 入参）逐字段展开拷贝。
  - `ui/renderer/pages/profiles.ts`：`ProfileModelDraft`（约 212 行附近）、`Copy` 文案接口与中英两份 `COPY`（约 276、342 行）、新建模型表单（565–586 行，`upstreamModel` 在 584 行位于 `.profile-add-advanced` 容器内）、详情模型表单（894–904 行，`upstreamModel` 在 898 行仅 `profile.mode === "advanced"` 时渲染，`supports1m` 开关在 899 行，`readOnly` 通过 `disabled` 禁用控件）。
  - `ui/renderer/app.ts`：`profileModelDraft`（1275–1294 行）与 `readModelForm`（1597–1615 行，读取 `data-field="..."` 的 checkbox/input 生成 `ModelInput`）都是显式字段映射；详情页保存循环对每个既有条目调用 `profilesApi.updateModel`（1691 行），新建条目调用 `addModel`（1694 行）。
- **同步与一致性门禁**：
  - `core/check/gate.ts` 按生成后的 Desktop profile 与 Claude 侧实际 profile 逐字段比对（`Diff.key` 形如 `inferenceModels[0].maxEffort`），`supportsFastMode` 进入生成结果后会自然纳入门禁比对；未同步就启动 advanced 网关会被现有 `GatewayService` 的 `gate.ok` 检查（`ui/main/services/gateway.ts:52-59`）拦下并提示先同步，行为符合现状。
  - `core/sync/plan.ts` 的 `MODEL_FIELDS`（72–81 行）、`core/sync/apply.ts` 的 `BOOLEAN_FIELDS`（41 行）与 `ui/renderer/sync/sync-modal.ts` 的 `FIELD_LABELS`（96–112 行）是同步差异比对/写回的显式字段清单；若希望同步弹窗能显示并写回 `supportsFastMode` 差异，这三处需按 `supports1m` 同模式补入 `supportsFastMode`。`fastUpstreamModel` 不进 Desktop profile，**不加入**这三处。

## 3. 配置契约与职责边界

### 3.1 新增字段定义

在 `core/types.ts` 中：

| 字段 | 所在接口 | 类型 | 含义与作用域 | 写入 Desktop profile | 写入网关 `/v1/models` |
| --- | --- | --- | --- | --- | --- |
| `supportsFastMode` | `ModelEntry`（`StandardModelEntry`、`AdvancedModelEntry` 继承，`ReadOnlyProfile` 的 `ModelEntry` 亦可原样承载） | `boolean`（可选） | **能力发布标志**：告诉 Desktop / 客户端“该模型条目提供 Fast mode 入口”。Desktop profile 原样写入布尔值；网关 `/v1/models` 仅在 `=== true` 时发布 | 是，`true` 或显式设置的 `false` 均由 `...rest` 原样写入 `inferenceModels` 条目；未设置则不写该键（见 4.3） | 是，仅当 `=== true` 时输出 `supportsFastMode: true`；未设置或 `false` 不输出该键（与 `supports1m` 同写法） |
| `fastUpstreamModel` | `AdvancedModelEntry`（不进 `ModelEntry` / `StandardModelEntry`） | `string`（可选，非空上游模型 ID） | **实际映射规则（Shipcat 自有 sidecar 扩展键）**：当请求 `speed === "fast"` 时把上游 `model` 改为该值并删除 `speed`；留空/未设置则不做模型切换 | **否**，生成 Desktop profile 时必须删除 | **否**，`/v1/models` 不输出该字段 |

`ProfileEntryInput`（`core/archive/profiles/index.ts`）同步增加：

```ts
readonly supportsFastMode?: boolean;
readonly fastUpstreamModel?: string; // 仅 advanced 使用；standard 传入非 undefined 值视为校验错误
```

### 3.2 两个字段的职责分离（重要）

- `supportsFastMode` **只管“看不看得见、能不能开”**，不参与 `planUpstream` 的路由计算：
  - 网关路由分支**绝不检查** `target.supportsFastMode`（`RouteTarget` 甚至不需要携带该字段，除非调用方顺手透传，判定逻辑也不得读取它）。
  - 即使 `supportsFastMode` 未开启或 `false`，只要请求确实带了 `speed: "fast"` 且路由配置了 `fastUpstreamModel`，网关照样执行 Fast ID 映射；反之，只开 `supportsFastMode` 而不配 `fastUpstreamModel` 时，走原生 `speed` 透传。
  - 这样 `readOnly` 镜像或手工写入 sidecar 的 `supportsFastMode` 也只做能力展示，不会意外触发模型替换。
- `fastUpstreamModel` **只管“带 `speed: "fast"` 时打到哪个上游 ID”**，不影响 Desktop 是否显示 Fast 开关：
  - 想让用户在 Desktop 里方便地打开 Fast mode，把 `supportsFastMode` 设为 `true`（标准配置也可只开它来使用原生 `speed`）。
  - 想让某个独立上游模型 ID 承接 Fast 流量（不限于 Foundry，也不限定 `-fast` 后缀命名），在 advanced 条目填 `fastUpstreamModel`。
  - 典型组合：原生 Fast（`supportsFastMode: true`、`fastUpstreamModel` 留空 → 上游收到 `upstreamModel` + `speed: "fast"`）；独立 Fast ID（`supportsFastMode: true`、`fastUpstreamModel: "<fast-id>"` → 上游收到 `<fast-id>` 且无 `speed`）。也可以不配 `supportsFastMode`、仅靠客户端显式发 `speed: "fast"` 触发映射，网关同样支持。

### 3.3 sidecar 持久化与校验规则

- `buildEntry` 增加两行显式拷贝（保持“可选字段不设就不写入”的现有约定，不做空字符串自动写入）：
  - `if (input.supportsFastMode !== undefined) out.supportsFastMode = input.supportsFastMode;`
  - `if (input.fastUpstreamModel !== undefined) out.fastUpstreamModel = input.fastUpstreamModel;`
- `validateEntryForMode` 增加校验：
  - `supportsFastMode` 若存在（`!== undefined`）必须是 `boolean`，否则抛 `ProfilesError("VALIDATION", ...)`。
  - `fastUpstreamModel` 若存在（`!== undefined`）：
    - `mode !== "advanced"`（即 `standard`）时抛 `ProfilesError("VALIDATION", "仅高级配置支持 fastUpstreamModel")`；
    - 必须是 `string` 且 `.trim().length > 0`，否则抛 `VALIDATION`（上游模型 ID 不应为空白串）。
- UI 表单保存时使用与 `upstreamModel` 相同的归一写法：`input("fastUpstreamModel")?.value.trim() || undefined`，留空即传 `undefined` 清除该可选键，避免在 sidecar 里残留 `""`。
- `readOnly` profile 不经过 `buildEntry`（导入时按 `ModelEntry` 原样复制 `inferenceModels`），且 `assertWritable` 拒绝一切条目编辑；`readOnly` 详情页不渲染 `fastUpstreamModel`，`supportsFastMode` 开关以 `disabled` 展示。

### 3.4 standard 与 advanced 边界对照

| 维度 | standard（直连，无本地网关） | advanced（本地网关路由） | readOnly（只读镜像） |
| --- | --- | --- | --- |
| `supportsFastMode` | 支持配置；写入 Desktop `inferenceModels` | 支持配置；写入 Desktop `inferenceModels` 且经 `/v1/models` 发布 | 可从 Claude profile 原样镜像展示；不可编辑 |
| `fastUpstreamModel` | **不支持**，不进入 `StandardModelEntry`；写入接口拒绝 | **支持**，仅存 sidecar 与网关 `RouteTarget`，绝不写入 Desktop profile 或 `/v1/models` | 不支持（`ModelEntry` 无此字段，UI 不展示） |
| 客户端发 `speed: "fast"` 的路径 | Desktop 直连供应商，原生发送 `model: name` + `speed: "fast"`（Shipcat 网关不在链路上，不做任何改写） | Desktop → Shipcat 网关 → 上游。有 `fastUpstreamModel` 时换模型并删 `speed`；无 `fastUpstreamModel` 时发 `upstreamModel` 并保留 `speed: "fast"` | 不可激活、不经 Shipcat 转发 |
| 普通请求（无 `speed` 或非 `"fast"`） | 原样直连 | 发往 `upstreamModel`，原 `speed`（若有）保留 | 不适用 |

## 4. 模型发现、Desktop profile 生成与 UI 契约

### 4.1 网关 `/v1/models`（`core/gateway/models/index.ts`）

在 `modelsResponse` 的 `entry.supports1m === true` 分支旁新增：

```ts
if (entry.supportsFastMode === true) item.supportsFastMode = true;
```

- 只输出布尔 `true`；未设置或 `false` 时不写该键（与 `supports1m` 现有行为一致）。
- 条目 `id` 仍为 `entry.name`（客户端路由别名）；不输出 `fastUpstreamModel`，也不把 `fastUpstreamModel` 作为独立模型条目混入 `data` 列表。若用户希望某个独立 Fast ID 同时作为普通可选模型出现在选择器里，应由用户自行另建一条 `AdvancedModelEntry`，这属于现有模型配置能力，本设计不自动派生。

### 4.2 网关路由表装载（`core/gateway/3-route-out/index.ts`）

- `RouteEntry` 增加可选字段 `readonly fastUpstreamModel?: string;`。
- `RouteTarget` 增加可选字段 `readonly fastUpstreamModel?: string;`。
- `buildRoutes` 在 `routes.set(entry.name, { ... })` 时，仅当 `typeof entry.fastUpstreamModel === "string" && entry.fastUpstreamModel.trim().length > 0` 时写入 `fastUpstreamModel`（可直接保留字符串原值或 trim 后值，约定统一存 `entry.fastUpstreamModel.trim()`），否则不带该键。这样即使测试直接手搓 `RouteEntry` 绕过 sidecar 校验，也不会把空白串当成有效映射。
- `RouteTarget` 不需要 `supportsFastMode`（见 3.2，路由判定不依赖它）。

### 4.3 Desktop profile 生成（`core/archive/generate/index.ts`）

- `standardEntryOf`：**无需修改**。`supportsFastMode` 属于 `ModelEntry` 官方兼容字段，经 `...rest` 原样写入 `inferenceModels`（`true` 或显式设置的 `false` 均保留；未设置则无此键）。
- `advancedEntryOf`：在解构剔除列表中追加 `fastUpstreamModel`：

  ```ts
  function advancedEntryOf(entry: AdvancedModelEntry): Record<string, unknown> {
    const {
      provider: _provider,
      upstreamModel: _upstreamModel,
      fastUpstreamModel: _fastUpstreamModel,
      descriptionOverride: _description,
      ...rest
    } = entry;
    return { ...rest };
  }
  ```

  结果：Desktop profile 的 `inferenceModels` 含 `supportsFastMode`（若配置了），但**不含** `provider`、`upstreamModel`、`fastUpstreamModel`、`descriptionOverride` 中的任何 sidecar 扩展/网关专用键。`check.gate` 对比生成结果与 Claude 侧文件时不会把 `fastUpstreamModel` 当成差异。

### 4.4 UI DTO、主进程映射与表单字段

需要同步补齐显式字段列表的位置（每处都是 `{ supportsFastMode, fastUpstreamModel }` 或对应单字段）：

1. `ui/shared/ipc.ts`：
   - `ModelEntry` DTO（51–67 行）与 `ModelInput`（69–81 行）都增加 `readonly supportsFastMode?: boolean;` 和 `readonly fastUpstreamModel?: string;`（IPC DTO 上 `fastUpstreamModel` 保持可选字段，仅在 advanced 语义下由服务层/表单填写；也可在 DTO 注释标明“仅高级配置使用”）。
2. `ui/main/services/profiles.ts`：
   - `mapModels` 增加 `...(raw.supportsFastMode === undefined ? {} : { supportsFastMode: Boolean(raw.supportsFastMode) })` 与 `...(raw.fastUpstreamModel === undefined ? {} : { fastUpstreamModel: String(raw.fastUpstreamModel) })`。
   - `modelInput` 增加 `...(input.supportsFastMode === undefined ? {} : { supportsFastMode: input.supportsFastMode })` 与 `...(input.fastUpstreamModel === undefined ? {} : { fastUpstreamModel: input.fastUpstreamModel })`。
3. `ui/renderer/pages/profiles.ts`：
   - `ProfileModelDraft` 增加 `supportsFastMode?: boolean;` 与 `fastUpstreamModel?: string;`。
   - `Copy` 接口与中英两份 `COPY` 增加 `supportsFastMode`（中文如 `"支持 Fast mode"`，英文如 `"Supports fast mode"`）和 `fastUpstreamModel`（中文 `"Fast 上游模型"`，英文 `"Fast upstream model"`）。本页 `COPY` 不走全局 i18n 或 `sync-modal` 的 `FIELD_LABELS`。
   - 新建模型表单（565–586 行）：加 `switchRow(copy.supportsFastMode, "supportsFastMode", false, false)`（对 standard 和 advanced 新建都可见，与 `supports1m` 一致）；在 `.profile-add-advanced` 容器内的 `upstreamModel` 之后加 `fieldRow(copy.fastUpstreamModel, "fastUpstreamModel", "", false)`（沿用现有创建页 advanced 字段容器显隐机制）。
   - 详情模型表单（894–904 行）：在 `upstreamModel` 行旁加 `profile.mode === "advanced" ? fieldRow(copy.fastUpstreamModel, "fastUpstreamModel", model.fastUpstreamModel ?? "", disabled) : ""`；加 `switchRow(copy.supportsFastMode, "supportsFastMode", model.supportsFastMode === true, disabled)`（`disabled` 在 `readOnly` 下自动为 `true`，与 `supports1m` 相同）。
   - `fastUpstreamModel` 输入框是普通可选文本框（`placeholder` 属性可提示上游 Fast 模型 ID，非必填），**不做下拉白名单、不限制 `-fast` 后缀、不强制开启 `supportsFastMode` 才允许填写**。填写 `fastUpstreamModel` 本身不会隐式改写 `supportsFastMode`，两者独立保存。
4. `ui/renderer/app.ts`：
   - `profileModelDraft`（1275–1294 行）补入 `supportsFastMode` 与 `fastUpstreamModel` 的可选展开。
   - `readModelForm`（1597–1615 行）补入 `supportsFastMode: checked("supportsFastMode")` 和 `fastUpstreamModel: input("fastUpstreamModel")?.value.trim() || undefined`。
   - 注意：`checked("supportsFastMode")` 在控件不存在时会返回 `false`。standard/advanced 的新建与详情表单始终渲染该开关；`readOnly` 页面不提供有效编辑提交（后端 `assertWritable` 也会拒绝），不会产生误清。详情页 `profilesApi.updateModel` 全量替换条目的行为因此不会丢失新字段。
5. 同步弹窗一致性（按 `supports1m` 现有模式配套）：
   - `core/sync/plan.ts` 的 `MODEL_FIELDS`（72–81 行）加 `"supportsFastMode"`，并把 `modelKind`（149–153 行）的布尔判断改为 `field === "supports1m" || field === "supportsFastMode" || field === "prefer1m" || field === "isFamilyDefault"`（返回 `"boolean"`）。
   - `core/sync/apply.ts` 的 `BOOLEAN_FIELDS`（41 行）加入 `"supportsFastMode"`（`entryFromValues` 与 `mergedEntry` 共用它把字符串 `"true"` 转布尔）；`mergedEntry` 基于 `{ ...previous }` 合并，未出现在同步表单里的 `fastUpstreamModel` 不会被同步操作抹掉（且仍需 `buildEntry` 支持该键才能通过 `updateEntry` 保留）。
   - `ui/renderer/sync/sync-modal.ts` 的 `FIELD_LABELS`（96–112 行）加 `supportsFastMode: "支持 Fast mode"`；布尔控件按 `field.kind === "boolean"` 分支渲染（`sync-modal.ts:178`），`supportsFastMode` 经上述 `modelKind` 自动走该分支。
   - `fastUpstreamModel` **不加入**同步比对字段（`MODEL_FIELDS`），因为它不属于 Desktop profile。

## 5. 请求数据流与响应/错误语义

### 5.1 `planUpstream` 去程改写规则

`planUpstream` 完成现有的 JSON 解析、普通对象检查、路由查找（查不到抛 404 `not_found_error`）和 `apiKey` 非空检查（抛 502 `api_error`）之后，把现在的单句 `const rewritten = { ...parsed, model: target.upstreamModel };` 替换为：

```ts
const useFastMapping =
  parsed.speed === "fast" &&
  typeof target.fastUpstreamModel === "string" &&
  target.fastUpstreamModel.length > 0;
const targetModel = useFastMapping ? (target.fastUpstreamModel as string) : target.upstreamModel;
const rewritten: Record<string, unknown> = { ...parsed, model: targetModel };
if (useFastMapping) {
  delete rewritten.speed;
}
```

规则要点（无隐含条件）：

1. **触发条件只有两个**：`parsed.speed === "fast"`（严格字符串相等，不 trim、不大小写折叠，`"Fast"` / `" fast"` / `true` 都不算）且 `target.fastUpstreamModel` 为非空字符串。与 `supportsFastMode`、`endpoint`、`?beta=true` query 均无关。
2. **命中映射**：`model` 改为 `fastUpstreamModel`（替换键值，原 `model` 键在展开对象中的插入位置不变），并在新对象上 `delete rewritten.speed`。不修改传入的 `parsed` 原对象引用语义之外的状态（`parsed` 本来就是函数内 `JSON.parse` 的局部对象），其余顶层与嵌套字段（`messages`、`system`、`tools`、`thinking`、`max_tokens`、`stream`、`metadata` 等）全部保留。
3. **未命中映射**：`model` 改为 `target.upstreamModel`，**原样保留** `parsed.speed`：
   - `speed: "fast"` 但未配 `fastUpstreamModel`（advanced 原生 Fast）→ 上游收到 `model: upstreamModel`、`speed: "fast"`。
   - `speed: "standard"` 或任何非 `"fast"` 的值、或缺失 `speed` → 上游收到 `upstreamModel` 和原 `speed`（若原本存在则原值保留，包括非标准字符串值，Shipcat 不替上游做参数合法性拒绝）。绝不因为配了 `fastUpstreamModel` 就给普通请求加上 `speed` 或删掉 `speed`。
4. **请求头与 URL 不变**：URL 仍为 `target.baseUrl` 去尾斜杠 + `endpoint` + 原 query；`anthropic-beta`（含 `fast-mode-2026-02-01` 等 beta token）继续按现状整串透传；`content-length` 由 `planUpstream` 按新 body 自动重算。当切换到独立 `-fast` 模型时，Shipcat **不主动增删** `anthropic-beta`：若客户端同时发了 Fast beta 头且上游不识别，由上游按自身规则处理并原样返回错误（网关不臆测上游 beta 兼容性，也不做静默参数清洗）。
5. `UpstreamPlan.requestModel` 仍设为 `alias`（客户端请求的原始 `parsed.model`），不受 `targetModel` 切换影响。
6. `POST /v1/messages` 与 `/v1/messages/count_tokens` 共用 `planUpstream`，上述去程规则对两者一致；不为 `count_tokens` 单开分支，上游是否接受该请求参数由上游返回结果表达。

### 5.2 请求路由真值表

| 配置模式 | `supportsFastMode` | 路由配置 `fastUpstreamModel` | 请求体 `speed` | 上游收到 `model` | 上游收到 `speed` | 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| standard（直连，不经网关） | `true` / 未设置 | 无此字段 | `"fast"` 或其他 | `name`（原样） | 客户端原值 | Desktop 直连供应商，网关不参与 |
| advanced 原生 Fast | `true`（推荐开启以显示开关） | 未设置 / 空 | `"fast"` | `upstreamModel` | `"fast"` | 原生透传 Fast 参数 |
| advanced 独立 Fast ID | 任意（通常 `true`） | `"upstream-fast-id"` | `"fast"` | `"upstream-fast-id"` | **不存在该键** | 换 Fast 模型且删 `speed` |
| advanced 独立 Fast ID | 任意 | `"upstream-fast-id"` | 缺失 | `upstreamModel` | 不存在 | 普通请求不受影响 |
| advanced 独立 Fast ID | 任意 | `"upstream-fast-id"` | `"standard"` 或其他非 `"fast"` 值 | `upstreamModel` | 原值 | 普通/其他 speed 请求保留原值 |
| advanced 未开能力标志但配了映射 | `false` / 未设置 | `"upstream-fast-id"` | `"fast"` | `"upstream-fast-id"` | 不存在该键 | `supportsFastMode` 不拦截路由；不内置模型白名单 |

### 5.3 响应模型名与回程字段

Shipcat 回程链路（`5-receive-upstream` → `6-route-back` → `7-reply`）保持不变：

- 非流式 JSON：`replyJson` / `rewriteJsonBody` 把顶层 `model` 改写为 `plan.requestModel`（即原始请求别名 `name`）。因此即使上游真实返回的是 `claude-opus-5-5-fast` 或第三方内部 Fast 模型名，Desktop 看到的仍是它请求时的别名。
- 流式 SSE：`rewriteEventBlock` 在 `message_start` 事件中把 `model` 替换回 `requestModel`；`message_delta` 等后续事件原样转发。
- **不做额外响应清洗**：
  - 上游响应里的 `usage.speed`（`"fast"` 或 `"standard"`）原样透传给 Desktop；如果映射到独立 Fast ID 的上游根本没返回 `usage.speed`，网关也不补写。
  - 上游响应的其他顶层字段、内容块、停止原因、用量数字均保持现状透传规则。
  - `filterResponseHeaders` 只剔除 hop-by-hop 和 `proxy-*` 响应头，上游返回的 `anthropic-fast-*` 限流头、`request-id` 等会照常透传给客户端。

### 5.4 错误处理与“不自动降级”语义

- **上游返回非 2xx（如 400、401、403、429、500、502、529）**：
  - 走现有回程管道原样返回上游 HTTP 状态码、过滤后的响应头（含 `retry-after`、`anthropic-fast-*`）和错误响应体。
  - 网关**绝不**因为 Fast 请求失败就改用 `upstreamModel` 重新发一次、或删掉 `speed` 再发一次，也**绝不**把上游错误改写为成功响应或伪造标准速度结果。
  - 独立 Fast ID 场景下若上游返回“模型不存在/无权限”等错误，同样原样透传，提示用户检查 `fastUpstreamModel` 配置（不在网关侧做错误关键字匹配触发回退）。
- **网关自身前置错误**：沿用现有 `planUpstream` 与 `0-server` 行为（非法 JSON / 非对象 400 `invalid_request_error`、未知模型别名 404 `not_found_error`、供应商密钥为空 502 `api_error`、连接上游失败 502 `api_error`）。`fastUpstreamModel` 不是查找路由表的键——客户端请求的仍是别名 `name`，所以不存在“拿 `fastUpstreamModel` 查不到路由”的新 404 路径。
- **连接层取消**：Desktop 中途断开时现有的 `watch.onClientGone` → `abort()` 掐断上游请求机制不变。
- **与 Auto mode hooks 的关系**：本功能与 `core/gateway/hooks.ts` 的 Auto mode 拦截器相互独立。若未来两个功能同时作用于同一请求，各自只做去程字段调整（Auto mode 剥 `safeguards` 等，Fast 规则在 `planUpstream` 内处理 `model`/`speed`），互不覆盖对方的字段改写。

## 6. 测试设计

按已确认范围覆盖以下测试面（复用现有测试文件，不新建脚手架工程）：

1. **模型发现（`/v1/models`）**——`test/gateway.test.ts`（`modelsResponse` 现有测试处）：
   - `supportsFastMode: true` 的条目在响应 `data[i]` 中含 `supportsFastMode: true`，`id` 仍为别名 `name`。
   - `supportsFastMode: false` 或未设置的条目不出现 `supportsFastMode` 键。
   - 配了 `fastUpstreamModel` 的 advanced 条目：响应中不含 `fastUpstreamModel`，也不额外生成以 `fastUpstreamModel` 为 `id` 的模型项；`supports1m`、`description` 等原有字段行为不回归。
2. **Desktop profile 生成**——`test/generate.test.ts`：
   - advanced：`supportsFastMode: true` + `fastUpstreamModel: "..."` 的条目，生成结果 `inferenceModels[i]` 含 `supportsFastMode: true`，且**不含** `fastUpstreamModel`、`provider`、`upstreamModel`、`descriptionOverride`。
   - standard：`supportsFastMode: true` 的条目生成后保留 `supportsFastMode: true`，无 `fastUpstreamModel`。
3. **sidecar 持久化与 UI 保存链路**——`test/profiles.test.ts`、`test/ui-profiles-v2.test.ts`（以及 `ui/main/services/profiles.ts` 映射的单测覆盖处）：
   - `core.profiles.create` / `core.profiles.addEntry` / `core.profiles.updateEntry` 后读取 sidecar JSON，`supportsFastMode` 与 `fastUpstreamModel` 均按值持久化；传 `fastUpstreamModel: undefined` 后该键被移除。
   - **回归关键**：经服务层 `updateModel`（`ui/main/services/profiles.ts`）或 UI 表单保存链路，先保存带两个新字段的条目，再修改 `labelOverride` 或 `upstreamModel` 更新该条目，断言两个新字段不被清空（验证 `buildEntry` 与 `modelInput`/`readModelForm` 全链路拷贝）。
   - standard 传 `fastUpstreamModel` 抛 `VALIDATION`；空白字符串 `fastUpstreamModel` 抛 `VALIDATION`；`readOnly` 条目写入仍被 `CONFLICT` 拒绝。
   - 详情表单渲染包含 `data-field="supportsFastMode"` 与（仅 advanced）`data-field="fastUpstreamModel"`，`readModelForm` 读取结果正确。
4. **去程路由（`planUpstream` 单测）**——`test/gateway-route.test.ts`：
   - 原生 Fast：`speed: "fast"`、无 `fastUpstreamModel` → body `model === upstreamModel` 且 `speed === "fast"`，`requestModel` 为别名。
   - 独立 Fast ID：`speed: "fast"`、有 `fastUpstreamModel` → body `model === fastUpstreamModel` 且 `!("speed" in JSON.parse(body.toString()))`，其余字段（`messages`、`max_tokens`、`stream` 等）不变，`requestModel` 仍为别名，`content-length` 与新 body 字节数一致。
   - 普通请求：无 `speed`、`speed: "standard"`、`speed: "other"` 且配了 `fastUpstreamModel` → `model === upstreamModel`，`speed` 分别保持缺失 / `"standard"` / `"other"`。
   - 非精确 `"fast"` 值（如 `"FAST"`）不触发映射；`fastUpstreamModel` 为空字符串（直接构造测试路由）不触发映射；`supportsFastMode` 为 `false` 不影响命中 `fastUpstreamModel`。
5. **响应模型名、错误透传与真实 HTTP 转发**——`test/gateway.test.ts` / `test/gateway-return-path.test.ts`（起本地假上游 HTTP server 记录收到的 path/headers/body，并用 `startGateway` 真实转发）：
   - 真实 HTTP 发 `POST /v1/messages`，`model` 为别名、`speed: "fast"`、配 `fastUpstreamModel`：假上游断言收到的是 `fastUpstreamModel`、无 `speed`、`anthropic-beta` 原样到达；假上游返回 `model: "real-upstream-fast-id"` 的非流式 JSON（含 `usage`），客户端收到 HTTP 200 且 `body.model === 别名`（模型名恢复请求别名）。
   - 流式请求：假上游 SSE 的 `message_start` 中 `model` 为真实 Fast ID，客户端收到的事件里 `model` 恢复为别名。
   - 上游对 Fast 请求返回 `429`（带 `retry-after` 与 `anthropic-fast-output-tokens-remaining` 头及错误 JSON）或 `400` 错误：客户端收到**相同状态码、响应头和错误体**，且假上游收到的请求次数**严格等于 1**（证明网关没有自动重试或自动降级普通模式）。
   - 未配 `fastUpstreamModel` 的原生 Fast 请求经真实 HTTP 转发后，假上游收到 `model: upstreamModel` 且 `speed: "fast"`。
6. **最终验证命令**（实现完成后在主仓库执行）：

   ```bash
   npm test
   npm run typecheck
   npm run build
   ```

## 7. 交付位置

- **设计文档**：`docs/superpowers/specs/2026-12-30-fast-mode-design.md`（当前在外层 Git 仓库的设计分支形成可审查提交）。
- **实现代码**：先在外层 Git 仓库 `/Users/sh082150/Kimi/Shipcat`（对应分支/工作区）完成实现与上述第 6 节验证，形成可审查提交；外层仓库与 `/Users/sh082150/Kimi/Shipcat-main` 的业务代码当前一致。
- **最终同步目标**：实现验收通过后，将业务代码改动同步到用户指定的 `/Users/sh082150/Kimi/Shipcat-main` 目录（同步源码、UI 与测试等业务文件，保留该目录自身的 Git/环境元数据与本地配置，不覆盖密钥或运行期配置）。同步后在目标目录复核 Fast mode 相关改动一致。
