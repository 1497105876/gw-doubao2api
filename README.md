# doubao-api

把 `doubao` CLI 封装成 **OpenAI 兼容 API** 的轻量网关。

任何支持 OpenAI Chat Completions 的客户端（dsh、Cherry Studio、LobeChat、OpenAI SDK……）都可以把本服务当成一个普通大模型来调用；实际上所有对话都跑在你服务器（或本机）的 `doubao` CLI 上。

> 定位：**纯模型门面**。本服务只做协议翻译——把客户端发来的 OpenAI `messages` / `stream` 转成一次 doubao CLI 调用，再把输出还原成 OpenAI 格式返回；**不会追加任何网关自己的提示词**。
> 它**不保存会话上下文、不替客户端执行工具**；调用元信息落盘在 `data/state.json`，提示词与回复正文按次单独存 `data/sessions/`，仅供管理端排查，API Key 明文不落盘（只存 SHA-256 哈希）。

---

## 特性

- **OpenAI 兼容**：`GET /v1/models`、`POST /v1/chat/completions`（`stream: true` 走 SSE，非流式返回整包 JSON）
- **工具调用**：不再往提示词里注入 `tools` 定义或任何自定义提示词；请求的 `messages` 只按原有内容铺开。响应层仍保留 `<tool_call>` 文本块到标准 `tool_calls` 的兼容解析（仅当模型自行输出该格式时生效）
- **API Key 鉴权**：`Authorization: Bearer <key>` 或 `x-api-key`，可配置多个 key，常量时间比较
- **资源控制**：
  - 最大并发 + 排队上限（超出返回 `429`）
  - 单次调用超时（`timeoutMs`）
  - 客户端断开 / 超时 / 输出超限都会终止整棵 CLI 进程树
  - 请求体大小、提示词长度上限
- **隔离**：doubao CLI 固定运行在独立的 `cli.workdir`（`-C`），默认 `--permission-mode ask_always`，权限请求一律拒绝（`cancelled`）
- **内置控制台**：浏览器打开 `/admin` 用管理密码登录，总览看成功率、token、首 token 延迟、热进程池状态与最近调用，Key 管理管密钥和全局进程池设置（n/m/t），模型页在线勾选/同步 CLI 模型，调用明细支持模糊筛选与分页大小切换；详情弹窗支持 `Esc` / 点击遮罩 / 右上角 `×` 关闭、`←` `→` 或按钮连续翻看上一条/下一条，回复/提示词/思考分标签查看并一键复制
- **多 Key 管理**：新建/启停/重置密钥/删除，密钥只存 SHA-256 哈希、明文仅创建或重置时显示一次；所有 Key 只负责鉴权与统计，共享同一个全局热进程池，不再绑定单个 Key 的会话策略
- **动态模型目录**：自动通过 `doubao model list` 获取当前账号可用模型，无需在配置文件里手写带版本号的模型 ID；控制台「模型」页可勾选想暴露的模型或一键全量同步（保存的是稳定模型名，CLI 升级后 ID 变了也会自动跟随）
- **ACP 全局热进程池**：所有 Key 共享一个 `doubao acp serve` 进程池。服务端尽量保持 `warmProcesses` 个预热好的待命空进程，每次请求取用一个空进程、结束后 `/new` 复位归还；全局最多 `maxProcesses` 个进程，池满全忙时 FIFO 排队（受 `cli.maxQueue` 限制，超出返回 `429`），空闲超过 `idleTimeoutMinutes` 且待命进程多于 `warmProcesses` 时回收多余进程。model / effort 与进程当前会话一致时跳过 `set_config_option`，不一致才热切
- **零依赖**：只用 Node.js 标准库（Node ≥ 18），`npm install` 都不需要
- **可观测**：JSON Lines 日志只记录元信息（模型、耗时、finish reason、错误），不记录提示词与 Key；详细调用明细与正文单独落盘，管理端查看
- **跨平台**：Linux / Windows / macOS 均可；Windows 下自动解析 npm 生成的 `doubao.cmd` shim

## 工作原理

```
OpenAI 客户端（dsh / Cherry Studio / 任意 SDK）
   │  Authorization: Bearer <apiKey>
   │  POST /v1/chat/completions  { model, messages, tools, stream }
   ▼
doubao-api
   ├─ 鉴权 / 校验 / 并发队列
   ├─ messages → 纯文本对话（只含角色标签与内容，不追加任何提示词）
   ├─ ACP 全局热进程池：取一个预热的 `doubao acp serve` 进程，
   │  通过 JSON-RPC `session/prompt` 发送对话文本；结束（或失败/取消）后 `session/new` 复位归还
   │  （maxProcesses=0 时退回一次性 `doubao -p -` 模式）
   └─ ACP 流式事件 / stream-json 事件 → 文本 / reasoning → OpenAI JSON 或 SSE
```

### 提示词处理

网关**不向提示词里添加任何自己的内容**：没有角色设定、没有「禁止调用内置工具」之类的限制、没有 `<tools>` 段、没有「独立对话」前缀，也没有结尾指令。`messages` 只会被整理成最简单的纯文本对话（`角色:\n内容`），原样交给 doubao CLI。

