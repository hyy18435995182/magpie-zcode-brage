/**
 * 请求体组装：OpenAI /chat/completions 形态 → zcode-plan 端点的
 * Anthropic Messages 形态（移植自 dsh-zcode-brage/lib/anthropic-body.js，
 * 输入侧从 DSH GenerateOptions 换成 OpenAI 词汇）。
 *
 * ## 三道准入闸门（缺一即 3012 / 3007，且 3012 有账号冷却惩罚）
 *
 * 1. **官方身份块**：`system` 必须以官方身份块结构**开头**（identity + stable +
 *    harness），调用方（OpenAI 的 system 消息）追加在**最后**，不得前置。
 * 2. **首轮日期块**：第一条 user 消息 content 数组最前插 `<system-reminder>`
 *    日期块（幂等）。
 * 3. **tools 缓存断点**：只在最后一个 tool 上打 `cache_control` +
 *    `tool_choice: { type: "auto" }`。
 */

import {
  ZCODE_OFFICIAL_IDENTITY,
  ZCODE_OFFICIAL_STABLE,
  ZCODE_OFFICIAL_HARNESS,
} from './zcode-official-system.js'

/** `<system-reminder>` 日期块的固定文案（官方逐字）。 */
const CONTEXT_PREFIX_INTRO = "As you answer the user's questions, you can use the following context:"

/** 结尾段（⚠ 前有 **6 个空格**缩进，官方逐字如此）。 */
const CONTEXT_PREFIX_OUTRO =
  '      IMPORTANT: this context may or may not be relevant to your tasks. ' +
  'You should not respond to this context unless it is highly relevant to your task.'

/** 本地时区的 ISO 日期（官方用本地日期，不是 UTC）。 */
export function formatLocalIsoDate(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 构造 `<system-reminder>` 上下文块（整块是一个 text 块）。 */
export function buildContextPrefixBlock(now = new Date()) {
  const body = [
    CONTEXT_PREFIX_INTRO,
    `# currentDate\nToday's date is ${formatLocalIsoDate(now)}.`,
    '',
    CONTEXT_PREFIX_OUTRO,
  ].join('\n')
  return { type: 'text', text: `<system-reminder>${body}</system-reminder>` }
}

function startsWithSystemReminder(content) {
  if (typeof content === 'string') return content.startsWith('<system-reminder>')
  if (Array.isArray(content)) {
    const first = content[0]
    return typeof first?.text === 'string' && first.text.startsWith('<system-reminder>')
  }
  return false
}

/** 给首轮 user 消息的 content 数组最前面插入日期块（幂等）。 */
export function withContextPrefix(messages, now = new Date()) {
  const out = messages.map((message) => ({ ...message }))
  const first = out[0]
  if (first === undefined || first.role !== 'user') return out
  if (startsWithSystemReminder(first.content)) return out

  const prefix = buildContextPrefixBlock(now)
  if (Array.isArray(first.content)) first.content = [prefix, ...first.content]
  else if (typeof first.content === 'string') first.content = [prefix, { type: 'text', text: first.content }]
  else first.content = [prefix]
  return out
}

/**
 * 官方形态的 system 块数组（与官方 4.0.0 main_turn 实拍逐字对齐，不要优化）：
 * block[0] identity（无 cache_control）/ block[1] stable（ephemeral）/
 * block[2] harness（ephemeral）/ block[3+] 调用方 system（最后一块打 ephemeral）。
 */
export function buildZcodeSystemBlocks(callerSystem) {
  const blocks = [
    { type: 'text', text: ZCODE_OFFICIAL_IDENTITY },
    { type: 'text', text: ZCODE_OFFICIAL_STABLE, cache_control: { type: 'ephemeral' } },
    { type: 'text', text: ZCODE_OFFICIAL_HARNESS, cache_control: { type: 'ephemeral' } },
  ]
  if (typeof callerSystem === 'string' && callerSystem.trim().length > 0) {
    blocks.push({ type: 'text', text: callerSystem })
  }
  const last = blocks[blocks.length - 1]
  if (last !== undefined) last.cache_control = { type: 'ephemeral' }
  return blocks
}

/** OpenAI 工具声明 → Anthropic 工具声明（最后一个打缓存断点）。 */
export function convertTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return []
  const out = []
  for (const tool of tools) {
    const fn = tool?.type === 'function' ? tool.function : tool
    if (typeof fn?.name !== 'string' || fn.name.length === 0) continue
    const rawSchema = typeof fn?.parameters === 'object' && fn.parameters !== null ? fn.parameters : { type: 'object' }
    const schema = { ...rawSchema }
    if (schema.type === undefined) schema.type = 'object'
    /** Anthropic 不接受 $schema 之类的键。 */
    delete schema['$schema']
    out.push({
      name: fn.name,
      ...(typeof fn?.description === 'string' && fn.description.length > 0 ? { description: fn.description } : {}),
      input_schema: schema,
    })
  }
  if (out.length === 0) return []
  return out.map((tool, index) =>
    index === out.length - 1 ? { ...tool, cache_control: { type: 'ephemeral' } } : { ...tool },
  )
}

