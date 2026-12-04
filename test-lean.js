// 离线自检：不联网，全部用 mock fetch / 合成 SSE 验证插件核心链路。
// 运行：node test-lean.js（需要 Node 18+ / Bun，内置 fetch/Response/ReadableStream）。

import assert from "node:assert/strict";
import { parseCredential, extractCredentials, uuidFromSeed } from "./src/credential.js";
import {
  buildZcodeSystemBlocks,
  withContextPrefix,
  convertMessages,
  convertTools,
  collectSystemText,
  buildUpstreamBody,
} from "./src/anthropic-body.js";
import {
  buildZcodeHeaders,
  mapUpstreamError,
  resolveModelId,
  zcodeSessionIdFor,
  ZCODE_FALLBACK_MODELS,
  ZCODE_STARTPLAN_MODELS,
} from "./src/upstream.js";
import { createWire } from "./src/wire.js";
import { usageWindows } from "./src/usage.js";

const PASS = [];
const TESTS = [];
const test = (name, fn) => {
  TESTS.push([name, fn]);
};
const run = async () => {
  for (const [name, fn] of TESTS) {
    try {
      await fn();
      PASS.push(name);
      console.log(`  ok  ${name}`);
    } catch (error) {
      console.error(`FAIL  ${name}`);
      console.error(error?.stack ?? error);
      process.exitCode = 1;
    }
  }
};

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTExMSIsImV4cCI6OTk5OTk5OTk5OX0.sig-suffix";

// ── credential ────────────────────────────────────────────────────────────────

test("uuidFromSeed 稳定且是合法 uuid 形态", () => {
  const a = uuidFromSeed("zcode-brage:x");
  const b = uuidFromSeed("zcode-brage:x");
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("parseCredential：裸 JWT → 派生 device_mid + payload user", () => {
  const cred = parseCredential(JWT);
  assert.equal(cred.jwt, JWT);
  assert.match(cred.deviceMid, /^[0-9a-f-]{36}$/);
  assert.equal(cred.userId, "user-111");
  const again = parseCredential(JWT);
  assert.equal(cred.deviceMid, again.deviceMid); // 派生必须稳定
});

test("parseCredential：JSON 凭据（DSH 字段兼容）", () => {
  const cred = parseCredential(
    JSON.stringify({ zcode_jwt: JWT, device_mid: "mid-1", user_id: "u-2", account_label: "小青蛙", app_version: "4.1.0", login_channel: "zai" }),
  );
  assert.equal(cred.deviceMid, "mid-1");
  assert.equal(cred.userId, "u-2");
  assert.equal(cred.label, "小青蛙");
  assert.equal(cred.appVersion, "4.1.0");
  assert.equal(cred.channel, "zai");
});

test("parseCredential：垃圾输入抛错", () => {
  assert.throws(() => parseCredential("not-a-jwt"));
  assert.throws(() => parseCredential(""));
});

test("extractCredentials：一行一个 JWT", () => {
  const rows = extractCredentials(`${JWT}\n${JWT}xxx`);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].ok, true);
  assert.equal(rows[0].accountId, "user-111");
});

test("extractCredentials：整段 pretty JSON 凭据", () => {
  const rows = extractCredentials(JSON.stringify({ zcode_jwt: JWT, device_mid: "m", user_id: "u", account_label: "n" }, null, 2));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ok, true);
  const key = JSON.parse(rows[0].key);
  assert.equal(key.device_mid, "m");
});

// ── anthropic-body ───────────────────────────────────────────────────────────

test("system 三段官方身份块 + 调用方追加最后（cache_control 位置）", () => {
  const blocks = buildZcodeSystemBlocks("你是前端专家");
  assert.equal(blocks.length, 4);
  assert.equal(blocks[0].text, "You are ZCode, an interactive agent");
  assert.equal(blocks[0].cache_control, undefined);
  assert.equal(blocks[1].cache_control?.type, "ephemeral");
  assert.equal(blocks[2].cache_control?.type, "ephemeral");
  assert.equal(blocks[3].text, "你是前端专家");
  assert.equal(blocks[3].cache_control?.type, "ephemeral");
  assert.ok(blocks[1].text.length > 1000);
  assert.ok(blocks[2].text.length > 6000);
});

