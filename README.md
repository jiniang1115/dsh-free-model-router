# dsh-free-model-router

**专门接入免密免费模型的 DSH 插件。** 一个模型名，多条免费通道；某条通道额度耗尽时自动换路，用户看不到失败。

不用注册、不用填 API Key、不用登录。装上就有模型可用。

---

## 为什么会有这个插件

免费模型插件最大的问题不是"没有模型"，而是**模型会没**。

一个额度用完的免费模型，在用户看来和"服务挂了"没有区别——但同一台机器上，另外三条免费通道此刻是空的。一次配额墙、一次限流、一次地区拒绝、一次上游 5xx，都以"你的这轮对话死了"的形式抵达，而没有人会告诉你：换个模型 ID 就能接着聊。

这个插件只做这一件事：

```
用户请求 model = gpt-oss-20b
        │
        ├─→ Pollinations  免密（45 秒/条）
        │      ↓ 配额墙
        ├─→ Kilo 自动路由  免密（免费池自动选模型）
        │      ↓ 额度耗尽
        ├─→ Kilo 免费池      免密（12 个免费模型）
        │      ↓ 全线耗尽
        └─→ 天翼 TeleAgent  中国电信通道（账号免费额度）
```

## 通道一览

下面每一行都在**接入当天实测过**，结论不是猜的。复现方式见文末。

| 通道 | 是否需要凭据 | 端点 | 实测结论 |
| --- | --- | --- | --- |
| **Pollinations** | ❌ 免密 | `https://text.pollinations.ai/openai` | 匿名可用。限速 1 条 / 45 秒 / IP，`retry-after` 头会告知剩余秒数。重复的相同 prompt 命中缓存，不消耗额度。 |
| **Kilo** | ❌ 免密 | `https://ai-gateway.kilo.ai/api/v1` | 匿名可用。免费池当前 12 个模型，含两个自动路由（`kilo-auto/free`、`openrouter/free`）——自动路由会自选当下可用的免费模型。 |
| **OVHcloud AI** | ❌ 免密 | `https://oai.endpoints.kepler.ai.cloud.ovh.net/v1` | 匿名可用，但匿名额度是**每 IP 每年 1 次**。因此只作最后兜底，排在链路末尾。 |
| **天翼 TeleAgent** | 🔑 账号 | `https://agent.teleai.com.cn/superCowork/sapi` | 中国电信云端网关，按官方客户端的双层 HMAC-SHA256 签名。需要登录账号，用账号自带的免费额度。 |

**不在此列的通道**（OpenRouter、SambaNova、NVIDIA NIM、Groq、Gitee AI、ModelScope、硅基流动、阿里百炼、智谱、DeepSeek、火山引擎、百度千帆、腾讯混元、MiniMax、StepFun）——**实测全部需要 API Key**，"免费"是注册之后的事，不是匿名可用。它们不在本插件的免密列表里。

> 9router 不是远程端点。它是自建的本地代理（`npm i -g 9router` → `http://localhost:20128/v1`），需要你自己的各家凭据，不能当作免密上游。

## 安装

```bash
dsh plugin --profile <你的 profile> add dsh-free-model-router
```

或直接在插件管理器里搜索 `dsh-free-model-router` 安装。

安装后模型选择器里会出现 **Free model router** 分组。

也可以直接从源码装：

```bash
git clone https://github.com/jiniang1115/dsh-free-model-router.git
dsh plugin --profile <你的 profile> add "file:$(pwd)"
```

## 三条设计规矩

### 1. 失败分四类，只有三类值得换路

把"这一轮死了"分清楚，路由器才知道该换路还是该放弃：

| 类别 | 例子 | 换路吗 |
| --- | --- | --- |
| `request` | 请求体畸形、模型不存在 | **不换**。换个通道只会拿到同样的拒绝，白白烧掉下一条通道的额度。 |
| `account` | 配额用完、凭据过期、限流 | 换。换一条通道就是另一份额度。 |
| `provider` | 地区封锁、硬性容量墙 | 换。 |
| `transient` | 网络抖动、上游 5xx | 同一条通道退避后重试。 |

分类逻辑在 `src/classify.js`，每个分类都有对应的离线测试。

### 2. 拒绝过的通道会去睡觉

