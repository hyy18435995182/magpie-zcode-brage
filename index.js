// magpie-zcode-brage — 把 ZCode Start Plan（zcode.z.ai，GLM-5.4 / GLM-5.3-Flash
// 免费额度；Start Plan 白名单两档）接入 magpie 网关的 OpenCode provider 插件。
//
// 导出 async (input, options) => ({ config, auth })。
// provider id: zcode；每条 sign-in = 一个账号凭据（裸 zcode_jwt 或 JSON 凭据）。
// 多账号轮换由 magpie 网关账号池负责（插件返回 429/503/401 即换号）。
// 协议指纹（官方 4.0.0 main_turn 逐字对齐的三道准入闸门 + 18 头）移植自
// dsh-zcode-brage v1.0.9（2026-11 实测纪律）。

import { createWire } from "./src/wire.js";
import { modelConfig } from "./src/models.js";
import { fetchUsage, usageWindows } from "./src/usage.js";
import { extractCredentials, parseCredential } from "./src/credential.js";
import { ZCODE_STARTPLAN_MODELS } from "./src/upstream.js";

const PROVIDER_ID = "zcode";
// 占位 URL：请求不会真的发出去，loader.fetch 会整体接管。
const API_BASE = "https://zcode.brage.invalid/v1";

const INVALID_KEY_MESSAGE =
  "凭据无效：需要裸 zcode_jwt（JWT 形如 xxx.yyy.zzz）或 JSON 凭据（zcode_jwt/device_mid 字段，兼容 dsh-zcode-brage 导出）";

export default async function plugin(input, options = {}) {
  const wires = new Map(); // jwt+deviceMid -> handle

  const logger = (msg) => {
    try {
      console.log(`[zcode] ${msg}`);
    } catch {}
  };

  function accountOf(auth) {
    const key = auth?.type === "api" ? auth.key : (auth?.key ?? auth?.access ?? "");
    try {
      return parseCredential(key);
    } catch {
      throw new Error(INVALID_KEY_MESSAGE);
    }
  }

  function wireFor(cred) {
    const cacheKey = `${cred.deviceMid}:${cred.jwt.slice(-32)}`;
    let handle = wires.get(cacheKey);
    if (!handle) {
      handle = createWire({
        jwt: cred.jwt,
        deviceMid: cred.deviceMid,
        appVersion: cred.appVersion,
        modelCatalog: ZCODE_STARTPLAN_MODELS,
        logger,
      });
      wires.set(cacheKey, handle);
    }
    return handle;
  }

  // 凭据解析失败时给恒 401 的 stub：magpie 网关能正常标记/换号。
  const invalidKeyHandle = () =>
    new Response(JSON.stringify({ error: { message: INVALID_KEY_MESSAGE, type: "zcode_error", code: "zcode_AUTH" } }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });

  // magpie 宿主以 h.hooks.config(config) 传入可变对象，
  // 返回值被忽略：必须改写入参，而不是返回新对象。
  const config = async (config) => {
    config.provider ??= {};
    config.provider[PROVIDER_ID] = modelConfig(API_BASE);
  };

  const auth = {
    provider: PROVIDER_ID,
    methods: [
      {
        type: "api",
        label: "ZCode 凭据（裸 JWT 或 JSON）",
      },
    ],
    // 批量导入：一行一个裸 JWT，或整段 JSON 凭据（兼容 dsh-zcode-brage 导出）。
    // api 型成功结果须带 key（host keptAs 只留 refresh 或 key）。
    import: (texts) => {
      // 宿主传字符串数组；防御裸字符串（for-of 会逐字符迭代出垃圾失败项）。
      const list = typeof texts === "string" ? [texts] : (texts ?? []);
      const out = [];
      for (const text of list) {
        for (const item of extractCredentials(text)) {
          if (item.ok) out.push({ type: "success", key: item.key, accountId: item.accountId });
          else out.push({ type: "failed", error: item.error, ...(item.accountId ? { accountId: item.accountId } : {}) });
        }
      }
      return out;
    },
    importFrom: "选择包含 ZCode 凭据的文本文件（一行一个 JWT，或整段 JSON 凭据）",
    importFroms: { zh: "选择包含 ZCode 凭据的文本文件（一行一个 JWT，或整段 JSON 凭据）" },
    loader: async (getAuth) => {
      // 任何解析失败（key 为空 / 不是合法凭据 / getAuth 抛错）都回恒 401 stub：
      // magpie 网关按 401 标记账号并换号，而不是让请求链路直接崩。
      let key = "";
      try {
        const a = await getAuth();
        key = a?.type === "api" ? a.key : (a?.key ?? a?.access ?? "");
      } catch {
        return { apiKey: "", baseURL: API_BASE, fetch: invalidKeyHandle };
      }
      let cred;
      try {
        cred = parseCredential(String(key ?? "").trim());
      } catch {
        return { apiKey: key, baseURL: API_BASE, fetch: invalidKeyHandle };
      }
      return {
        apiKey: cred.jwt,
        baseURL: API_BASE,
        fetch: wireFor(cred),
      };
    },
    usage: async (getAuth) => {
      const cred = accountOf(await getAuth());
      const r = await fetchUsage(cred);
      if (!r.ok) {
        return {
          plan: "magpie-zcode-brage",
          user: cred.label,
          windows: [],
          error: String(r.error ?? "用量查询失败"),
          signIn: "kept",
        };
      }
      const { windows, until } = usageWindows(r);
      return {
        plan: "magpie-zcode-brage",
        user: cred.label,
        windows,
        ...(until ? { until } : {}),
        ...(r.error ? { error: r.error } : {}),
      };
    },
  };

  return { config, auth };
}