/** OpenAI assistant tool_calls 的 arguments（字符串）→ Anthropic 要求的对象。 */
function parseToolArguments(raw) {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) return raw
  if (typeof raw !== 'string' || raw.length === 0) return {}
  try {
    const value = JSON.parse(raw)
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {}
  } catch {
    return {}
  }
}

/** data: URL → base64 image 块；http(s) URL → url source 块；其余 null。 */
function imageBlockFromUrl(url) {
  const value = String(url ?? '')
  const dataMatch = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(value)
  if (dataMatch !== null) {
    const mediaType = dataMatch[1] || 'image/png'
    if ((dataMatch[2] ?? '').includes('base64')) {
      return { type: 'image', source: { type: 'base64', media_type: mediaType, data: dataMatch[3] } }
    }
    return null
  }
  if (/^https?:\/\//i.test(value)) {
    return { type: 'image', source: { type: 'url', url: value } }
  }
  return null
}

/**
 * OpenAI content → Anthropic content blocks。
 *
 * 支持 text / image_url / assistant tool_calls / tool role；
 * 其余块丢弃并留痕（`onDrop(type)` 去重上报，不静默吞）。
 */
export function convertContent(content, options = {}) {
  const onDrop = typeof options.onDrop === 'function' ? options.onDrop : undefined
  const supportsImages = options.supportsImages !== false
  const collect = (parts) => {
    const out = []
    for (const block of parts) {
      if (typeof block === 'string') {
        if (block.length > 0) out.push({ type: 'text', text: block })
        continue
      }
      if (block === null || typeof block !== 'object') continue
      switch (block.type) {
        case 'text':
          if (typeof block.text === 'string' && block.text.length > 0) out.push({ type: 'text', text: block.text })
          break
        case 'image_url': {
          const url = block.image_url?.url
          if (typeof url !== 'string' || url.length === 0) break
          const image = supportsImages ? imageBlockFromUrl(url) : null
          if (image !== null) out.push(image)
          else if (!supportsImages) out.push({ type: 'text', text: '[image omitted: this model does not accept image input]' })
          else onDrop?.('image_url')
          break
        }
        case 'input_image': {
          const url = block.image_url ?? block.url
          if (typeof url !== 'string' || url.length === 0) break
          const image = supportsImages ? imageBlockFromUrl(url) : null
          if (image !== null) out.push(image)
          else if (!supportsImages) out.push({ type: 'text', text: '[image omitted: this model does not accept image input]' })
          else onDrop?.('input_image')
          break
        }
        default:
          onDrop?.(String(block.type ?? 'unknown'))
          break
      }
    }
    return out
  }

  if (typeof content === 'string') return collect([content])
  if (Array.isArray(content)) return collect(content)
  return []
}

/**
 * OpenAI messages → Anthropic messages。
 *
 * - role system 全部抽走（调用方 system，最后统一拼）；
 * - role tool（tool_call_id + content）→ user 消息里的 tool_result 块，
 *   连续多条合并进同一条 user 消息（Anthropic 要求 user/assistant 交替）；
 * - assistant tool_calls → tool_use 块；
 * - 连续同 role 合并；空 content 的消息丢弃。
 */
export function convertMessages(openaiMessages, options = {}) {
  const onDrop = typeof options.onDrop === 'function' ? options.onDrop : undefined
  const rows = Array.isArray(openaiMessages) ? openaiMessages : []
  /** @type {Array<{ role: 'user' | 'assistant', content: any[] }>} */
  const out = []

  const push = (role, content) => {
    const blocks = convertContent(content, { onDrop, supportsImages: options.supportsImages })
    const last = out[out.length - 1]
    if (last !== undefined && last.role === role) {
      last.content.push(...blocks)
    } else {
      out.push({ role, content: blocks })
    }
  }

  const pendingToolResults = []
  const flushToolResults = () => {
    if (pendingToolResults.length === 0) return
    const last = out[out.length - 1]
    if (last !== undefined && last.role === 'user') {
      last.content.push(...pendingToolResults.splice(0))
    } else {
      out.push({ role: 'user', content: pendingToolResults.splice(0) })
    }
  }

  for (const message of rows) {
    const role = message?.role
    if (role === 'system' || role === 'developer') continue
    if (role === 'tool') {
      const content =
        typeof message.content === 'string'
          ? message.content
          : Array.isArray(message.content)
            ? message.content
                .filter((part) => part?.type === 'text' && typeof part.text === 'string')
                .map((part) => part.text)
                .join('\n')
            : JSON.stringify(message.content ?? '')
      pendingToolResults.push({
        type: 'tool_result',
        tool_use_id: typeof message.tool_call_id === 'string' && message.tool_call_id.length > 0 ? message.tool_call_id : 'toolu_unknown',
        content,
      })
      continue
    }
    flushToolResults()
    if (role === 'assistant') {
      const blocks = convertContent(message.content, { onDrop, supportsImages: options.supportsImages })
      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        const fn = call?.type === 'function' ? call.function : call
        if (typeof fn?.name !== 'string' || fn.name.length === 0) {
          onDrop?.('tool_call')
          continue
        }
        blocks.push({
          type: 'tool_use',
          id: typeof call?.id === 'string' && call.id.length > 0 ? call.id : `toolu_${Math.random().toString(36).slice(2)}`,
          name: fn.name,
          input: parseToolArguments(fn.arguments),
        })
      }
      const last = out[out.length - 1]
      if (last !== undefined && last.role === 'assistant') last.content.push(...blocks)
      else out.push({ role: 'assistant', content: blocks })
      continue
    }
    /** 其余全部按 user 处理（OpenAI 只有 user/assistant/system/tool）。 */
    push('user', message?.content)
  }
  flushToolResults()
  return out.filter((message) => message.content.length > 0)
}