test("首轮日期块：插入 + 幂等", () => {
  const messages = withContextPrefix([{ role: "user", content: "hi" }], new Date("2026-11-29T10:00:00"));
  assert.equal(messages[0].content[0].type, "text");
  assert.ok(messages[0].content[0].text.startsWith("<system-reminder>"));
  assert.ok(messages[0].content[0].text.includes("Today's date is 2026-11-29."));
  assert.ok(messages[0].content[0].text.includes("      IMPORTANT:"));
  const again = withContextPrefix(messages, new Date());
  assert.equal(again[0].content.length, 2); // 幂等：不再插
});

test("convertMessages：system 抽走 / tool role 合并 / assistant tool_calls", () => {
  const rows = convertMessages([
    { role: "system", content: "be brief" },
    { role: "user", content: "查天气" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "weather", arguments: '{"city":"上海"}' } }],
    },
    { role: "tool", tool_call_id: "call_1", content: "晴 25 度" },
    { role: "tool", tool_call_id: "call_2", content: "备用" },
    { role: "user", content: "谢谢" },
  ]);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].role, "user");
  assert.deepEqual(rows[1], {
    role: "assistant",
    content: [{ type: "tool_use", id: "call_1", name: "weather", input: { city: "上海" } }],
  });
  assert.equal(rows[2].role, "user");
  // tool_result 行 + 后续 user 文本按交替规则合并进同一行（tool_result 在前，text 在后）。
  assert.equal(rows[2].content.length, 3);
  assert.equal(rows[2].content[0].type, "tool_result");
  assert.equal(rows[2].content[0].tool_use_id, "call_1");
  assert.equal(rows[2].content[1].tool_use_id, "call_2");
  assert.equal(rows[2].content[2].text, "谢谢");
});

test("convertMessages：data URL 图片 → base64 块", () => {
  const rows = convertMessages([
    { role: "user", content: [{ type: "text", text: "看图" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
  ]);
  assert.equal(rows[0].content[1].type, "image");
  assert.equal(rows[0].content[1].source.type, "base64");
  assert.equal(rows[0].content[1].source.media_type, "image/png");
  assert.equal(rows[0].content[1].source.data, "AAAA");
});

test("convertMessages：不支持图的模型 → 占位文本", () => {
  const rows = convertMessages([{ role: "user", content: [{ type: "image_url", image_url: { url: "https://x/y.png" } }] }], {
    supportsImages: false,
  });
  assert.equal(rows[0].content[0].type, "text");
  assert.ok(rows[0].content[0].text.includes("image omitted"));
});

test("convertTools：末个工具打缓存断点", () => {
  const tools = convertTools([
    { type: "function", function: { name: "a", description: "A", parameters: { type: "object", properties: {} } } },
    { type: "function", function: { name: "b", parameters: { $schema: "x", type: "object" } } },
  ]);
  assert.equal(tools.length, 2);
  assert.equal(tools[0].cache_control, undefined);
  assert.equal(tools[1].cache_control?.type, "ephemeral");
  assert.equal(tools[1].input_schema.$schema, undefined);
});

test("collectSystemText：多 system 合并", () => {
  assert.equal(collectSystemText([{ role: "system", content: "a" }, { role: "system", content: "b" }]), "a\n\nb");
});

test("buildUpstreamBody：官方指纹字段齐全", () => {
  const body = buildUpstreamBody({
    body: { model: "GLM-5.3-Flash", messages: [{ role: "user", content: "hi" }], max_tokens: 4096 },
    modelId: "GLM-5.3-Flash",
    deviceMeta: { deviceId: "mid", sessionId: "sess" },
  });
  assert.equal(body.model, "GLM-5.3-Flash");
  assert.equal(body.max_tokens, 4096);
  assert.equal(body.stream, true);
  assert.deepEqual(body.thinking, { type: "enabled" });
  assert.deepEqual(body.output_config, { effort: "max" });
  assert.equal(body.metadata.user_id, JSON.stringify({ device_id: "mid", account_uuid: "", session_id: "sess" }));
  assert.equal(body.system[0].text, "You are ZCode, an interactive agent");
  assert.equal(body.messages[0].content[0].type, "text");
  assert.ok(body.messages[0].content[0].text.startsWith("<system-reminder>"));
  assert.equal(body.tools, undefined);
});

test("buildUpstreamBody：tools 时带 tool_choice auto", () => {
  const body = buildUpstreamBody({
    body: {
      model: "g",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "a", parameters: { type: "object" } } }],
    },
    modelId: "GLM-5.3-Flash",
  });
  assert.deepEqual(body.tool_choice, { type: "auto" });
  assert.equal(body.tools[0].cache_control?.type, "ephemeral");
});

