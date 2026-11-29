/**
 * 凭据解析：magpie 的 api 型账号只保留一个 key 字符串，所以 key 必须把
 * 推理必需的全部信息编码进去。接受两种形态（与 dsh-zcode-brage 的凭据
 * 字段名兼容，可直接粘贴 DSH 插件导出的账号）：
 *
 * 1. **裸 zcode_jwt**（`eyJxxx.yyy.zzz`）—— device_mid 由 JWT 确定性派生
 *    （同一 JWT 永远得到同一个 uuid，重启/换机一致），user_id 取 JWT payload
 *    里的 sub/user_id/id，取不到用 JWT 尾段。
 * 2. **JSON 凭据**（单行或粘贴整段）—— 字段兼容 DSH：`zcode_jwt` /
 *    `access_token` / `token`（JWT），可选 `device_mid`、`user_id`、
 *    `account_label`、`app_version`、`login_channel`。
 *
 * ⚠ device_mid 是 client-generated（服务端不绑定校验，见 DSH beginZcodeLogin
 * 注释），所以派生是合法的；但派生值必须**稳定**——同一账号两个 device_mid
 * 会被上游关联成两个设备轮流用同一 token。
 */

import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const nodeCrypto = require('node:crypto')

const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/

/** 种子 → 稳定 UUID（sha256 前 16 字节，按 RFC 4122 打 v4 版本位/变体位）。 */
export function uuidFromSeed(seed) {
  const digest = nodeCrypto.createHash('sha256').update(String(seed)).digest()
  const bytes = Uint8Array.from(digest.subarray(0, 16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** 解 JWT payload（不验签，只为取展示用 user id）。 */
export function jwtPayload(jwt) {
  try {
    const part = String(jwt).split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    return JSON.parse(Buffer.from(part, 'base64').toString('utf8'))
  } catch {
    return {}
  }
}

/**
 * 把任意形态的账号 key 归一成凭据。
 *
 * @param {string} rawKey magpie auth 记录里的 key（裸 JWT 或 JSON 字符串）
 * @returns {{ jwt: string, deviceMid: string, userId: string, label: string, appVersion: string, channel: string }}
 * @throws {Error} 无法解析出 JWT 时抛错（给 import 做失败项）
 */
export function parseCredential(rawKey) {
  const raw = String(rawKey ?? '').trim()
  if (raw.length === 0) throw new Error('凭据为空：需要 zcode_jwt（裸 JWT）或 JSON 凭据')

  let fields = {}
  if (raw.startsWith('{')) {
    try {
      fields = JSON.parse(raw)
    } catch (error) {
      throw new Error(`JSON 凭据解析失败：${error?.message ?? error}`)
    }
  }

  const jwt = String(fields.zcode_jwt ?? fields.access_token ?? fields.token ?? (JWT_RE.test(raw) ? raw : '')).trim()
  if (!JWT_RE.test(jwt)) {
    throw new Error('凭据里没有合法的 zcode_jwt（JWT 形如 xxx.yyy.zzz）')
  }

  const payload = jwtPayload(jwt)
  const derivedMid = uuidFromSeed(`zcode-brage:${jwt}`)
  const deviceMid = String(fields.device_mid ?? fields.deviceMid ?? derivedMid).trim() || derivedMid
  const userId = String(
    fields.user_id ?? fields.userId ?? payload.user_id ?? payload.sub ?? payload.id ?? payload.uid ?? jwt.slice(-12),
  )
  const label = String(fields.account_label ?? fields.label ?? fields.name ?? '').trim()
  const appVersion = String(fields.app_version ?? fields.appVersion ?? '').trim()
  const channel = String(fields.login_channel ?? fields.channel ?? 'bigmodel').trim()

  return {
    jwt,
    deviceMid,
    userId,
    label: label.length > 0 ? label : userId,
    appVersion: appVersion.length > 0 ? appVersion : '4.0.0',
    channel: channel.length > 0 ? channel : 'bigmodel',
  }
}

/**
 * import 用：从一段文本里拆出全部可入池的凭据。
 * 支持「一行一个」的裸 JWT、单行 JSON，或多行 pretty JSON（整段一个凭据）。
 *
 * @param {string} text 文件/粘贴文本
 * @returns {Array<{ ok: true, key: string, accountId: string } | { ok: false, error: string, accountId?: string }>}
 */
export function extractCredentials(text) {
  const raw = String(text ?? '').trim()
  if (raw.length === 0) return [{ ok: false, error: '文本为空' }]
  /** 整段看起来是 pretty JSON 时先试整段解析；失败（如多行每行一条独立 JSON）回退按行拆分。 */
  if (raw.startsWith('{') && raw.includes('\n')) {
    try {
      const cred = parseCredential(raw)
      return [{ ok: true, key: compactKey(cred), accountId: cred.userId }]
    } catch {
      /** 回退：整段不是单个 pretty JSON —— 继续按行拆（每行可能是一条紧凑 JSON 凭据）。 */
    }
  }
  const out = []
  let found = 0
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    const candidate = JWT_RE.test(trimmed) || trimmed.startsWith('{') ? trimmed : (trimmed.match(/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/)?.[0] ?? '')
    if (candidate.length === 0) continue
    found += 1
    try {
      const cred = parseCredential(candidate)
      out.push({ ok: true, key: compactKey(cred), accountId: cred.userId })
    } catch (error) {
      out.push({ ok: false, error: String(error?.message ?? error), accountId: candidate.slice(-8) })
    }
  }
  if (found === 0) return [{ ok: false, error: '没有找到凭据（支持一行一个裸 JWT，或整段 JSON 凭据）' }]
  return out
}

/** key 的紧凑形态：裸 JWT 存 JWT 本身；带附加字段时存紧凑 JSON。 */
function compactKey(cred) {
  const canonical = {
    zcode_jwt: cred.jwt,
    device_mid: cred.deviceMid,
    user_id: cred.userId,
    account_label: cred.label,
    app_version: cred.appVersion,
    login_channel: cred.channel,
  }
  return JSON.stringify(canonical)
}
