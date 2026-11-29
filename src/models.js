// 模型目录：ZCODE_STARTPLAN_MODELS（Start Plan 官方白名单 = 仅 GLM-5.3-Flash）。
// 1M 上下文 / 128k 输出，支持图片理解，免费额度按 UTC+8 自然日结算。
// GLM-5.3 虽在协议模型表里，但 Start Plan 下发即零内容（会灭号），刻意不暴露。

import { ZCODE_STARTPLAN_MODELS } from "./upstream.js";

export function modelConfig(apiBase) {
  const models = {};
  for (const spec of ZCODE_STARTPLAN_MODELS) {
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
    name: "magpie-zcode-brage",
    npm: "@ai-sdk/openai-compatible",
    api: apiBase,
    models,
  };
}
