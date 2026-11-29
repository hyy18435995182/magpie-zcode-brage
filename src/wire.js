// loader.fetch 桥：把 magpie 网关发来的 OpenAI /chat/completions 请求转发到
// zcode-plan 的 Anthropic Messages 端点（SSE），并把流式应答翻译回 OpenAI 形。
//
// 关键纪律（全部来自 DSH 实测）：
// - 请求体/请求头按官方 4.0.0 main_turn 指纹对齐（见 anthropic-body/upstream）。
// - **200 不等于成功**：上游对拼错模型/风控软惩罚会回 200 + 零内容帧或 200 包
//   业务错误 JSON（{"code":1005}）—— 必须先读首帧识别，零内容按 503 busy 处理，
//   让 magpie 网关换号，而不是把空应答当成功。
// - 换号语义对齐 magpie 网关：429/503/401 = 标记账号并轮换（mapUpstreamError）。

import { buildUpstreamBody } from "./anthropic-body.js";
import {
  ZCODE_PLAN_MESSAGES_URL,
  buildZcodeHeaders,
  mapUpstreamError,
  resolveModelId,
  zcodeSessionIdFor,
} from "./upstream.js";

const FIRST_BYTE_TIMEOUT_MS = 30_000;
const FIRST_CONTENT_TIMEOUT_MS = 90_000;
const IDLE_TIMEOUT_MS = 300_000;

function jsonError(status, code, message, retryAfter) {
  return new Response(JSON.stringify({ error: { message, type: "zcode_error", code } }), {
    status,
    headers: {
      "content-type": "application/json",
      ...(retryAfter !== undefined ? { "retry-after": String(retryAfter) } : {}),
    },
  });
}

const busy = (message, retryAfter = 3) =>
  jsonError(503, "zcode_busy", message, retryAfter);

function mapKnownError(status, code, message) {
  const mapped = mapUpstreamError({ status, code, message });
  return jsonError(mapped.status, `zcode_${mapped.code}`, mapped.message, mapped.retryAfter);
}

/** 上游应答体（HTTP 错误或 200 包错误 JSON）→ 插件错误码。 */
async function errorFromResponse(response) {
  const text = await response.text().catch(() => "");
  let code;
  let message = text.slice(0, 400);
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object") {
      code = parsed.code ?? parsed.error?.type;
      message =
        parsed.msg ??
        parsed.message ??
        parsed.error?.message ??
        text.slice(0, 400);
    }
  } catch {
    /* 非 JSON 原样截断 */
  }
  return mapKnownError(response.status, code, message);
}