因此模型的行为完全取决于 doubao CLI 自带的人格/系统提示与客户端自己发来的 `messages`；`tools` 定义不会再出现在提示词里（仅在响应解析层保留 `<tool_call>` 的兼容解析）。CLI 仍是那个自带工具的 Agent，如果它尝试调用内置工具，由权限层（`ask_always`，ACP 下权限请求回 `cancelled`）和 systemd 的 `ReadWritePaths` 兜底。

## v2 控制台与 Key 管理

控制台路径默认 `/admin`，用**管理密码**登录（环境变量 `DOUBAO_ADMIN_PASSWORD`，与调用用的 API Key 分开）。登录后在浏览器 `sessionStorage` 保存临时管理令牌：闲置 2 小时或自登录起满 24 小时自动失效，服务重启也会失效；同一 IP 15 分钟内连续输错 5 次密码会被锁定 15 分钟（返回 429）。

三个视角：

- **总览**：总请求、成功率、累计 token、平均首 token、平均耗时、热进程池状态（总进程 / 忙碌 / 待命空进程 / 启动中 / 复位中 / 排队与进程列表）、耗时柱状图、模型分布、最近调用简表
- **Key 管理**：热进程池全局设置（最大进程数 n、待命空进程 m、空闲超时 t，立即生效并持久化）；新建 Key、启停、重置密钥、删除；列表里密钥一律 `********`，明文只在创建/重置弹窗出现一次。所有 Key 共享全局进程池，不再设置单 Key 会话策略或手动释放进程
- **调用明细**：按 Key / 状态 / 模型筛选并分页；每条含时间、客户端 IP、首 token 延迟、总用时、排队耗时、输入/输出 token、状态码、错误码、finish_reason、运行方式（常驻 / 一次性）、请求与响应大小；点开一行可看该次调用的提示词与回复正文

落盘位置（默认，可用环境变量覆盖）：

| 文件 | 内容 | 上限 |
|---|---|---|
| `data/state.json` | Key 哈希与统计、调用明细 | 最近 5000 条调用，原子写 + 节流 |
| `data/sessions/<keyId>/<callId>.jsonl` | 每次调用的提示词、回复正文、思考内容 | 每 Key 最近 50 个会话，单条正文截断 32KB |

**账号级上下文限制（重要）**：doubao CLI 2.41.1 的上下文属于登录账号级（共享 service 从云端拉最近会话链），不随 `session_id`、工作目录或进程隔离。本服务通过 ACP 常驻 + 每次 `session/new` + 全量 `messages` 来尽量减少干扰（已不再注入「仅依据本次对话」提示词），但**不能保证账号历史完全不渗透**。建议一个 Key 只在一个固定地方使用，不同用途拆成不同 Key；需要严格无状态隔离则应为每个 Key 配独立 doubao 账号。

## 环境要求

- Node.js ≥ 18
- `@bytedance/doubao-cli` 已安装并登录（`doubao auth status` 显示登录成功）

## 快速开始

```bash
# 1. 复制配置并填写 apiKeys（config.json 已被 .gitignore 忽略，不会被提交）
cp config.example.json config.json

# 2. 启动
npm start
# 或：node server.js
# 或：DOUBAO_API_CONFIG=/path/to/config.json node server.js
```

验证：

```bash
curl http://127.0.0.1:8790/healthz
# {"status":"ok"}

curl http://127.0.0.1:8790/v1/models \
  -H "Authorization: Bearer sk-change-me-please"
```