// ── upstream ─────────────────────────────────────────────────────────────────

test("buildZcodeHeaders：inference 形态 18 头对齐", () => {
  const h = buildZcodeHeaders({ device_mid: "m", app_version: "3.14.3" }, {
    authorization: "Bearer tok",
    inference: true,
  });
  assert.match(h["User-Agent"], /^ZCode\/4\.0\.0 ai-sdk\/provider-utils\/4\.0\.27 runtime\/node\.js\/24$/);
  assert.equal(h["X-Release-Channel"], "production");
  assert.equal(h["X-Platform"], "win32-x64");
  assert.equal(h["X-Title"], "Z Code@electron");
  assert.equal(h["X-ZCode-Session-Type"], "main");
  assert.equal(h["X-Device-Mid"], undefined); // 推理路径不带
  assert.equal(h["x-api-key"], "tok");
  assert.equal(h["anthropic-beta"], "mid-conversation-system-2026-04-07");
  assert.equal(h["x-zcode-query-source"], "main_turn");
  const m = buildZcodeHeaders({ device_mid: "m" }, { authorization: "Bearer t" });
  assert.equal(m["X-Device-Mid"], "m"); // 管理端点保留
});

test("buildZcodeHeaders：每账号会话 id 进程内稳定，每请求新 id", () => {
  const h1 = buildZcodeHeaders({ device_mid: "a" }, { authorization: "Bearer t", inference: true });
  const h2 = buildZcodeHeaders({ device_mid: "a" }, { authorization: "Bearer t", inference: true });
  const h3 = buildZcodeHeaders({ device_mid: "b" }, { authorization: "Bearer t", inference: true });
  assert.equal(h1["X-Session-Id"], h2["X-Session-Id"]);
  assert.notEqual(h1["X-Session-Id"], h3["X-Session-Id"]);
  assert.equal(zcodeSessionIdFor("a"), h1["X-Session-Id"]); // body 与头同值
  assert.notEqual(h1["X-Request-Id"], h2["X-Request-Id"]);
});

test("mapUpstreamError 错误码表", () => {
  assert.equal(mapUpstreamError({ status: 401 }).status, 401);
  assert.equal(mapUpstreamError({ status: 200, code: 1002 }).status, 401);
  assert.equal(mapUpstreamError({ code: 3009 }).status, 503);
  assert.equal(mapUpstreamError({ code: 3007 }).status, 503);
  assert.equal(mapUpstreamError({ code: 3012 }).status, 429);
  assert.equal(mapUpstreamError({ code: 1005 }).status, 429);
  assert.equal(mapUpstreamError({ code: 1113 }).status, 429);
  assert.equal(mapUpstreamError({ status: 403 }).status, 429);
  assert.equal(mapUpstreamError({ status: 500 }).status, 503);
  assert.equal(mapUpstreamError({ status: 404 }).status, 502);
});

test("resolveModelId：剥前缀 / 大小写 / 未知拒绝 / Start Plan 白名单", () => {
  assert.equal(resolveModelId("zcode/glm-5.3-flash").id, "GLM-5.3-Flash");
  assert.equal(resolveModelId("zcode/glm-5.4").id, "GLM-5.4");
  // 默认目录 = Start Plan 白名单（GLM-5.4 + GLM-5.3-Flash）；GLM-5.3 不在新 plan 内 → 拒绝。
  assert.equal(resolveModelId("GLM-5.3").ok, false);
  assert.equal(resolveModelId("GLM-5.3", ZCODE_FALLBACK_MODELS).id, "GLM-5.3");
  assert.equal(ZCODE_STARTPLAN_MODELS.map((m) => m.id).join(","), "GLM-5.4,GLM-5.3-Flash");
  assert.equal(resolveModelId("gpt-4o").ok, false);
  assert.equal(resolveModelId("").ok, false);
});

// ── wire（mock fetch） ────────────────────────────────────────────────────────

const CRED = { zcode_jwt: JWT, device_mid: "mid-9", user_id: "user-9", account_label: "HYQ" };

function sseResponse(frames) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const EVENT = (data) => `event: x\ndata: ${JSON.stringify(data)}\n\n`;