/** 从一段帧文本里提取 JSON data。返回 undefined 表示帧残缺（等下一块）。 */
function frameData(block) {
  const lines = block.split("\n");
  const dataLines = [];
  for (const line of lines) {
    if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
  }
  if (dataLines.length === 0) return undefined;
  const raw = dataLines.join("\n");
  if (raw === "[DONE]") return { type: "done" };
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** Anthropic stop_reason → OpenAI finish_reason。 */
function finishReasonOf(stopReason) {
  switch (stopReason) {
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool_calls";
    case "refusal":
      return "content_filter";
    default:
      return "stop";
  }
}

/**
 * 流式翻译器：喂上游帧 → 吐 OpenAI chunk 字符串。
 * contentSeen 在首个内容帧（text/thinking/tool_use）后变 true。
 */
function createTranslator(model, completionId) {
  let toolCount = 0;
  let usage = { input_tokens: 0, output_tokens: 0 };
  let finish;
  let contentSeen = false;
  let failed;

  const chunk = (delta, extra = {}) =>
    JSON.stringify({
      id: completionId,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [{ index: 0, delta, finish_reason: null }],
      ...extra,
    });

  return {
    get contentSeen() {
      return contentSeen;
    },
    get finish() {
      return finish;
    },
    get failed() {
      return failed;
    },
    get usage() {
      return usage;
    },
    consume(data) {
      /** @returns {string[]} OpenAI chunk 行（可为空数组） */
      const out = [];
      if (data === undefined || data === null) return out;
      const type = data.type;
      if (type === "message_start") {
        const u = data.message?.usage;
        if (u && typeof u === "object") {
          usage = {
            input_tokens: Number(u.input_tokens ?? 0) || 0,
            output_tokens: Number(u.output_tokens ?? 0) || 0,
          };
        }
        return out;
      }
      if (type === "content_block_start") {
        const block = data.content_block;
        if (block?.type === "tool_use") {
          contentSeen = true;
          const index = toolCount;
          toolCount += 1;
          out.push(
            chunk({
              tool_calls: [
                {
                  index,
                  id: typeof block.id === "string" ? block.id : `toolu_${index}`,
                  type: "function",
                  function: { name: block.name ?? "", arguments: "" },
                },
              ],
            }),
          );
        }
        return out;
      }
      if (type === "content_block_delta") {
        const delta = data.delta;
        if (delta?.type === "text_delta" && typeof delta.text === "string") {
          contentSeen = true;
          out.push(chunk({ content: delta.text }));
        } else if (delta?.type === "thinking_delta" && typeof delta.thinking === "string") {
          contentSeen = true;
          // DeepSeek 风格 reasoning_content + 通用 reasoning 双写，消费端各取所需。
          out.push(chunk({ reasoning_content: delta.thinking, reasoning: delta.thinking }));
        } else if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
          contentSeen = true;
          out.push(
            chunk({ tool_calls: [{ index: Math.max(0, toolCount - 1), function: { arguments: delta.partial_json } }] }),
          );
        }
        return out;
      }
      if (type === "message_delta") {
        if (typeof data.delta?.stop_reason === "string") {
          finish = finishReasonOf(data.delta.stop_reason);
        }
        const u = data.usage;
        if (u && typeof u === "object") {
          usage = {
            ...usage,
            output_tokens: Number(u.output_tokens ?? usage.output_tokens) || 0,
          };
        }
        return out;
      }
      if (type === "message_stop") {
        finish = finish ?? "stop";
        return out;
      }
      if (type === "error") {
        const err = data.error ?? {};
        failed = { status: 502, code: err.type, message: String(err.message ?? "上游流内错误") };
        return out;
      }
      return out;
    },
    finalChunks() {
      const out = [];
      out.push(
        JSON.stringify({
          id: completionId,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, delta: {}, finish_reason: finish ?? "stop" }],
        }),
      );
      out.push(
        JSON.stringify({
          id: completionId,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [],
          usage: {
            prompt_tokens: usage.input_tokens,
            completion_tokens: usage.output_tokens,
            total_tokens: usage.input_tokens + usage.output_tokens,
          },
        }),
      );
      return out;
    },
  };
}