/** 抽全部 system 消息文本（\n\n 连接，作为官方身份块之后的调用方 system）。 */
export function collectSystemText(openaiMessages) {
  const rows = Array.isArray(openaiMessages) ? openaiMessages : []
  const parts = []
  for (const message of rows) {
    if (message?.role !== 'system' && message?.role !== 'developer') continue
    const content = message.content
    if (typeof content === 'string' && content.trim().length > 0) parts.push(content)
    else if (Array.isArray(content)) {
      const text = content
        .filter((part) => part?.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('\n')
      if (text.trim().length > 0) parts.push(text)
    }
  }
  return parts.join('\n\n')
}

/**
 * 官方 metadata.user_id（1.0.7 实拍逐字结构，字符串化的 JSON）：
 * `{"device_id":"<uuid>","account_uuid":"","session_id":"<uuid>"}`
 * session_id 必须与请求头 x-session-id 同值。
 */
export function buildMetadataUser(deviceMeta) {
  const deviceId = typeof deviceMeta?.deviceId === 'string' ? deviceMeta.deviceId : ''
  const sessionId = typeof deviceMeta?.sessionId === 'string' ? deviceMeta.sessionId : ''
  if (deviceId.length === 0) return undefined
  return {
    user_id: JSON.stringify({ device_id: deviceId, account_uuid: '', session_id: sessionId }),
  }
}

const clampMaxTokens = (value) => {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) return 32_768
  return Math.min(Math.max(Math.floor(parsed), 1024), 128_000)
}

/**
 * OpenAI 请求体 → 上游请求体（纯函数）。
 *
 * @param {{
 *   body: any,
 *   modelId: string,
 *   now?: Date,
 *   maxTokens?: number,
 *   supportsImages?: boolean,
 *   deviceMeta?: { deviceId: string, sessionId: string },
 *   onDrop?: (type: string) => void,
 * }} input
 */
export function buildUpstreamBody(input) {
  const body = input.body ?? {}
  const model = input.modelId
  const callerText = collectSystemText(body.messages)
  const dropped = new Set()
  const onDrop = typeof input.onDrop === 'function'
    ? (type) => {
      if (dropped.has(type)) return
      dropped.add(type)
      input.onDrop(type)
    }
    : undefined

  const messages = withContextPrefix(
    convertMessages(body.messages, { onDrop, supportsImages: input.supportsImages }),
    input.now ?? new Date(),
  )

  /**
   * 调用方 system 不能追加为第四 system 块——2026-11-29 消融实测：官方三段之外
   * 多任何 system 块即 3012（DSH 的 options.system 恒空所以从未暴露）。官方承载
   * 上下文的方式是首轮 user 的 <system-reminder>：调用方 system 文本并进首轮
   * user（日期块之后），保持官方三段结构不动。
   */
  if (callerText.length > 0 && messages.length > 0 && messages[0].role === "user") {
    messages[0].content.splice(1, 0, { type: "text", text: callerText })
  }

  const upstream = {
    model,
    max_tokens: input.maxTokens !== undefined ? clampMaxTokens(input.maxTokens) : clampMaxTokens(body.max_tokens ?? body.max_completion_tokens),
    stream: true,
    system: buildZcodeSystemBlocks(undefined),
    messages,
    /**
     * 1.0.7 特征对齐（官方 4.0.0 main_turn 实拍）：以下字段官方每次都带，
     * 缺失即构成与非官方客户端可区分的 body 指纹。
     */
    thinking: { type: 'enabled' },
    output_config: { effort: 'max' },
  }
  const metadata = buildMetadataUser(input.deviceMeta)
  if (metadata !== undefined) upstream.metadata = metadata

  const tools = convertTools(body.tools)
  if (tools.length > 0) {
    upstream.tools = tools
    upstream.tool_choice = { type: 'auto' }
  }
  if (typeof body.temperature === 'number') upstream.temperature = body.temperature
  if (typeof body.top_p === 'number') upstream.top_p = body.top_p
  return upstream
}
