/**
 * 上游协议常量、请求头构造与错误映射。
 *
 * 移植自 dsh-zcode-brage/lib/upstream.js（实测纪律逐条保留）：
 * - 推理头与官方 4.0.0 main_turn 实拍逐字对齐（18 头），指纹偏差即风控。
 * - 会话 id 每账号一个、进程内稳定（不能模块级常量，防多账号关联）。
 * - X-Request-Id / X-ZCode-Trace-Id / x-query-id 每请求新 UUID。
 * - app_version 取 max(凭据版本, 4.0.0)；凭据本身不改。
 */

import { release as osRelease } from 'node:os'

/** ZCode 平台 origin。 */
export const ZCODE_ORIGIN = 'https://zcode.z.ai'

/** 免费额度通道的 Anthropic Messages 端点（推理主链路）。 */
export const ZCODE_PLAN_MESSAGES_URL = `${ZCODE_ORIGIN}/api/v1/zcode-plan/anthropic/v1/messages`

/** 额度余额（Authorization + X-Device-Mid 双必需）。 */
export const ZCODE_BILLING_BALANCE_URL = `${ZCODE_ORIGIN}/api/v1/zcode-plan/billing/balance`

/** 设备授权流：发起。 */
export const ZCODE_OAUTH_CLI_INIT_URL = `${ZCODE_ORIGIN}/api/v1/oauth/cli/init`

/** 设备授权流：轮询。 */
export const zcodeOauthCliPollUrl = (flowId) =>
  `${ZCODE_ORIGIN}/api/v1/oauth/cli/poll/${encodeURIComponent(flowId)}`

/** 客户端版本兜底值（服务端只当展示/统计用）。 */
export const ZCODE_APP_VERSION_FALLBACK = '3.14.3'

/** 登录渠道（同一套设备授权协议，仅 provider 参数与授权站点不同）。 */
export const LOGIN_CHANNELS = Object.freeze({
  bigmodel: Object.freeze({
    provider: 'bigmodel',
    aliases: Object.freeze(['bigmodel', 'cn', 'china', 'domestic', '智谱', '国内']),
    label: '智谱（国内站）',
    site: 'bigmodel.cn',
  }),
  zai: Object.freeze({
    provider: 'zai',
    aliases: Object.freeze(['zai', 'z-ai', 'intl', 'international', 'global', '国际', '海外']),
    label: 'Z.AI（国际站）',
    site: 'z.ai',
  }),
})

export const DEFAULT_LOGIN_CHANNEL = 'bigmodel'

/** 渠道名归一（含别名/中文；未知值回退默认 —— 非法值上游回 500 code 1000）。 */
export function normalizeLoginChannel(input) {
  const needle = String(input ?? '').trim().toLowerCase()
  if (needle.length === 0) return DEFAULT_LOGIN_CHANNEL
  for (const [id, channel] of Object.entries(LOGIN_CHANNELS)) {
    if (id === needle) return id
    if (channel.aliases.some((alias) => alias.toLowerCase() === needle)) return id
  }
  return DEFAULT_LOGIN_CHANNEL
}

/** 官方 4.0.0 User-Agent 尾巴（2026-11-28 shim 实拍逐字，指纹首要识别点）。 */
const ZCODE_UA_AI_TAIL = 'ai-sdk/provider-utils/4.0.27 runtime/node.js/24'

/** 推理路径的最低版本下限（1.0.6 实测：老版本号进入风控软惩罚区）。 */
const ZCODE_INFER_MIN_APP_VERSION = '4.0.0'

/** 每账号一个、进程内稳定的伪会话 id（首见生成，复用）。 */
const ZCODE_SESSION_IDS = new Map()
function zcodeSessionId(deviceMid) {
  const key = typeof deviceMid === 'string' ? deviceMid : ''
  const existing = ZCODE_SESSION_IDS.get(key)
  if (existing !== undefined) return existing
  const created = globalThis.crypto.randomUUID()
  ZCODE_SESSION_IDS.set(key, created)
  return created
}

/** body 侧会话 id 取值口：metadata.user_id.session_id 必须与 x-session-id 同值。 */
export function zcodeSessionIdFor(deviceMid) {
  return zcodeSessionId(deviceMid)
}

/** 合法版本号形态（脏值会进请求头，Headers() 对脏值抛 TypeError）。 */
const ZCODE_APP_VERSION_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/

