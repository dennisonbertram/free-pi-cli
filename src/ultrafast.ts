import type { InlineExtension, ModelRoute } from "@earendil-works/pi-coding-agent";
import { PROVIDER_NAME, contextWindowFor, type CatalogModel } from "./provider";
import { MAX_OUTPUT_TOKENS } from "./output-limit";

/**
 * pi defaults a virtual model to thinking "off" only. Catalog models are registered with reasoning: true and no
 * level map (provider.ts), which pi turns into these levels, so the alias offers the same Shift+Tab choices.
 */
export const ULTRAFAST_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high"] as const;

/** Server catalog/request id. The server bills and gates this exact id. */
export const ULTRAFAST_CATALOG_ID = "deepseek-v4.1-flash-1017-ultrafast";
/** pi lists a model by its id, so the picker id is a plain name like the other entries. */
export const ULTRAFAST_PICKER_ID = "deepseek-v4.1-flash-600tps";
/** Picker id before the rename; a saved default may still hold it (pi-launch maps it forward). */
export const ULTRAFAST_LEGACY_PICKER_ID = "🔥🔥🔥 ultrafast";

/** Register the picker alias only when the server advertises the physical catalog model. */
export function createUltrafastExtension(model: CatalogModel | undefined): InlineExtension {
  return {
    name: "free-pi-ultrafast",
    factory(pi) {
      if (!model || model.id !== ULTRAFAST_CATALOG_ID) return;
      pi.registerVirtualModel({
        provider: PROVIDER_NAME,
        id: ULTRAFAST_PICKER_ID,
        name: model.name,
        input: model.vision ? ["text", "image"] : ["text"],
        thinkingLevels: ULTRAFAST_THINKING_LEVELS,
        contextWindow: contextWindowFor(ULTRAFAST_CATALOG_ID),
        maxTokens: MAX_OUTPUT_TOKENS,
        route: (_request, ctx): ModelRoute => ({
          model: ctx.modelRegistry.find(PROVIDER_NAME, ULTRAFAST_CATALOG_ID)!,
          thinkingLevel: _request.thinkingLevel,
        }),
      });
    },
  };
}