function makeWire(upstreamImpl) {
  const original = globalThis.fetch;
  globalThis.fetch = upstreamImpl;
  const handle = createWire({
    jwt: CRED.zcode_jwt,
    deviceMid: CRED.device_mid,
    appVersion: "4.0.0",
    modelCatalog: [
      { id: "GLM-5.4", name: "GLM-5.4", contextWindow: 1000000, maxTokens: 128000, supportsImage: true },
      { id: "GLM-5.3-Flash", name: "GLM-5.3-Flash", contextWindow: 1000000, maxTokens: 128000, supportsImage: true },
    ],
    logger: () => {},
  });
  return {
    handle,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

const call = (handle, body) => handle("https://zcode.brage.invalid/v1/chat/completions", { body: JSON.stringify(body) });

test("wire：非流式 happy path（文本 + 用量）", async () => {
  const { handle, restore } = makeWire(async () =>
    sseResponse([
      EVENT({ type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } }),
      EVENT({ type: "content_block_start", index: 0, content_block: { type: "thinking" } }),
      EVENT({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "想一下" } }),
      EVENT({ type: "content_block_stop", index: 0 }),
      EVENT({ type: "content_block_start", index: 1, content_block: { type: "text" } }),
      EVENT({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "你好" } }),
      EVENT({ type: "content_block_stop", index: 1 }),
      EVENT({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } }),
      EVENT({ type: "message_stop" }),
    ]),
  );
  try {
    const res = await call(handle, { model: "GLM-5.3-Flash", stream: false, messages: [{ role: "user", content: "hi" }] });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.object, "chat.completion");
    assert.equal(json.choices[0].message.content, "你好");
    assert.equal(json.choices[0].message.reasoning_content, "想一下");
    assert.equal(json.choices[0].finish_reason, "stop");
    assert.deepEqual(json.usage, { prompt_tokens: 10, completion_tokens: 7, total_tokens: 17 });
  } finally {
    restore();
  }
});

test("wire：流式 happy path（chunk 形态 + [DONE]）", async () => {
  const { handle, restore } = makeWire(async () =>
    sseResponse([
      EVENT({ type: "message_start", message: { usage: { input_tokens: 3 } } }),
      EVENT({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "A" } }),
      EVENT({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "B" } }),
      EVENT({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }),
      EVENT({ type: "message_stop" }),
    ]),
  );
  try {
    const res = await call(handle, { model: "GLM-5.3-Flash", messages: [{ role: "user", content: "hi" }] });
    assert.equal(res.status, 200);
    const text = await res.text();
    const lines = text.split("\n").filter((line) => line.startsWith("data:"));
    assert.equal(lines[lines.length - 1], "data: [DONE]");
    const chunks = lines.slice(0, -1).map((line) => JSON.parse(line.slice(5)));
    const textDelta = chunks.filter((c) => c.choices?.[0]?.delta?.content !== undefined);
    assert.deepEqual(textDelta.map((c) => c.choices[0].delta.content), ["A", "B"]);
    assert.equal(chunks[chunks.length - 1].usage.total_tokens, 5);
  } finally {
    restore();
  }
});

test("wire：流式 tool_calls 翻译", async () => {
  const { handle, restore } = makeWire(async () =>
    sseResponse([
      EVENT({ type: "message_start", message: { usage: { input_tokens: 5 } } }),
      EVENT({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "weather" } }),
      EVENT({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"city"' } }),
      EVENT({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: ':"上海"}' } }),
      EVENT({ type: "content_block_stop", index: 0 }),
      EVENT({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } }),
      EVENT({ type: "message_stop" }),
    ]),
  );
  try {
    const res = await call(handle, { model: "GLM-5.3-Flash", messages: [{ role: "user", content: "hi" }] });
    const text = await res.text();
    const chunks = text.split("\n").filter((line) => line.startsWith("data:") && !line.includes("[DONE]")).map((line) => JSON.parse(line.slice(5)));
    const start = chunks.find((c) => c.choices?.[0]?.delta?.tool_calls?.[0]?.id === "toolu_1");
    assert.equal(start.choices[0].delta.tool_calls[0].function.name, "weather");
    const args = chunks.filter((c) => c.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments !== undefined);
    assert.deepEqual(args.map((c) => c.choices[0].delta.tool_calls[0].function.arguments), ["", '{"city"', ':"上海"}']);
    const finish = chunks.find((c) => c.choices?.[0]?.finish_reason !== null);
    assert.equal(finish.choices[0].finish_reason, "tool_calls");
  } finally {
    restore();
  }
});