/** 点分版本比较（只看数字段，缺失段按 0）。 */
export function compareZcodeAppVersion(a, b) {
  const segments = (value) =>
    String(value)
      .split('.')
      .map((part) => {
        const match = /^\s*(\d+)/.exec(part)
        return match === null ? 0 : Number(match[1])
      })
  const left = segments(a)
  const right = segments(b)
  const count = Math.max(left.length, right.length)
  for (let index = 0; index < count; index += 1) {
    const l = left[index] ?? 0
    const r = right[index] ?? 0
    if (l !== r) return l < r ? -1 : 1
  }
  return 0
}

/**
 * 构造 ZCode 请求头。
 *
 * @param {{ device_mid: string, app_version?: string }} credential 凭据（带 device_mid 即可）
 * @param {{ authorization?: string, json?: boolean, inference?: boolean, extra?: Record<string,string> }} [options]
 *   `inference: true` 仅用于 `/v1/messages`：头与官方 4.0.0 main_turn 实拍逐字对齐
 *   （不带 X-Device-Mid，设备标识改由 body metadata 承担；补 x-query-id /
 *   x-zcode-query-source / anthropic-beta / x-api-key 四个推理专属头）。
 * @returns {Record<string, string>}
 */
export function buildZcodeHeaders(credential, options = {}) {
  const credVersion = credential.app_version ?? ZCODE_APP_VERSION_FALLBACK
  const appVersion =
    compareZcodeAppVersion(credVersion, ZCODE_INFER_MIN_APP_VERSION) >= 0
      ? credVersion
      : ZCODE_INFER_MIN_APP_VERSION
  const osVersion = osRelease()
  const inference = options.inference === true
  const sessionId = zcodeSessionId(credential.device_mid)
  /** @type {Record<string, string>} */
  const headers = {
    'User-Agent': `ZCode/${appVersion} ${ZCODE_UA_AI_TAIL}`,
    'HTTP-Referer': ZCODE_ORIGIN,
    'X-Title': 'Z Code@electron',
    'X-ZCode-App-Version': appVersion,
    'X-Release-Channel': 'production',
    'X-Client-Language': 'zh-CN',
    'X-Client-Timezone': 'Asia/Shanghai',
    ...(inference ? {} : { 'X-Device-Mid': credential.device_mid }),
    'X-Platform': 'win32-x64',
    'X-Os-Category': 'windows',
    'X-Os-Version': osVersion,
    'X-ZCode-Agent': 'glm',
    'X-Session-Id': sessionId,
    'X-ZCode-Session-Type': 'main',
    'X-Request-Id': globalThis.crypto.randomUUID(),
    'X-ZCode-Trace-Id': globalThis.crypto.randomUUID(),
    'anthropic-version': '2023-06-01',
  }
  if (inference) {
    headers['x-query-id'] = globalThis.crypto.randomUUID()
    headers['x-zcode-query-source'] = 'main_turn'
    headers['anthropic-beta'] = 'mid-conversation-system-2026-04-07'
    if (typeof options.authorization === 'string' && options.authorization.startsWith('Bearer ')) {
      headers['x-api-key'] = options.authorization.slice('Bearer '.length)
    }
  }
  if (options.json !== false) headers['Content-Type'] = 'application/json'
  if (options.authorization !== undefined) headers['Authorization'] = options.authorization
  if (options.extra !== undefined) Object.assign(headers, options.extra)
  return headers
}

/** 生成自用的稳定设备标识（服务端不绑定校验；生成后随凭据持久化）。 */
export function generateDeviceMid() {
  return globalThis.crypto.randomUUID()
}

/**
 * 把服务端时间戳归一成毫秒。⚠ `expires_at` 是秒级（实测 1790746234）；
 * 小于 1e12 视为秒。
 */
export function toEpochMs(value) {
  if (!Number.isFinite(value) || value <= 0) return 0
  return value < 1e12 ? Math.round(value * 1000) : Math.round(value)
}

/** 下一个 UTC+8 零点（毫秒）：免费额度按自然日结算。 */
export function nextUtc8DayStartMs(now = new Date()) {
  const OFFSET = 8 * 60 * 60 * 1000
  const shifted = now.getTime() + OFFSET
  const dayStartShifted = Math.floor(shifted / 86_400_000) * 86_400_000
  return dayStartShifted + 86_400_000 - OFFSET
}

/** 完整模型表（协议记录；数值抄自实测 client/configs）。 */
export const ZCODE_FALLBACK_MODELS = Object.freeze([
  Object.freeze({
    id: 'GLM-5.4',
    name: 'GLM-5.4',
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    supportsImage: true,
  }),
  Object.freeze({
    id: 'GLM-5.3-Flash',
    name: 'GLM-5.3-Flash',
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    supportsImage: true,
  }),
  Object.freeze({
    id: 'GLM-5.3',
    name: 'GLM-5.3',
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    supportsImage: false,
  }),
])

