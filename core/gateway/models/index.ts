/**
 * models — /v1/models 本地响应：直接用激活 profile 的模型清单包装
 * Anthropic 风格发现信封，不请求任何上游（客户端 3 秒超时，零延迟）。
 */

import type { ModelEntry } from "../../types.ts";

/** 模型发现条目的输入：core/types.ts 的 ModelEntry（假名清单）。 */
export type ModelEntryLike = ModelEntry;

/** description 过长时截断到该长度（字符），防止发现列表臃肿。 */
const DESCRIPTION_MAX_CHARS = 100;

/** 按 sidecar inferenceModels 顺序把假名清单包装成 /v1/models 响应。 */
export function modelsResponse(entries: readonly ModelEntryLike[]): object {
  const data = entries.map((entry) => {
    const label = entry.labelOverride ?? entry.name;
    // 描述只写用户填的 descriptionOverride：Desktop 凭它显示标题下的小字；
    // 不带 description 时 Desktop 按 id 里的档位词套官方文案（用户没填就保持这样）。
    const custom = entry.descriptionOverride?.trim();
    const item: Record<string, unknown> = {
      type: "model",
      id: entry.name,
      display_name: label,
      created_at: "2024-01-01T00:00:00Z",
    };
    if (custom !== undefined && custom.length > 0) {
      item.description =
        custom.length > DESCRIPTION_MAX_CHARS
          ? `${custom.slice(0, DESCRIPTION_MAX_CHARS)}…`
          : custom;
    }
    if (entry.supports1m === true) item.supports1m = true;
    if (entry.supportsFastMode === true) item.supportsFastMode = true;
    return item;
  });

  return {
    data,
    has_more: false,
    first_id: entries[0]?.name ?? null,
    last_id: entries[entries.length - 1]?.name ?? null,
  };
}
