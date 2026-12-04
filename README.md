# magpie-zcode-brage

[magpie](https://github.com/yetone/magpie) 插件：把 **ZCode Start Plan**（智谱 Z.ai 免费额度，`zcode.z.ai` 的 Anthropic Messages 端点）接进 magpie 本地 AI 网关。

复刻自 DSH 插件 [dsh-zcode-brage](https://github.com/hyy18435995182/dsh-zcode-brage)（同一套上游协议纪律），按 magpie 插件契约（`config/auth/loader.fetch`）重写适配层。

## 模型

| 模型 | 上下文 | 输出 | 视觉 | 推理档 |
| --- | --- | --- | --- | --- |
| `zcode/GLM-5.4` | 1M | 128k | ✅ | low / high / max（默认 max） |
| `zcode/GLM-5.3-Flash` | 1M | 128k | ✅ | low / high / max（默认 max） |

> 2026-12-04 起 Start Plan（周末 Build `zcode-v3-start-plan-1204`）entitlement 为 GLM-5.4（1 亿 token/自然日），GLM-5.4 与 GLM-5.3-Flash 同属本 plan 免费白名单。GLM-5.3 虽在协议模型表里，但新 plan 不再含它（下发即零内容软惩罚 → 插件刻意不暴露，选中直接 400 拒绝）。

免费额度按 **UTC+8 自然日**结算，用量在 magpie 面板的 usage 窗口可见（含未生效权益，不显示成 0/0）。

## 安装（手动注册，每台机器一次）

> 不发 npm，直接用本地目录注册。换电脑 = clone 仓库 + 重复下面三步。

**1. 拿到插件目录**

```bash
git clone https://github.com/hyy18435995182/magpie-zcode-brage.git D:\magpie_plugins\magpie-zcode-brage
```

（或任意目录，下面命令里的路径跟着换。）

**2. 注册进 magpie**

```bash
magpie plugin add D:\magpie_plugins\magpie-zcode-brage
```

也可以在 magpie 界面里：**设置 → 插件 → 添加**，选本地目录。
（直接手改 `~/.config/magpie/plugins.json` 无效——不会触发插件扫描，必须走 CLI 或界面。）

**3. 添加供应商**

magpie 界面：**添加供应商 → 从插件**，选 **zcode**。模型列表有 `GLM-5.4` 与 `GLM-5.3-Flash`。

## 添加凭据

### 方式一：设备码登录（没有凭据时）

```bash
cd D:\magpie_plugins\magpie-zcode-brage
node bin/login.mjs          # 国内渠道（bigmodel，默认）
node bin/login.mjs --zai    # 国际渠道
```

会打印授权 URL，浏览器打开并确认后，终端输出一段凭据 JSON：

```json
{
  "zcode_jwt": "eyJhbGciOi...",
  "device_mid": "…uuid…",
  "user_id": "…",
  "account_label": "…",
  "app_version": "4.0.0",
  "login_channel": "bigmodel"
}
```

### 方式二：直接粘贴（已有凭据）

在 magpie 的 zcode 供应商登录入口（或 `magpie plugin login zcode`），选择 **ZCode 凭据（裸 JWT 或 JSON）** 导入方式，粘贴：

- 一行一个裸 JWT，或
- 上面 login.mjs 输出的 JSON（多账号整段粘贴，自动逐行识别），或
- dsh-zcode-brage 导出的账号 JSON（字段兼容，直接粘）。

裸 JWT 也能用：`device_mid` 会从 JWT 确定性派生（同 JWT 永远同一个 device，避免同账号多 device 指纹）。

## 上游协议纪律（为什么这个插件长得这么"怪"）

ZCode 免费推理端点有 **3012 风控准入三闸门**，缺一即 3012 且账号进冷却（30min→24h→停用），所以请求体必须与官方 4.0.0 客户端指纹逐字对齐，**不要"优化"任何一段**：

1. **system 三段官方身份块**：`identity`（无 cache_control）→ `stable`（ephemeral）→ `harness`（ephemeral）→ 调用方 system 追加在**最后**（末块 ephemeral）。
2. **首轮 user 消息**最前面插 `<system-reminder>` 日期块（幂等）。
3. **tools** 最后一个打 `cache_control: ephemeral` + `tool_choice: {type:"auto"}`。

其余对齐项：18 个请求头（UA 尾巴 `ai-sdk/provider-utils/4.0.27 runtime/node.js/24`、`x-api-key` 与 `Authorization` 同值、推理路径不带 `X-Device-Mid` 等）、body 指纹（`thinking:{type:"enabled"}`、`output_config:{effort:"max"}`、`metadata.user_id` 字符串化 JSON 且 session 与 `x-session-id` 同值）、每账号进程内稳定 `X-Session-Id`、每请求新 `X-Request-Id`。

## 错误码 → magpie 换号语义

| 上游 | 插件行为 |
| --- | --- |
| `3012` 风控 | **429**，绝不原地重试（重试会加重惩罚） |
| `1005`/`1113` 额度尽 | **429**（当日 UTC+8 24:00 后自动恢复） |
| `3009` 并发限流 | **503** retry-after:3 |
| `3007` captcha | **503**（换号；插件不铸码，magpie 无 CDP 宿主） |
| `401`/`1002` 凭据失效 | **401**（标记账号） |
| 200 + 零内容帧 | **503** busy（软惩罚特征，换号） |
| 200 + 业务错误 JSON | 按错误码表转换 |

magpie 网关收到 429/503/401 会自动换下一个账号重发，多账号池就是这样工作的。

## 与 dsh-zcode-brage 的差异

| | dsh-zcode-brage | magpie-zcode-brage |
| --- | --- | --- |
| 宿主 | DSH（Electron，有 CDP） | magpie（Go 网关，注入 JS） |
| 端点协议 | Anthropic Messages | 收 OpenAI `/chat/completions`，内部转 Anthropic |
| 额度领取（marketing/claim） | 有（CDP 铸 captcha） | 无（无 CDP 宿主，主链路 3007 是偶发） |
| 多账号池 | 插件内自管 DB | magpie 网关按状态码换号 |
| coding-plan 通道 | 免费撞 3012 自动切换 | 未实现（需要 biz API 凭据，v1 不做） |

## 本地验证

```bash
node test-lean.js   # 29 项离线自检（不发上游请求）
```

## License

MIT（仅供学习研究）