一条通道拒绝之后会进入冷却（配额墙 60 秒，凭据失效 10 分钟），下一次对话直接从还醒着的通道开始。不这样的话，一条已经用完的通道会在每一轮里被反复走过。

冷却时长用上游自己给的 `retry-after` 覆盖——网关说"37 秒后再来"，就 37 秒后来。

### 3. 链路是「通道 × 模型」，不是「通道」

模型 ID 不属于某一条通道。`gpt-oss-20b` 在 Pollinations 和 OVH 上都有，Kilo 只有一个自动路由会代答。所以链路的每一步是 `(通道, 模型)`，自动路由排在中间——它能替任何模型答。

## 天翼 TeleAgent 通道

这一条是**为中文用户补的**：它走中国电信的云端网关，账号自带的免费额度。

请求按官方桌面客户端的方式签名，两轮嵌套 HMAC-SHA256：

```
K        = X-Token 里 JWT 的第三段（签名段）
m1       = ["superagent-auth-v1", token, installId, tsSec, nonce].join("/")
sig1     = hex(HMAC_SHA256(K, m1))
bodyHash = hex(SHA256(实际发送的字节))
m2       = ["superagent-auth-v1", METHOD, signPath, tsSec, nonce, appVersion, bodyHash].join("\n")
sig2     = hex(HMAC_SHA256(sig1, m2))
```

几个踩过才知道的坑，都写在 `src/teleagent.js` 的注释里：第一轮用 `/` 连接，第二轮用 `\n`；密钥是 JWT 的签名段而不是渠道 key；时间戳是**秒**不是毫秒；body 摘要必须覆盖**实际发出去的字节**（所以请求体只序列化一次，签名与发送共用同一串字节）。

凭据存在 harness 的凭据存储里，键名 `free-router/lane-credentials/teleagent`，值形如：

```json
{ "token": "<tenant>:<JWT>", "device_id": "...", "install_id": "..." }
```

没有凭据时这条通道会被**跳过**，而不是让整轮对话失败。

## 隐私与上游

- 本插件不托管、不修改、不过滤任何模型输出。
- 你的 prompt、工具结果与附图会作为普通推理请求发给**你选中的那个通道的上游**——和调用任何模型 API 完全一样。
- 额度与用量数据只落在本机 `DSH_HOME` 下；本插件本身不落盘任何统计。
- 免费不等于无限，也不等于私有。免费额度的政策由上游单方面决定，随时可能限流、收费或下线。**请勿通过免费通道发送密码、密钥、个人身份信息或商业机密。**
- Kilo 的免费池明确声明 prompt 可能被上游记录并用于改进服务。

## 开发

```bash
npm test              # 离线套件：分类、配对、流投影、签名
node test/chain.test.mjs   # 离线套件：链路、降级、冷却（打桩，不出网）
node test/live.test.mjs    # 实网套件：真的打一次免费通道
node .probe/probe.mjs      # 通道连通性实测（复现本文表格）
```

离线套件完全不出网：链路的每一条通道都被换成"按剧本拒绝"的桩，所以"配额墙之后换路"这件事是被**证明**的，不是被观察的。

实网套件和探针要手动跑——依赖第三方可用性的东西不是测试，是探针。

## 发布

推送到 GitHub：

```bash
set GH_TOKEN=github_pat_...
node scripts/publish-github.mjs
```

脚本会建仓（已存在则跳过）、推 `main`、打 `v<version>` 标签，然后**核对远端文件清单**——只报"push 成功"却没把文件传上去，是最该抓的那种失败。

发布到 npm 时**必须显式指定公网 registry**：

```bash
npm publish --registry=https://registry.npmjs.org/
```

包里的 `.npmrc` 已经把 registry 钉死在 `registry.npmjs.org/`，覆盖全局设置——机器的全局 npm 配置指向公司 Nexus 镜像，而个人包不该进公司的仓库。

## 目录

```
index.js          插件入口：注册路由、目录、发现
src/channels.js   通道清单（实测数据）
src/router.js     链路、冷却、粘性
src/classify.js   失败分类
src/http.js       传输、SSE 读取、体型嗅探
src/messages.js   harness 消息 ↔ wire 消息
src/stream.js     wire SSE → harness StreamChunk
src/teleagent.js  天翼签名
```

## 许可证

MIT