控制台：浏览器打开 `http://127.0.0.1:8790/admin`，输入 `DOUBAO_ADMIN_PASSWORD`（详见[v2 控制台与 Key 管理](#v2-控制台与-key-管理)）。

## 配置

配置文件默认是项目根目录的 `config.json`（可用 `DOUBAO_API_CONFIG` 指定路径）。所有字段都有默认值，参考 `config.example.json`。

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `host` | `127.0.0.1` | 监听地址。对外提供服务请放在 HTTPS 反向代理后面，不要直接暴露 |
| `port` | `8790` | 监听端口（`0` 表示由系统随机分配，主要给测试用） |
| `apiKeys` | `[]` | 首次启动迁移到 KeyStore 的种子 Key，每个 ≥ 8 个字符；之后请在控制台管理，不必写在这里 |
| `cli.bin` | `doubao` | `doubao` 可执行入口：默认从 `PATH` 查找，也可填绝对路径（Windows 下的 `doubao.cmd` 也行） |
| `cli.workdir` | `data/workdir` | CLI 的工作目录（`-C`）。相对路径按项目根目录解析，CLI 产生的文件只会落在这里 |
| `cli.model` | `""` | 传给 CLI 的 `--model`（留空 = CLI 默认模型） |
| `cli.effort` | `""` | 传给 CLI 的 `--effort`：`none`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max` |
| `cli.permissionMode` | `ask_always` | 传给 CLI 的 `--permission-mode`：`ask_always`/`ask_risky`/`always_allow`。本服务是纯模型门面，建议保持最保守的 `ask_always` |
| `cli.extraArgs` | `[]` | 追加给 CLI 的固定参数（用于适配不同版本） |
| `cli.timeoutMs` | `600000` | 单次 CLI 调用超时（毫秒，≥ 100） |
| `cli.maxConcurrent` | `2` | 仅当 `maxProcesses=0`（关闭热进程池）时生效的最大并发 CLI 任务数；池启用时并发上限跟随 `maxProcesses` |
| `cli.maxQueue` | `16` | 最大排队数，超过返回 `429 queue_full` |
| `cli.maxOutputBytes` | `4194304` | 单次 CLI 标准输出上限（字节），超出即终止 |
| `models` | `[{id:"doubao-cli", ...}]` | 静态模型映射（始终保留）；`id` 用于客户端 `model` 字段，`cliModel`/`effort` 可逐模型覆盖 CLI 参数。CLI 其他模型可在控制台「模型」页在线勾选或全量同步，无需改此文件 |
| `limits.maxBodyBytes` | `1048576` | HTTP 请求体上限（字节），超出返回 `413` |
| `limits.maxPromptChars` | `240000` | 拼好的提示词最大字符数（CLI 上限 262144 码点），超出返回 `400 prompt_too_large` |
| `dashboard.enabled` | `true` | 是否启用内置监控看板（`false` 时 `/admin` 与 `/admin/api/stats` 均返回 404） |
| `dashboard.path` | `/admin` | 看板页面路径，数据接口为 `<path>/api/stats`；不能与 `/v1/*`、`/healthz` 等内置路由冲突 |
| `dashboard.recentSize` | `100` | 内存里保留的最近请求明细条数（1–1000） |
| `maxProcesses` | `4` | 全局热进程池最多同时存在的 ACP 进程数 n（0–64，0 = 关闭进程池，全部走一次性 CLI）；可在控制台「Key 管理」在线调整，立即生效并持久化，重启后优先于本项/环境变量 |
| `warmProcesses` | `2` | 尽量保持的待命空进程数 m（0–`maxProcesses`） |
| `idleTimeoutMinutes` | `30` | 进程空闲超过多少分钟且待命进程多于 m 时回收多余进程（1–10080） |
| `logLevel` | `info` | `debug` / `info` / `warn` / `error` / `silent` |

### 环境变量

优先级：**环境变量 > config.json > 内置默认值**。

| 环境变量 | 对应配置 |
|---|---|
| `DOUBAO_API_CONFIG` | 配置文件路径 |
| `DOUBAO_API_HOST` / `DOUBAO_API_PORT` | `host` / `port` |
| `DOUBAO_API_KEYS` | `apiKeys`（逗号或空格分隔，仅首次迁移用；迁移后可移除） |
| `DOUBAO_API_LOG_LEVEL` | `logLevel` |
| `DOUBAO_API_MAX_BODY_BYTES` / `DOUBAO_API_MAX_PROMPT_CHARS` | `limits.*` |
| `DOUBAO_API_DASHBOARD_ENABLED` | `dashboard.enabled`（`false`/`0`/`off`/`no` 视为关闭） |
| `DOUBAO_API_DASHBOARD_PATH` | `dashboard.path` |
| `DOUBAO_API_DASHBOARD_RECENT_SIZE` | `dashboard.recentSize` |
| `DOUBAO_CLI_BIN` / `DOUBAO_CLI_WORKDIR` / `DOUBAO_CLI_MODEL` / `DOUBAO_CLI_EFFORT` / `DOUBAO_CLI_PERMISSION_MODE` | `cli.*` |
| `DOUBAO_CLI_TIMEOUT_MS` / `DOUBAO_CLI_MAX_CONCURRENT` / `DOUBAO_CLI_MAX_QUEUE` / `DOUBAO_CLI_MAX_OUTPUT_BYTES` | `cli.*` |
| `DOUBAO_ADMIN_PASSWORD` | 控制台管理密码（未设置则管理 API 不可用） |
| `DOUBAO_MAX_PROCESSES` / `DOUBAO_WARM_PROCESSES` / `DOUBAO_IDLE_TIMEOUT_MINUTES` | 热进程池初始设置 n / m / t（控制台改过的值存在 state.json 里且优先级更高） |
| `DOUBAO_STATE_FILE` / `DOUBAO_SESSIONS_DIR` | Key 与调用明细 / 会话正文落盘路径 |
| `DOUBAO_MAX_CALL_RECORDS` | 调用明细保留条数，默认 `5000` |

## API

### 鉴权

除 `GET /`、`GET /healthz` 与看板静态页面 `GET <dashboard.path>`（纯静态壳，不含任何数据）外都需要 API Key：

```
Authorization: Bearer <apiKey>
```

或：

```
x-api-key: <apiKey>
```

失败返回 `401`：

```json
{ "error": { "message": "API Key 无效或缺失（请使用 Authorization: Bearer <key>）", "type": "invalid_request_error", "code": "invalid_api_key" } }
```

### `GET /v1/models`

返回 `models` 里配置的静态模型，加上控制台「模型」页动态暴露的模型（动态项以**稳定模型名**作为对外 `id`）：

```json
{
  "object": "list",
  "data": [
    { "id": "doubao-cli", "object": "model", "created": 1766400000, "owned_by": "doubao-cli" },
    { "id": "doubao-cli-high", "object": "model", "created": 1766400000, "owned_by": "doubao-cli" },
    { "id": "Kimi K3.2 Flash", "object": "model", "created": 1766400000, "owned_by": "doubao-cli" }
  ]
}
```

**动态模型目录与版本号跟随**：服务通过只读命令 `doubao model list --output-format json` 获取当前账号可用模型（内存缓存 60 秒，拉取失败回退上次成功的缓存，控制台可手动刷新）。豆包 CLI 的模型 `id` 常带版本日期（如 `...-261017`）会随升级变化，而模型显示名 `name`（如 `DeepSeek V4.1 Flash`）稳定——因此控制台勾选和持久化存的是 `name`，每次请求时从最新目录解析出当时的真实 `id` 传给 CLI，客户端配置无需跟着改。

控制台「模型」页提供三种暴露模式（保存到 `data/state.json` 的 `settings.models`，立即生效、重启保留）：

- `selected`（默认）：只对外列出勾选的动态模型（外加 `models` 静态项）。
- `all`：自动同步 CLI 当前全部可用模型，以后 CLI 出新模型自动出现在 `/v1/models`。
- `static`：只列 `models` 里的静态配置项，且只接受静态模型调用。

对应的控制台管理接口（需 `x-admin-token`）：

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/admin/api/models` | 返回 `{ settings, modes, available, updatedAt, stale, error, publicModels }`；加 `?refresh=1` 强制刷新目录 |
| `PATCH` / `POST` | `/admin/api/models` | 修改 `{ mode: 'selected'\|'all'\|'static', exposed: ['模型名', ...] }`，保存即生效 |
| `POST` | `/admin/api/models/refresh` | 立即重新从 CLI 拉取模型目录并返回最新状态 |

### `POST /v1/chat/completions`

支持字段：

| 字段 | 说明 |
|---|---|
| `model` | 必填（不传则用 `models[0]`）。可填配置的 `models[].id`；非 `static` 模式下也可填 CLI 模型的**稳定名称**（如 `Kimi K3.2 Flash`）、**当前真实 ID**，或**唯一的小写连字符别名**（如 `kimi-k3.2-flash`）。没勾进 `/v1/models` 列表的模型，只要直接填它的名称/ID 也能调用；无法识别时报 `404 model_not_found` |
| `messages` | 必填，非空数组。支持 `system` / `developer` / `user` / `assistant`（含 `tool_calls`）/ `tool`（含 `tool_call_id`） |
| `tools` | 可选，OpenAI `function` 工具定义数组（最多 256 个）。定义不再写入提示词；若模型自行输出 `<tool_call>` 文本块，网关仍会解析成标准 `tool_calls` |
| `stream` | 可选，`true` 时以 SSE 返回 `chat.completion.chunk`，最后 `data: [DONE]` |
| `stream_options.include_usage` | 可选，`true` 时流式结束前额外发一个 `choices: []` 的 usage chunk |

其余 OpenAI 字段（`temperature`、`max_tokens`、`top_p` 等）会被忽略——真正的推理由 CLI 完成，本服务不调这些参数。

**错误格式**统一为：

```json
{ "error": { "message": "...", "type": "invalid_request_error | rate_limit_error | server_error", "code": "..." } }
```

| HTTP 状态 | `error.code` | 场景 |
|---|---|---|
| 400 | `invalid_json` / `invalid_request` / `invalid_messages` / `invalid_tools` / `prompt_too_large` | 请求不合法 |
| 401 | `invalid_api_key` | Key 缺失或错误 |
| 404 | `model_not_found` / `not_found` | 模型或路由不存在 |
| 405 | `method_not_allowed` | 方法不对 |
| 413 | `request_too_large` | 请求体超过 `limits.maxBodyBytes` |
| 429 | `queue_full` | 并发已满且排队也满 |
| 502 | `cli_error` / `spawn_failed` / `output_too_large` | CLI 执行失败或输出超限 |
| 504 | `timeout` | CLI 调用超时 |

#### 示例：普通文本（非流式）

```bash
curl http://127.0.0.1:8790/v1/chat/completions \
  -H "Authorization: Bearer $DOUBAO_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "doubao-cli",
    "messages": [{ "role": "user", "content": "只回复两个字：你好" }]
  }'
```

```json
{
  "id": "chatcmpl-9f2c...",
  "object": "chat.completion",
  "created": 1766400000,
  "model": "doubao-cli",
  "choices": [
    { "index": 0, "message": { "role": "assistant", "content": "你好" }, "finish_reason": "stop" }
  ],
  "usage": { "prompt_tokens": 412, "completion_tokens": 2, "total_tokens": 414 }
}
```

#### 示例：工具调用（兼容解析）

> 注意：当前版本不会把 `tools` 定义或格式约束写进提示词，模型通常不会主动输出 `<tool_call>`；下面只演示响应解析层仍然支持的格式。

```bash
curl http://127.0.0.1:8790/v1/chat/completions \
  -H "Authorization: Bearer $DOUBAO_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "doubao-cli",
    "messages": [{ "role": "user", "content": "帮我在当前目录创建 hello.txt，内容为 hello world" }],
    "tools": [{
      "type": "function",
      "function": {
        "name": "create_file",
        "description": "创建文件并写入内容",
        "parameters": {
          "type": "object",
          "properties": { "path": { "type": "string" }, "content": { "type": "string" } },
          "required": ["path", "content"]
        }
      }
    }]
  }'
```

```json
{
  "id": "chatcmpl-...",
  "object": "chat.completion",
  "created": 1766400000,
  "model": "doubao-cli",
  "choices": [{
    "index": 0,
    "message": {
      "role": "assistant",
      "content": null,
      "tool_calls": [{
        "id": "call_6ab3312743176b4d433a2d73",
        "type": "function",
        "function": { "name": "create_file", "arguments": "{\"path\":\"hello.txt\",\"content\":\"hello world\"}" }
      }]
    },
    "finish_reason": "tool_calls"
  }],
  "usage": { "prompt_tokens": 812, "completion_tokens": 34, "total_tokens": 846 }
}
```

客户端执行完工具后，把 `assistant.tool_calls` 与 `role: "tool"` 的结果按 OpenAI 规范放回 `messages`，再调一次即可继续一轮对话。

#### 流式（SSE）

`stream: true` 时返回 `text/event-stream`，每条事件形如 `data: {...}\n\n`：

```
data: {"id":"chatcmpl-...","object":"chat.completion.chunk","created":...,"model":"doubao-cli","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}

data: {...delta:{"content":"你好"}, "finish_reason":null}

data: {...delta:{"tool_calls":[{"index":0,"id":"call_...","type":"function","function":{"name":"create_file","arguments":"{\"path\":\"hello.txt\",\"content\":\"hello world\"}"}}]}, "finish_reason":null}

data: {...delta:{},"finish_reason":"tool_calls"}

data: [DONE]
```

- 流式输出里的模型思考内容（`thinking_delta`）会以 `delta.reasoning_content` 增量透传（非流式放在 `message.reasoning_content`）。
- 工具调用的文本块闭合后才会发出 `tool_calls` delta。
- 如果 CLI 报错，会发一条 `data: {"error":{...}}` 再发 `data: [DONE]`。

## 监控看板

内置一个零依赖的两层视角控制台。启动服务后浏览器打开 `http://127.0.0.1:8790/admin`（路径可由 `dashboard.path` 修改），输入 `DOUBAO_ADMIN_PASSWORD` 登录即可。

**页面内容**：

- 指标卡：当前并发 / 上限、排队数、累计请求（成功 / 失败）、成功率、流式与工具调用次数、平均耗时（p50 / p95 / max）、进程内存与运行时长
- 最近 40 次请求的耗时柱状图（绿色成功、红色失败，悬停看详情）
- 模型维度统计（请求数、成功 / 失败、平均耗时、工具调用数）
- 错误码 / `finish_reason` 分布
- 最近请求明细（最多 `dashboard.recentSize` 条，默认 100）：时间、模型、流式 / 非流式、状态码、耗时、排队耗时、finish_reason、工具调用数、估算 token、错误码

页面每 5 秒自动刷新，全部资源内联，不加载任何外部 CDN / 字体。

**数据接口**（看板页面调用的就是它，也可接你自己的脚本、告警或 Prometheus exporter；所有 `/admin/api/*` 需要管理令牌，先用管理密码登录换取）：

```bash
TOKEN=$(curl -s http://127.0.0.1:8790/admin/api/login \
  -H "content-type: application/json" \
  -d '{"password":"<管理密码>"}' | sed -E 's/.*"token":"([^"]+)".*/\1/')

curl http://127.0.0.1:8790/admin/api/stats \
  -H "x-admin-token: $TOKEN"
```

返回结构（节选）：

```json
{
  "time": 1766400000000,
  "startedAt": 1766390000000,
  "uptimeMs": 10000000,
  "service": {
    "name": "doubao-api", "version": "1.1.0",
    "models": ["doubao-cli", "doubao-cli-high"],
    "cli": { "permissionMode": "ask_always", "maxConcurrent": 2, "maxQueue": 16, "timeoutMs": 600000 }
  },
  "runtime": { "active": 1, "queued": 0, "maxConcurrent": 2, "maxQueue": 16 },
  "totals": { "requests": 42, "ok": 40, "failed": 2, "successRate": 95.2, "streaming": 11, "toolCalls": 17, "authFailures": 3 },
  "byStatus": { "200": 40, "502": 1, "429": 1 },
  "byError": { "cli_error": 1, "queue_full": 1 },
  "byFinish": { "stop": 23, "tool_calls": 17, "error": 2 },
  "byModel": { "doubao-cli": { "requests": 40, "ok": 38, "failed": 2, "avgMs": 8210, "toolCalls": 17 } },
  "latency": { "samples": 42, "avgMs": 7900, "p50Ms": 6200, "p95Ms": 21000, "maxMs": 23400 },
  "tokens": { "prompt": 182000, "completion": 9400, "total": 191400 },
  "system": { "node": "v22.0.0", "platform": "linux", "arch": "x64", "pid": 1234, "rssBytes": 88000000, "heapUsedBytes": 42000000, "heapTotalBytes": 52000000 },
  "recent": [
    { "ts": 1766400000000, "id": "chatcmpl-...", "model": "doubao-cli", "stream": false, "ok": true, "status": 200, "error": null, "finish": "stop", "toolCalls": 0, "promptTokens": 412, "completionTokens": 5, "durationMs": 3200, "queueMs": 0 }
  ]
}
```

统计口径说明：

- 一次 `/v1/chat/completions` 请求记一条：成功（HTTP 200 且 CLI 正常结束）、失败（400 / 401 / 404 / 413 / 429 / 502 / 504）、流式请求、工具调用数、按模型聚合、按 `finish_reason` 聚合、按错误码聚合；
- 流式请求在 SSE 建立后出错时 `status` 记为 `200` 但 `ok=false`、`finish="error"`、`error=<错误码>`；客户端中途断开记为 `ok=false`、`error="client_aborted"` / `"aborted"`；
- 延迟样本保留最近 500 次，平均 / p50 / p95 / max 都基于这些样本；
- 汇总指标（成功率、百分位等）在进程内存里，重启清零；调用明细与 key 统计持久化在 `data/state.json`，提示词与回复正文单独存 `data/sessions/`，均通过管理密码查看；任何接口都不返回 API Key 明文；
- 控制台页面本身是纯静态壳（不含任何数据），所有 `/admin/api/*` 接口必须带管理令牌（由 `/admin/api/login` 用管理密码换取）；
- 关闭看板：`"dashboard": { "enabled": false }`（或 `DOUBAO_API_DASHBOARD_ENABLED=false`）；改路径：`"dashboard": { "path": "/ops/panel" }`。

## 接入 dsh

dsh 的 `openai-completions` 提供商配置（`cordis.patch.yml`）可以直接指向本服务。完整示例见 [`deploy/dsh-patch.example.yml`](deploy/dsh-patch.example.yml)：

```yaml
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      doubaoapi:
        apiKeyEnv: DOUBAO_API_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:8790/v1
        models:
          - id: doubao-cli
            name: doubao-cli
            contextWindow: 128000
            maxTokens: 32000
            input:
              - text
            reasoningEfforts:
              off: null
              low: low
              medium: medium
              high: high
            compat:
              supportsDeveloperRole: false
              supportsReasoningEffort: true
              thinkingFormat: openai
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: doubaoapi
    model: doubao-cli
```

步骤：

1. 启动本服务（`npm start`），确认模型 `doubao-cli` 与端口一致；
2. 把上面的 YAML 加到某个 dsh profile 的 `cordis.patch.yml`（路径：`~/.dsh/profiles/<profile>/cordis.patch.yml`），或临时用 `--patch` 叠加：
   `dsh --profile headless --patch ./deploy/dsh-patch.example.yml --dump-config` 可先检查组合后的配置；
3. 设置环境变量 `DOUBAO_API_KEY=<你的 apiKey>`（和 `apiKeyEnv` 对应）后启动 dsh。

之后在 dsh 里说「帮我在当前目录创建 hello.txt」：dsh 会把它的 23 个工具定义发给本服务 → 本服务让 doubao CLI 输出 `<tool_call>` → 转成 `tool_calls` 返回 → **dsh 在自己的机器上执行，文件就创建在 dsh 的当前目录**。

> 说明：以上流程与下面的真机验证依赖“桥接提示词”。v2.6.0 起已把所有自定义提示词移除，`tools` 不再注入提示词，dsh 的工具调用能力不再保证可用；以下记录仅作历史参考。

> 真机验证记录（Windows + Node 22 + doubao CLI 2.41.1）：用 dsh `headless` + `--patch` 实测，dsh 成功在本地创建 `dsh-test.txt`（内容 `hello from dsh`）；期间本服务的 CLI workdir 保持为空，说明内置工具没有被调用。

## 部署到服务器（完整清单）

以 Ubuntu 22.04 / Debian 12 为例，假设用普通用户 `work` 运行服务、代码放 `/home/work/doubao-api`、Nginx 做 HTTPS 反向代理。

### 0. 装依赖 & 登录 doubao CLI

```bash
# 运行服务的普通用户（只需一次）
sudo useradd -r -m -d /home/work -s /bin/bash work

# Node.js >= 18（示例用 NodeSource 装 22 LTS）、git、nginx
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs git nginx

# doubao CLI：必须用运行服务的同一个用户装、同一个用户登录
sudo -u work -m bash -c 'npm install -g @bytedance/doubao-cli'
sudo -u work -m bash -c 'doubao --version'
# 登录（首次会给出登录链接/二维码；--qr=png 可在终端输出二维码图片路径）
sudo -u work -m bash -c 'doubao login'
sudo -u work -m bash -c 'doubao auth status --verify'   # 显示登录成功即可
```

> CLI 的登录态保存在运行用户的家目录（`~/.local/share/doubao_cli` 等）。systemd 服务、手动 `npm start` 必须用**同一个用户**，否则会报未登录。

### 1. 拉代码 & 配置

```bash
sudo -u work -m bash -c 'git clone <你的仓库地址> /home/work/doubao-api && cd /home/work/doubao-api && cp config.example.json config.json'
openssl rand -hex 24          # 生成一个强随机 API Key
sudo -u work vi /home/work/doubao-api/config.json
#   必填：apiKeys 改成上面的随机串（可配多个）
#   按需：cli.bin（which doubao 的绝对路径）、cli.maxConcurrent / maxQueue、cli.timeoutMs、models、dashboard.*
sudo -u work chmod 600 /home/work/doubao-api/config.json
```

### 2. systemd 托管

```bash
sudo install -m 644 /home/work/doubao-api/deploy/doubao-api.service /etc/systemd/system/doubao-api.service
sudo install -m 600 /home/work/doubao-api/deploy/doubao-api.env.example /etc/doubao-api.env
# 编辑 /etc/doubao-api.env：确认 DOUBAO_API_CONFIG；如 `which doubao` 不在默认 PATH 里再填 DOUBAO_CLI_BIN
sudo vi /etc/doubao-api.env

sudo systemctl daemon-reload
sudo systemctl enable --now doubao-api
systemctl status doubao-api
journalctl -u doubao-api -f
```

`deploy/doubao-api.service` 已包含：非 root 运行、`UMask=0077`、`ProtectSystem=strict` + `ReadWritePaths`（只放开项目目录与 `~/.local/share/doubao_cli`）、`TimeoutStopSec=20`、`KillMode=control-group`（停服务时回收 CLI 子进程）。如果 CLI 用 nvm 装在别处、或登录态目录不同，相应调整 `PATH` 与 `ReadWritePaths`。

### 3. HTTPS 反向代理（公网暴露时必做）

完整示例见 `deploy/nginx.conf.example`，关键点：

- `proxy_buffering off` + `proxy_read_timeout` ≥ `cli.timeoutMs`（默认 600s）：否则 SSE 流式会被 Nginx 攒着不发，长任务会被提前 504；
- `client_max_body_size` 与 `limits.maxBodyBytes` 对齐（默认 1MB，示例给 2m）；
- 8790 只监听 `127.0.0.1`，云服务器安全组 / 防火墙只放行 80、443；
- 看板 `/admin` 可在 Nginx 里用 `allow` / `deny` 限制为内网或固定 IP 访问（数据接口本身仍要 API Key）。

```bash
sudo cp /home/work/doubao-api/deploy/nginx.conf.example /etc/nginx/sites-available/doubao-api
sudo vi /etc/nginx/sites-available/doubao-api     # 改 server_name 与证书路径；或直接用 certbot --nginx 签发
sudo ln -s /etc/nginx/sites-available/doubao-api /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

### 4. 上线验证

```bash
# 本机
curl -s http://127.0.0.1:8790/healthz                                  # {"status":"ok"}
curl -s http://127.0.0.1:8790/v1/models -H "Authorization: Bearer <你的Key>"

# 公网（换成你的域名）
curl -s https://api.example.com/healthz
curl -s -X POST https://api.example.com/v1/chat/completions \
  -H "Authorization: Bearer <你的Key>" -H "Content-Type: application/json" \
  -d '{"model":"doubao-cli","messages":[{"role":"user","content":"只回复两个字：你好"}]}'

# 浏览器打开 https://api.example.com/admin ，输入管理密码看控制台
```

### 5. 日常运维

| 事项 | 做法 |
|---|---|
| 看日志 | `journalctl -u doubao-api -f`（JSON Lines：`chat` / `chat_failed` / `listening` / `shutdown` 等，不含提示词与 Key） |
| 看运行状态 | 浏览器打开 `/admin`（管理密码登录），或先 `POST /admin/api/login` 换取 `x-admin-token` 后请求 `/admin/api/stats`；`/healthz` 给探活用 |
| 更新代码 | `sudo -u work bash -c 'cd /home/work/doubao-api && git pull'` → `sudo systemctl restart doubao-api` |
| 改配置 | 编辑 `config.json` 或 `/etc/doubao-api.env` → `sudo systemctl restart doubao-api` |
| CLI 登录过期 | 用运行用户重新执行 `doubao login`（`doubao auth status --verify` 确认），然后重启服务 |
| 轮换 Key | 改 `config.json` 的 `apiKeys`（可同时配新旧两个 Key 平滑切换）→ restart |
| 备份 | 只需备份 `config.json`；服务无状态、无数据库，监控数据在内存里 |

注意事项：

- **不要用 root 运行**：doubao CLI 的权限等于运行用户权限；
- 默认只监听 `127.0.0.1`。如果要对其他机器开放，一定套一层 HTTPS 反向代理（Nginx / Caddy）并配置强 API Key；
- 如果 CLI 是用 nvm 安装的，systemd 里可能需要显式设置 `HOME=/home/work` / `PATH`；
- 停止服务时 `KillMode=control-group` 会回收正在跑的 CLI 子进程；客户端连接断开时本服务也会立即终止对应 CLI 进程树；
- 监控数据在进程内存里、重启清零；需要长期指标请定时采集 `/admin/api/stats` 或接日志系统。

## 安全说明

- `config.json`、`.env`、`data/`、`logs/` 已在 `.gitignore` 中，**不要提交**；
- API Key 只存在配置里，日志不记录；比较用 SHA-256 + `timingSafeEqual`；
- 提示词与模型输出不写任何文件，仅存在于内存与 CLI 的 stdin/stdout；
- 调用明细记录时间、客户端 IP、首 token 延迟、总用时、token、错误码等元信息；提示词与回复正文单独存 `data/sessions/`，不混在明细里；控制台接口需管理密码换取令牌（令牌闲置 2 小时 / 自登录起 24 小时过期，最多保留 64 个；登录失败按 IP 限速并记录警告日志，不记密码），页面带 CSP（禁外链、禁 iframe 嵌入）、`no-store`；客户端 IP 仅在直连来自本机反代时采信 `X-Forwarded-For` 最右项，否则使用 socket 地址；
- CLI 固定以 `-C <cli.workdir>` 运行且默认 `--permission-mode ask_always`（权限请求会被拒绝）；提示词不再限制 CLI 使用内置工具，隔离依靠权限层与 systemd `ReadWritePaths` 兜底；
- 项目代码不含任何个人路径、账号、密钥或真实模型 ID，可直接公开；
- 风险提示：拿到 API Key 的人可以消耗你 CLI 登录账号的额度，也能看到看板统计；若公网部署请做好 HTTPS 与访问控制（看板可在 Nginx 层加 IP 白名单）。

## 限制与边界

- **不注入任何自定义提示词**：网关只把 `messages` 拼成纯文本（角色标签 + 内容），不写 `tools`、不加限制性指令，也不追加「独立对话」前缀。工具调用兼容解析仍在，但模型不保证输出 `<tool_call>`，正常不会再产生 `tool_calls`。
- **只支持文本**：`image_url` 等非文本内容会被替换成占位符 `[图片已省略]`。
- **无状态**：不保存会话；上下文完全由客户端每次发来的 `messages` 决定（dsh 等 Agent 默认每次带全量历史）。
- **usage 是估算值**：doubao CLI 的 `stream-json` 结果不返回 token 用量，本服务按「CJK 字 ≈ 1 token，其他 4 字符 ≈ 1 token」粗估，仅供展示。
- **仅 OpenAI Chat Completions**：未实现 Anthropic `/v1/messages`、Embeddings、Images 等接口。
- `temperature`、`max_tokens` 等采样参数会被忽略（无法透传给 CLI）。
- 默认启用全局热进程池，并发上限与最大进程数一致（`maxProcesses`，默认 4）；`maxProcesses=0` 时退回一次性 CLI 模式，并发受 `cli.maxConcurrent` 限制且每个请求都会启动一次 CLI 进程（冷启动耗时取决于机器）。
- 监控看板是**单进程内存态**的：重启清零、不跨实例聚合；只保留最近 500 个耗时样本、最近 `dashboard.recentSize` 条请求明细，其余为累计计数。

## 测试

```bash
npm test
# unit: 60 passed, 0 failed
# http: 38 passed, 0 failed
# dom: 13 passed, 0 failed
```

- 测试使用 `tests/fake-doubao.js` 模拟 doubao CLI 的 `stream-json` 事件与 ACP `serve` 协议，**不需要联网，也不需要登录**；
- `tests/dom.test.js` 用内置的最小 DOM 树在 Node `vm` 中真实执行控制台脚本，回归前端交互：新建/编辑失败保留表单与输入、原地报错可重试、弹窗打开时暂停自动刷新、重置/删除二次确认、调用明细筛选不被刷新清空等；
- 覆盖：配置校验（含 dashboard 与热进程池 n/m/t 配置、环境变量与旧 state 兼容）、提示词构建、`<tool_call>` 解析与流式分片、metrics 汇总/环形缓冲/快照、鉴权、并发队列、非流式 / 流式文本、工具调用、`reasoning_content`、错误、超时、429、413、400，ACP 热进程池预热/取用复位/排队/取消/model-effort 热切/空闲缩容/崩溃补位/启动失败回退/超时替换，以及看板页面、`/admin/api/*` 鉴权与入账、Key 与进程池设置管理、模型失败/工具调用统计、自定义看板路径与关闭看板。

真机验证（Windows + Node 22 + doubao CLI 2.41.1）：

- `/v1/models`、非流式文本、非流式 `tool_calls`、多轮 `tool` 结果回传、流式文本、流式 `tool_calls` 全部通过；
- dsh `headless` + `--patch` 实测：模型返回 `tool_calls` → dsh 在本地成功创建 `dsh-test.txt`；CLI workdir 没有产生任何文件（内置工具未被调用）；
- 监控看板（v1.1.0）：真实 CLI 请求后 `/admin/api/stats` 正确入账（requests / ok / latency / tokens / recent）；无头浏览器打开 `/admin` 验证指标卡、耗时柱状图、模型维度、错误分布与最近请求表格渲染正常。

## 目录结构

```
doubao-api-linux/
├── server.js               # HTTP 入口、路由、OpenAI 接口与管理 API
├── lib/
│   ├── config.js           # 配置加载、默认值、环境变量覆盖、校验
│   ├── logger.js           # JSON Lines 日志
│   ├── auth.js             # Bearer / x-api-key 提取与哈希比较
│   ├── models.js           # 动态模型目录（model list 拉取、缓存回退、稳定名称解析）
│   ├── keystore.js         # Key 管理（SHA-256 哈希、原子写、统计与调用明细）
│   ├── store.js            # 会话正文单文件落盘（.jsonl）
│   ├── acp.js              # ACP v1 全局热进程池：预热待命空进程、请求取用与 /new 复位、n/m/t 调度、模型/effort 热切
│   ├── limits.js           # 并发限流（FIFO 队列）
│   ├── cli.js              # 一次性 -p - 模式：参数组装、stream-json 解析、进程树终止
│   ├── prompt.js           # OpenAI messages → 纯文本对话（不注入任何提示词）
│   ├── toolcalls.js        # <tool_call> 解析、流式过滤状态机
│   ├── usage.js            # token 用量粗估
│   ├── metrics.js          # 内存态汇总指标（计数、耗时百分位、最近请求环形缓冲）
│   └── dashboard.html      # 两层视角控制台（深浅主题、单文件零外部资源）
├── tests/
│   ├── fake-doubao.js      # 测试用 doubao CLI 替身
│   ├── unit.test.js        # 单元测试
│   ├── http.test.js        # HTTP 接口测试（fetch + 真实子进程）
│   └── dom.test.js         # 控制台前端交互测试（内置最小 DOM 树 + vm）
├── deploy/
│   ├── doubao-api.service  # systemd 单元示例
│   ├── doubao-api.env.example
│   ├── nginx.conf.example  # Nginx HTTPS 反代示例（SSE 友好 + 看板 IP 白名单）
│   └── dsh-patch.example.yml
├── config.example.json
├── package.json
├── LICENSE
└── README.md
```

## 许可

MIT