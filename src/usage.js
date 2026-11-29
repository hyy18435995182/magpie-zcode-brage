// 用量查询：GET /api/v1/zcode-plan/billing/balance → magpie usage windows。
// 桶形（实测）：data.balances[] = { plan_id, show_name, unit_type, total_units,
// used_units, remaining_units, available_units, expires_at(秒级) }。
// 未生效权益在 data.plans[].entitlements[]（effective_at > server_time），
// balances 不列 —— 不补的话面板会显示 0/0 让用户以为领取失败（DSH 0.4.7 教训）。

import { buildZcodeHeaders, toEpochMs } from "./upstream.js";
import { ZCODE_BILLING_BALANCE_URL } from "./upstream.js";

const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

/**
 * @param {{ jwt: string, deviceMid: string, label?: string, appVersion?: string }} cred parseCredential 的结果
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<{ ok: boolean, error?: string, buckets: Array, pending: Array, until?: number }>}
 */
export async function fetchUsage(cred, fetchImpl = globalThis.fetch) {
  const credential = { device_mid: cred.deviceMid, app_version: cred.appVersion };
  try {
    const response = await fetchImpl(ZCODE_BILLING_BALANCE_URL, {
      method: "GET",
      headers: buildZcodeHeaders(credential, {
        authorization: `Bearer ${cred.jwt}`,
        json: false,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      return {
        ok: false,
        error: `余额查询失败（HTTP ${response.status}）：${text.slice(0, 160)}`,
        buckets: [],
        pending: [],
      };
    }
    const parsed = await response.json().catch(() => undefined);
    const data = parsed?.data;
    if (data === undefined) {
      return { ok: false, error: "余额响应缺 data", buckets: [], pending: [] };
    }
    if (typeof data.displayMode === "string" && data.displayMode === "enterprise") {
      // 企业版不下发额度数字；不要显示成 0（0 是「已用光」的语义）。
      return {
        ok: true,
        error: "企业版账号：服务端不下发额度数字",
        buckets: [],
        pending: [],
      };
    }
    const serverNowMs = toEpochMs(num(data.server_time) ?? 0) || Date.now();
    const buckets = [];
    for (const item of Array.isArray(data.balances) ? data.balances : []) {
      if (typeof item !== "object" || item === null) continue;
      buckets.push({
        planId: typeof item.plan_id === "string" ? item.plan_id : undefined,
        showName: typeof item.show_name === "string" ? item.show_name : undefined,
        unitType: typeof item.unit_type === "string" ? item.unit_type : undefined,
        totalUnits: num(item.total_units),
        usedUnits: num(item.used_units),
        remainingUnits: num(item.remaining_units),
        availableUnits: num(item.available_units),
        expiresAt: toEpochMs(num(item.expires_at) ?? 0),
      });
    }
    const pending = [];
    for (const plan of Array.isArray(data.plans) ? data.plans : []) {
      if (typeof plan !== "object" || plan === null) continue;
      for (const item of Array.isArray(plan.entitlements) ? plan.entitlements : []) {
        if (typeof item !== "object" || item === null) continue;
        const effectiveAtMs = toEpochMs(num(item.effective_at) ?? 0);
        const grantUnits = num(item.grant_units);
        if (effectiveAtMs === 0 || !(grantUnits > 0) || effectiveAtMs <= serverNowMs) continue;
        pending.push({
          showName: typeof item.show_name === "string" ? item.show_name : undefined,
          unitType: typeof item.unit_type === "string" ? item.unit_type : undefined,
          grantUnits,
          effectiveAt: effectiveAtMs,
        });
      }
    }
    pending.sort((a, b) => a.effectiveAt - b.effectiveAt);
    /** 有余额的桶按到期升序，取最早到期作为 until。 */
    const active = buckets
      .filter((bucket) => (bucket.availableUnits ?? bucket.remainingUnits ?? 0) > 0)
      .sort((a, b) => (a.expiresAt || Infinity) - (b.expiresAt || Infinity));
    let until;
    for (const bucket of active) {
      if (Number.isFinite(bucket.expiresAt) && bucket.expiresAt > 0) {
        until = bucket.expiresAt;
        break;
      }
    }
    return { ok: true, buckets, pending, until };
  } catch (error) {
    return {
      ok: false,
      error: String(error?.message ?? error),
      buckets: [],
      pending: [],
    };
  }
}

/**
 * balance 结果 → magpie usage windows。
 *
 * ⚠ magpie 的 quotaOfPlugin 映射（plugin_usage.go）：只给 {amount, limit} 不给
 * used 时，amount>0 会算份额，**amount=0 会被当成「没给已用份额」打成纯文本行**
 * ——整个账号只有文本行时卡片显示「暂无额度数据」。所以必须给 `used`（0~100
 * 的百分比），新账号 used=0 也是合法份额。
 */
export function usageWindows(usageResult) {
  const windows = [];
  for (const bucket of Array.isArray(usageResult?.buckets) ? usageResult.buckets : []) {
    const total = num(bucket.totalUnits) ?? 0;
    const available = bucket.availableUnits ?? bucket.remainingUnits ?? 0;
    const used = bucket.usedUnits ?? Math.max(0, total - available);
    if (!(total > 0)) continue;
    windows.push({
      name: bucket.showName || "AI Token",
      used: total > 0 ? (used / total) * 100 : 0,
      amount: used,
      limit: total,
      unit: bucket.unitType === "token" || !bucket.unitType ? "tokens" : bucket.unitType,
    });
  }
  for (const item of Array.isArray(usageResult?.pending) ? usageResult.pending : []) {
    windows.push({
      name: `${item.showName || "AI Token"}（未生效）`,
      used: 0,
      amount: 0,
      limit: item.grantUnits,
      unit: item.unitType === "token" || !item.unitType ? "tokens" : item.unitType,
      aside: true,
    });
  }
  return { windows, until: usageResult?.until };
}