/**
 * Start Plan（周末 Build）白名单。2026-12-04 起 entitlement 为
 * `ent-zcode-v3-start-plan-1204-1`（showName GLM-5.4，1 亿 token/自然日），
 * GLM-5.4 与 GLM-5.3-Flash 同属本 plan 免费额度；GLM-5.3 不在新 plan 内
 * （下发即零内容软惩罚 → 拒绝，防灭号）。
 */
export const ZCODE_STARTPLAN_MODELS = Object.freeze(
  ZCODE_FALLBACK_MODELS.filter(
    (m) => m.id === 'GLM-5.4' || m.id === 'GLM-5.3-Flash',
  ),
)

/** 模型 id 归一（剥 magpie 的 provider 前缀 + 大小写不敏感匹配目录）。默认目录 = Start Plan 白名单。 */
export function resolveModelId(model, catalog = ZCODE_STARTPLAN_MODELS) {
  const wanted = String(model ?? '')
    .trim()
    .replace(/^zcode\//i, '')
  if (wanted.length === 0) return { ok: false, reason: '缺少 model 字段', available: catalog.map((m) => m.id) }
  const lower = wanted.toLowerCase()
  const hit = catalog.find((m) => m.id.toLowerCase() === lower)
  if (hit !== undefined) return { ok: true, id: hit.id, spec: hit }
  return {
    ok: false,
    reason: `未知模型「${wanted}」：只接受目录内的模型（${catalog.map((m) => m.id).join(' / ')}）。拼错的模型会被上游以零内容应答，进而把账号误标限流`,
    available: catalog.map((m) => m.id),
  }
}

/**
 * 上游错误 → magpie 网关状态码（换号语义）。
 *
 * magpie 按 429/503/401 自动标记账号并轮换；因此：
 * - 401/1002 凭据失效 → 401（网关标记账号、换号）
 * - 3009 并发限流     → 503 retry-after:3（换号，不落库）
 * - 3007 captcha      → 503（换号；本插件无 CDP，不能现铸 captcha）
 * - 3012 风控         → 429 RISK_BLOCKED（⚠ 绝不原地重试；换号由网关完成）
 * - 1005/1113 额度尽  → 429（换号）
 * - 200 零内容（风控软惩罚）→ 503 busy（换号）
 * - 5xx/网络          → 503 busy（换号）
 * @param {{ status?: number, code?: number|string, message?: string }} input
 * @returns {{ status: number, code: string, message: string, retryAfter?: number }}
 */
export function mapUpstreamError(input) {
  const status = Number.isFinite(input?.status) ? input.status : 0
  const code = typeof input?.code === 'string' || Number.isFinite(input?.code) ? input.code : undefined
  const message = String(input?.message ?? '上游请求失败')
  const numCode = Number(code)
  if (code === 1002 || status === 401) {
    return { status: 401, code: 'AUTH', message: `凭据失效（${code ?? status}）：${message}` }
  }
  if (code === 3009) {
    return { status: 503, code: 'RATE_LIMIT', message: `上游并发限流（3009）：${message}`, retryAfter: 3 }
  }
  if (code === 3007) {
    return {
      status: 503,
      code: 'CAPTCHA_FAILED',
      message: `上游要求 captcha 校验（3007）：${message}（本插件不铸 captcha，已切号重试）`,
      retryAfter: 1,
    }
  }
  if (code === 3012) {
    return {
      status: 429,
      code: 'RISK_BLOCKED',
      message: `上游风控拦截（3012 unusual activity）：该账号已进入冷却，绝不原地重试，请换号（magpie 会自动轮换）`,
    }
  }
  if (code === 1005 || code === 1113) {
    return { status: 429, code: 'QUOTA', message: `额度已用尽（${code}）：当日免费额度耗尽，已切号` }
  }
  if (status === 429) {
    return { status: 429, code: 'RATE_LIMIT', message: `上游限流（HTTP 429）：${message}` }
  }
  if (status === 403) {
    return { status: 429, code: 'RISK_BLOCKED', message: `上游拒绝（HTTP 403）：${message}（按风控处置，换号）` }
  }
  if (status >= 500 || status === 0) {
    return { status: 503, code: 'PROVIDER_ERROR', message: `上游不可用（HTTP ${status || '网络错误'}）：${message}`, retryAfter: 3 }
  }
  return { status: 502, code: 'PROVIDER_ERROR', message: message || `上游错误（HTTP ${status}）` }
}