export function createWire({ jwt, deviceMid, appVersion, modelCatalog, logger } = {}) {
  const credential = { device_mid: deviceMid, app_version: appVersion };

  async function callUpstream(upstreamBody) {
    return fetch(ZCODE_PLAN_MESSAGES_URL, {
      method: "POST",
      headers: buildZcodeHeaders(credential, {
        authorization: `Bearer ${jwt}`,
        inference: true,
        json: true,
      }),
      body: JSON.stringify(upstreamBody),
    });
  }

  async function chat(body) {
    const resolved = resolveModelId(body?.model, modelCatalog);
    if (!resolved.ok) return jsonError(400, "zcode_bad_model", resolved.reason);
    const modelId = resolved.id;
    const supportsImages = resolved.spec?.supportsImage !== false;
    const completionId = `chatcmpl-${globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
    const deviceMeta = { deviceId: deviceMid, sessionId: zcodeSessionIdFor(deviceMid) };
    const upstreamBody = buildUpstreamBody({
      body,
      modelId,
      supportsImages,
      deviceMeta,
      onDrop: (type) => logger?.(`zcode: 请求中 ${type} 内容块不支持，已省略`),
    });

    let response;
    try {
      response = await callUpstream(upstreamBody);
    } catch (error) {
      return mapKnownError(0, undefined, String(error?.message ?? error));
    }
    if (!response.ok) return errorFromResponse(response);
    if (!response.body) {
      return busy("上游返回空响应体（软惩罚特征），已换号");
    }

    const stream = body?.stream !== false;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const translator = createTranslator(modelId, completionId);

    /** 帧缓冲：跨 chunk 拼帧（SSE 帧以空行分隔）。 */
    let buffer = "";

    const readWithTimeout = async (timeoutMs) => {
      let timer;
      try {
        return await Promise.race([
          reader.read(),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve({ timeout: true }), timeoutMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };

    /**
     * 吞掉一帧文本：转成 OpenAI chunk；出错返回失败标记。
     * 返回 'failed' 表示上游流内错误。
     */
    const absorbBlock = (block) => {
      const data = frameData(block);
      if (data === undefined) return undefined;
      if (data.type === "done") return undefined;
      const chunks = translator.consume(data);
      if (translator.failed !== undefined) return "failed";
      return chunks;
    };

    // ── 首块嗅探：200 不等于成功 ──────────────────────────────────────────
    // 上游可能回 200 + 业务错误 JSON（{"code":1005}，非 SSE 帧）——不能依赖
    // content-type（实测有过缺失），必须看首块形态：{ / [ 开头 = JSON 错误体，
    // 走错误码表；否则按 SSE 帧继续（首块已在 buffer 里）。
    let firstStep;
    try {
      firstStep = await readWithTimeout(FIRST_BYTE_TIMEOUT_MS);
    } catch {
      firstStep = { timeout: true };
    }
    if (firstStep.timeout) return busy("上游长时间无响应（软惩罚特征），已换号");
    if (firstStep.done) return busy("上游返回空响应体（软惩罚特征），已换号");
    buffer += decoder.decode(firstStep.value, { stream: true });
    const head = buffer.trimStart();
    if (head.startsWith("{") || head.startsWith("[")) {
      for (;;) {
        const step = await readWithTimeout(IDLE_TIMEOUT_MS);
        if (step.timeout || step.done) break;
        buffer += decoder.decode(step.value, { stream: true });
      }
      try {
        await reader.cancel();
      } catch {}
      let parsed;
      try {
        parsed = JSON.parse(buffer);
      } catch {
        return jsonError(502, "zcode_provider_error", `上游 200 返回非 SSE 应答：${buffer.slice(0, 200)}`);
      }
      const code = parsed?.code ?? parsed?.error?.type;
      const message =
        parsed?.msg ?? parsed?.message ?? parsed?.error?.message ?? buffer.slice(0, 400);
      return mapKnownError(200, code, message);
    }

    if (!stream) {
      // 非流式：聚合全部帧。超时/零内容都要在响应前判明（可换号）。
      let text = "";
      let reasoning = "";
      /** @type {any[]} */
      const toolCalls = [];
      let toolIndex = -1;
      const absorb = (data) => {
        if (data === undefined || data === null) return;
        if (data.type === "message_start") {
          translator.consume(data);
          return;
        }
        if (data.type === "content_block_start" && data.content_block?.type === "tool_use") {
          toolIndex += 1;
          toolCalls.push({
            index: toolIndex,
            id: typeof data.content_block.id === "string" ? data.content_block.id : `toolu_${toolIndex}`,
            type: "function",
            function: { name: data.content_block.name ?? "", arguments: "" },
          });
        }
        if (data.type === "content_block_delta") {
          const delta = data.delta;
          if (delta?.type === "text_delta" && typeof delta.text === "string") text += delta.text;
          else if (delta?.type === "thinking_delta" && typeof delta.thinking === "string") reasoning += delta.thinking;
          else if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string" && toolIndex >= 0) {
            toolCalls[toolIndex].function.arguments += delta.partial_json;
          }
        }
        if (data.type === "message_delta") {
          translator.consume(data);
        }
        if (data.type === "error") {
          const err = data.error ?? {};
          throw new Error(`${err.type ?? "upstream_error"}: ${err.message ?? "上游流内错误"}`);
        }
      };

      try {
        /** 首字节 + 首内容超时；零内容/流内错误 → 换号语义。 */
        for (;;) {
          const step = await readWithTimeout(text.length + reasoning.length > 0 ? IDLE_TIMEOUT_MS : FIRST_CONTENT_TIMEOUT_MS);
          if (step.timeout) {
            try { await reader.cancel(); } catch {}
            if (text.length + reasoning.length > 0) break;
            return busy("上游长时间无响应（软惩罚特征），已换号");
          }
          if (step.done) break;
          buffer += decoder.decode(step.value, { stream: true });
          let index;
          while ((index = buffer.indexOf("\n\n")) !== -1) {
            const block = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            const data = frameData(block);
            if (data !== undefined && data.type !== "done") absorb(data);
          }
        }
      } catch (error) {
        try { await reader.cancel(); } catch {}
        const message = String(error?.message ?? error);
        const mapped = mapUpstreamError({ status: 502, code: /3007/.test(message) ? 3007 : /3012/.test(message) ? 3012 : /3009/.test(message) ? 3009 : undefined, message });
        return jsonError(mapped.status, `zcode_${mapped.code}`, mapped.message, mapped.retryAfter);
      }
      if (text.length === 0 && reasoning.length === 0 && toolCalls.length === 0) {
        return busy("上游零内容应答（软惩罚特征），已换号");
      }
      const usage = translator.usage;
      return new Response(
        JSON.stringify({
          id: completionId,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: modelId,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: text,
                ...(reasoning ? { reasoning_content: reasoning } : {}),
                ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
              },
              finish_reason: translator.finish ?? "stop",
            },
          ],
          usage: {
            prompt_tokens: usage.input_tokens,
            completion_tokens: usage.output_tokens,
            total_tokens: usage.input_tokens + usage.output_tokens,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    // 流式：先缓冲上游帧，直到出现首个内容帧才对 magpie 放行 200 ——
    // 这样零内容/200包错误/风控软惩罚都能转换成换号状态码。
    /** @type {string[]} */
    const pendingChunks = [];
    let upstreamDone = false;
    let upstreamFailed;

    const pumpUntilContent = async () => {
      for (;;) {
        if (upstreamDone) return null;
        if (upstreamFailed !== undefined) return "failed";
        if (translator.contentSeen) return "content";
        const step = await readWithTimeout(translator.contentSeen ? IDLE_TIMEOUT_MS : FIRST_CONTENT_TIMEOUT_MS);
        if (step.timeout) return "timeout";
        if (step.done) {
          upstreamDone = true;
          if (buffer.trim().length > 0) {
            const data = frameData(buffer);
            if (data !== undefined) {
              const chunks = absorbBlock(buffer);
              if (chunks === "failed") upstreamFailed = translator.failed;
              else if (Array.isArray(chunks)) pendingChunks.push(...chunks);
            }
            buffer = "";
          }
          continue;
        }
        buffer += decoder.decode(step.value, { stream: true });
        let index;
        while ((index = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          if (block.trim().length === 0) continue;
          const data = frameData(block);
          if (data === undefined) continue;
          if (data.type === "done") continue;
          const chunks = absorbBlock(block);
          if (chunks === "failed") {
            upstreamFailed = translator.failed;
            return "failed";
          }
          if (Array.isArray(chunks) && chunks.length > 0) pendingChunks.push(...chunks);
          if (translator.failed !== undefined) {
            upstreamFailed = translator.failed;
            return "failed";
          }
        }
      }
    };

    const outcome = await pumpUntilContent();
    const finishUpstream = async () => {
      try { await reader.cancel(); } catch {}
    };

    if (outcome === "failed") {
      await finishUpstream();
      const failed = translator.failed ?? {};
      return mapKnownError(502, failed.code, String(failed.message ?? "上游流内错误"));
    }
    if (outcome === "timeout") {
      await finishUpstream();
      return busy("上游长时间无内容（软惩罚特征），已换号");
    }
    if (outcome === null && pendingChunks.length === 0) {
      await finishUpstream();
      return busy("上游零内容应答（软惩罚特征），已换号");
    }

    const encoder = new TextEncoder();
    const sse = new ReadableStream({
      /**
       * 自泵循环：pull 必须「enqueue 至少一块」或「close」才允许返回 ——
       * Node 的 ReadableStream 对「无产出就 return 的 async pull」不会再次
       * 调用 pull（实测 message_delta 这类无产出帧会让下游 read 永久挂起）。
       */
      async pull(controller) {
        for (;;) {
          // 先放行缓冲的 chunk。
          if (pendingChunks.length > 0) {
            controller.enqueue(encoder.encode(`data: ${pendingChunks.shift()}\n\n`));
            return;
          }
          if (upstreamDone) {
            for (const line of translator.finalChunks()) {
              controller.enqueue(encoder.encode(`data: ${line}\n\n`));
            }
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
            return;
          }
          const step = await readWithTimeout(IDLE_TIMEOUT_MS);
          if (step.timeout) {
            await finishUpstream();
            // 中途错误：发错误帧、不发 [DONE]（wxsp 同款语义）。
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ error: { message: "上游流超时中断", type: "zcode_stream_error" } })}\n\n`,
              ),
            );
            controller.close();
            return;
          }
          if (step.done) {
            upstreamDone = true;
            if (buffer.trim().length > 0) {
              const chunks = absorbBlock(buffer);
              if (chunks === "failed") {
                upstreamFailed = translator.failed;
              } else if (Array.isArray(chunks) && chunks.length > 0) {
                pendingChunks.push(...chunks);
              }
              buffer = "";
            }
            if (upstreamFailed !== undefined) {
              await finishUpstream();
              const failed = translator.failed ?? {};
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ error: { message: String(failed.message ?? "上游流内错误"), type: "zcode_stream_error", code: failed.code } })}\n\n`,
                ),
              );
              controller.close();
              return;
            }
            continue; // 尾帧可能无产出（message_delta/stop），下一圈走 upstreamDone 收尾。
          }
          buffer += decoder.decode(step.value, { stream: true });
          let index;
          while ((index = buffer.indexOf("\n\n")) !== -1) {
            const block = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            if (block.trim().length === 0) continue;
            if (frameData(block) === undefined) continue;
            const chunks = absorbBlock(block);
            if (chunks === "failed") {
              await finishUpstream();
              const failed = translator.failed ?? {};
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ error: { message: String(failed.message ?? "上游流内错误"), type: "zcode_stream_error", code: failed.code } })}\n\n`,
                ),
              );
              controller.close();
              return;
            }
            if (Array.isArray(chunks) && chunks.length > 0) pendingChunks.push(...chunks);
            if (translator.failed !== undefined) {
              await finishUpstream();
              const failed = translator.failed;
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ error: { message: String(failed.message ?? "上游流内错误"), type: "zcode_stream_error", code: failed.code } })}\n\n`,
                ),
              );
              controller.close();
              return;
            }
          }
          // 本块可能没产出 chunk（message_delta 等），继续循环直到有产出或收尾。
        }
      },
      cancel() {
        try { reader.cancel(); } catch {}
      },
    });

    return new Response(sse, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      },
    });
  }

  async function handle(url, init = {}) {
    const u = typeof url === "string" ? new URL(url) : url;
    const path = u.pathname.replace(/\/+$/, "");
    if (!path.endsWith("/chat/completions")) {
      return jsonError(501, "zcode_not_implemented", `zcode 插件只实现 /chat/completions（收到 ${path}）`);
    }
    let body;
    try {
      const raw = init.body;
      body = typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch (error) {
      return jsonError(400, "zcode_bad_request", `请求体不是合法 JSON: ${error?.message ?? error}`);
    }
    if (!body || !Array.isArray(body.messages)) {
      return jsonError(400, "zcode_bad_request", "缺少 messages");
    }
    return chat(body);
  }

  return handle;
}
