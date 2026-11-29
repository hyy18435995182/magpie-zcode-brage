// agent2api 导出文件 → magpie zcode 凭据行（每行一个 JSON，direct 粘贴）
// 用法：node convert-a2a.mjs <导出.json...>，输出到 stdout + 追加桌面 zcode-credentials.txt
import { readFileSync, appendFileSync, existsSync } from "node:fs";

const files = process.argv.slice(2);
const out = [];
for (const file of files) {
  const doc = JSON.parse(readFileSync(file, "utf8"));
  const rows = Array.isArray(doc?.accounts) ? doc.accounts : [doc];
  for (const r of rows) {
    const jwt = r.jwt ?? r.pluginSecret?.jwt ?? r.accessToken ?? r.pluginSecret?.accessToken ?? "";
    const deviceMid = r.deviceMid ?? r.pluginSecret?.deviceMid ?? "";
    if (!/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(jwt ?? "")) {
      console.error(`[跳过] ${r.name ?? r.id}: 无合法 JWT`);
      continue;
    }
    let userId = r.userId ?? r.pluginSecret?.userId ?? "";
    if (!userId) {
      try {
        const part = jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
        userId = JSON.parse(Buffer.from(part, "base64").toString("utf8")).user_id ?? "";
      } catch {}
    }
    out.push(JSON.stringify({
      zcode_jwt: jwt,
      device_mid: deviceMid || undefined,
      user_id: userId || undefined,
      account_label: r.name ?? userId,
      app_version: "4.0.0",
      login_channel: "bigmodel",
    }));
    console.error(`[ok] ${r.name ?? r.id} → user ${userId}（jwt尾 …${jwt.slice(-8)}）`);
  }
}
if (out.length === 0) { console.error("没有可转换的凭据"); process.exit(1); }
const text = out.join("\n");
console.log(text);
// 追加桌面汇总文件（去重：按 user_id）
const desk = "C:/Users/Administrator/Desktop/zcode-credentials.txt";
const seen = new Set();
if (existsSync(desk)) {
  for (const line of readFileSync(desk, "utf8").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try { seen.add(JSON.parse(t).user_id); } catch {}
  }
}
let appended = 0;
for (const line of out) {
  const uid = JSON.parse(line).user_id;
  if (seen.has(uid)) { console.error(`[去重] user ${uid} 已在桌面文件，跳过追加`); continue; }
  appendFileSync(desk, line + "\n");
  seen.add(uid);
  appended++;
}
console.error(`\n转换 ${out.length} 条；追加桌面 zcode-credentials.txt ${appended} 条（现共 ${seen.size} 条）`);