test("wire：零内容 200 → 503 busy（换号语义）", async () => {
  const { handle, restore } = makeWire(async () =>
    sseResponse([
      EVENT({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
      EVENT({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 0 } }),
      EVENT({ type: "message_stop" }),
    ]),
  );
  try {
    const res = await call(handle, { model: "GLM-5.3-Flash", messages: [{ role: "user", content: "hi" }] });
    assert.equal(res.status, 503);
    const json = await res.json();
    assert.match(json.error.message, /零内容/);
  } finally {
    restore();
  }
});

test("wire：200 包业务错误 JSON（code 1005）→ 429（无 content-type）", async () => {
  const { handle, restore } = makeWire(
    async () => new Response(JSON.stringify({ code: 1005, msg: "quota exhausted" }), { status: 200 }),
  );
  try {
    const res = await call(handle, { model: "GLM-5.3-Flash", messages: [{ role: "user", content: "hi" }] });
    assert.equal(res.status, 429);
    const json = await res.json();
    assert.match(json.error.message, /额度已用尽/);
  } finally {
    restore();
  }
});

test("wire：200 包业务错误 JSON（application/json 头）→ 429", async () => {
  const { handle, restore } = makeWire(
    async () =>
      new Response(JSON.stringify({ code: 1113, msg: "no quota" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  );
  try {
    const res = await call(handle, { model: "GLM-5.3-Flash", stream: false, messages: [{ role: "user", content: "hi" }] });
    assert.equal(res.status, 429);
  } finally {
    restore();
  }
});

test("wire：上游 401 → 401（标记账号）", async () => {
  const { handle, restore } = makeWire(
    async () => new Response(JSON.stringify({ code: 1002, msg: "invalid token" }), { status: 401 }),
  );
  try {
    const res = await call(handle, { model: "GLM-5.3-Flash", messages: [{ role: "user", content: "hi" }] });
    assert.equal(res.status, 401);
  } finally {
    restore();
  }
});

test("wire：未知模型 → 400（不送进选号链路）", async () => {
  const { handle, restore } = makeWire(async () => {
    throw new Error("不该发起上游请求");
  });
  try {
    const res = await call(handle, { model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error.message, /未知模型/);
  } finally {
    restore();
  }
});

test("wire：上游请求体指纹（system 三段 + thinking + metadata）", async () => {
  let captured;
  const { handle, restore } = makeWire(async (url, init) => {
    captured = JSON.parse(init.body);
    captured.__headers = Object.fromEntries(Object.entries(init.headers ?? {}));
    return sseResponse([
      EVENT({ type: "message_start", message: { usage: { input_tokens: 1 } } }),
      EVENT({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }),
      EVENT({ type: "message_stop" }),
    ]);
  });
  try {
    await call(handle, { model: "zcode/GLM-5.3-Flash", messages: [{ role: "user", content: "hi" }] });
    assert.equal(captured.model, "GLM-5.3-Flash");
    assert.deepEqual(captured.thinking, { type: "enabled" });
    assert.deepEqual(captured.output_config, { effort: "max" });
    assert.equal(captured.metadata.user_id, JSON.stringify({ device_id: "mid-9", account_uuid: "", session_id: zcodeSessionIdFor("mid-9") }));
    assert.equal(captured.system.length, 3); // 无调用方 system
    assert.ok(captured.messages[0].content[0].text.startsWith("<system-reminder>"));
  } finally {
    restore();
  }
});

// ── usage windows ────────────────────────────────────────────────────────────

test("usageWindows：桶 + 未生效权益", () => {
  const { windows, until } = usageWindows({
    ok: true,
    buckets: [
      { showName: "GLM-5.3-Flash", unitType: "token", totalUnits: 300_000_000, usedUnits: 100_000_000, availableUnits: 200_000_000, expiresAt: 1790000000000 },
    ],
    pending: [{ showName: "GLM-5.3-Flash", grantUnits: 50_000_000, effectiveAt: 1790000001000 }],
    until: 1790000000000,
  });
  assert.equal(windows.length, 2);
  assert.equal(windows[0].name, "GLM-5.3-Flash");
  assert.equal(windows[0].amount, 100_000_000);
  assert.equal(windows[0].limit, 300_000_000);
  assert.equal(windows[0].unit, "tokens");
  assert.equal(windows[1].aside, true);
  assert.equal(until, 1790000000000);
});

// ── 汇总 ─────────────────────────────────────────────────────────────────────

await run();
console.log(`\n${PASS.length} passed${process.exitCode ? "（存在失败）" : ""}`);
