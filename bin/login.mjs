#!/usr/bin/env node
/**
 * ZCode 设备授权登录 CLI：跑通 oauth/cli 设备码流，打印可粘贴进 magpie
 * 「ZCode 凭据」输入框的 JSON 凭据。
 *
 * 用法：
 *   node bin/login.mjs            # 国内（bigmodel）渠道
 *   node bin/login.mjs --zai      # 国际（Z.AI）渠道
 *
 * 流程：打印授权 URL → 在浏览器打开并登录 → 本 CLI 自动轮询 → 授权完成
 * 后打印凭据 JSON。device_mid 由本机生成并写进凭据（服务端不绑定校验，
 * 每个账号固定一个即可，不要每次登录换新）。
 */

import {
  ZCODE_OAUTH_CLI_INIT_URL,
  LOGIN_CHANNELS,
  buildZcodeHeaders,
  generateDeviceMid,
  normalizeLoginChannel,
  toEpochMs,
  zcodeOauthCliPollUrl,
} from "../src/upstream.js";

const args = process.argv.slice(2);
const zaiFlag = args.includes("--zai") || args.includes("-z");
const channel = normalizeLoginChannel(zaiFlag ? "zai" : (args.find((a) => !a.startsWith("-")) ?? "bigmodel"));
const appVersion = "4.0.0";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const flowSecret = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(32)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

  console.error(`渠道：${LOGIN_CHANNELS[channel].label}`);
  const initResponse = await fetch(ZCODE_OAUTH_CLI_INIT_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${flowSecret}`,
      "Content-Type": "application/json",
      "User-Agent": `ZCode/${appVersion}`,
      "HTTP-Referer": "https://zcode.z.ai",
      "X-ZCode-App-Version": appVersion,
      "X-Platform": "win32",
    },
    body: JSON.stringify({ provider: channel }),
    signal: AbortSignal.timeout(30_000),
  });
  const initText = await initResponse.text();
  if (!initResponse.ok) {
    console.error(`授权初始化失败（HTTP ${initResponse.status}）：${initText.slice(0, 300)}`);
    process.exit(1);
  }
  const initData = JSON.parse(initText)?.data ?? {};
  const flowId = initData.flow_id;
  const authorizeUrl = initData.authorize_url;
  if (typeof flowId !== "string" || typeof authorizeUrl !== "string") {
    console.error(`授权初始化响应缺 flow_id/authorize_url：${initText.slice(0, 300)}`);
    process.exit(1);
  }
  const expiresAt = toEpochMs(typeof initData.expires_at === "number" ? initData.expires_at : 0) || Date.now() + 600_000;
  const intervalSec = Math.max(1, Number(initData.poll_interval_sec) || 2);

  console.error("\n请在浏览器打开下面的链接并完成登录：\n");
  console.error(`  ${authorizeUrl}\n`);

  const deadline = Math.min(expiresAt, Date.now() + 600_000);
  let data;
  for (;;) {
    if (Date.now() >= deadline) {
      console.error("授权超时，请重新运行。");
      process.exit(1);
    }
    await sleep(intervalSec * 1000);
    let parsed;
    try {
      const response = await fetch(zcodeOauthCliPollUrl(flowId), {
        method: "GET",
        headers: {
          Authorization: `Bearer ${flowSecret}`,
          "User-Agent": `ZCode/${appVersion}`,
          "HTTP-Referer": "https://zcode.z.ai",
          "X-ZCode-App-Version": appVersion,
        },
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) continue;
      parsed = await response.json();
    } catch {
      continue;
    }
    if (parsed?.code !== 0) continue;
    data = parsed.data;
    const status = typeof data?.status === "string" ? data.status : "";
    if (status === "pending") {
      process.stderr.write(".");
      continue;
    }
    if (status === "failed") {
      console.error("\n用户拒绝了授权或授权失败。");
      process.exit(1);
    }
    if (status === "ready") break;
    console.error(`\n轮询状态无法识别：${status}`);
    process.exit(1);
  }

  const pick = (...values) => values.find((value) => typeof value === "string" && value.length > 0);
  const jwt = pick(data?.token, data?.access_token, data?.accessToken);
  if (!jwt) {
    console.error(`\n响应里没有 token（实际字段：${Object.keys(data ?? {}).join(", ") || "(空)"}）`);
    process.exit(1);
  }
  const userId = pick(data?.user?.user_id, data?.user?.id, data?.user_id, data?.userId, data?.uid) ?? jwt.slice(-12);
  const label = pick(data?.user?.name, data?.user?.email, data?.account?.name) ?? userId;

  const credential = {
    zcode_jwt: jwt,
    device_mid: generateDeviceMid(),
    user_id: userId,
    account_label: label,
    app_version: appVersion,
    login_channel: channel,
  };
  console.error("\n✅ 授权完成。把下面整段 JSON 粘进 magpie 的「ZCode 凭据」输入框（或存成一行）：\n");
  console.log(JSON.stringify(credential));
}

main().catch((error) => {
  console.error(`登录失败：${error?.message ?? error}`);
  process.exit(1);
});
