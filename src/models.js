// 模型目录：ZCODE_FALLBACK_MODELS（抄自实测 client/configs，与 DSH 一致）。
// GLM-5.3-Flash 支持图片理解；GLM-5.3 纯文本；都是 1M 上下文 / 128k 输出，
// 免费额度按 UTC+8 自然日结算。

import { ZCODE_FALLBACK_MODELS } from "./upstream.js";

export function modelConfig(apiBase) {
  const models = {};
  for (const spec of ZCODE_FALLBACK_MODELS) {
    models[spec.id] = {
      name: spec.name,
      limit: { context: spec.contextWindow, output: spec.maxTokens },
      provider: { npm: "@ai-sdk/openai-compatible" },
      reasoning: true,
      modalities: {
        input: spec.supportsImage ? ["text", "image"] : ["text"],
        output: ["text"],
      },
      free: true,
    };
  }
  return {
    name: "ZCode Start Plan",
    npm: "@ai-sdk/openai-compatible",
    api: apiBase,
    models,
  };
}
