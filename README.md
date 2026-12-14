# XME Agent

XME Agent 是面向 CRM 客户的对话助手。客户可以用自然语言查询自己的钱包余额、交易账户和资金流水。

> “我的美元钱包还有多少钱？” → “最近一笔入金是什么时候？”

- **流式对话**　通过 SSE 逐段返回回答，支持多轮追问与历史消息分页。
- **只读查询**　通过 CRM Client 提供的 [8 项工具](src/mcp-tools.js) 查询当前客户的数据，不执行交易或资金操作。
- **用量计费**　按租户读取 SaaS 模型策略与 Credit 额度，记录模型用量并支持补账。

## 快速开始

需要 **Node.js 22.19+**、**MySQL 8**、已初始化的 CRM 租户库，以及可访问的 CRM Client、SaaS 和 OpenRouter 服务。

### 1. 安装依赖

```sh
git clone https://github.com/HaameTechLimited/xme-agent.git
cd xme-agent
npm ci --ignore-scripts
```

### 2. 初始化租户

首次接入时，在 CRM 租户库执行 [sql/xme-agent.sql](sql/xme-agent.sql)，然后核对 `sys_config` 中的两项配置。

| 配置项 | 要求 |
| --- | --- |
| `pay.gateway.app.id` | SaaS 租户编码，保留前导零 |
| `sys.internal.xme.client.service-token` | 与 CRM Client 共用的随机密钥，至少 32 个可见 ASCII 字符，不含空格 |

### 3. 配置并启动

在项目根目录创建 `.env`，将示例值替换为本地配置。该文件已被 Git 和 Docker 忽略。

```dotenv
DATABASE_URL=mysql://user:password@127.0.0.1:3306/crm_tenant
CRM_ADAPTER_URL=http://127.0.0.1:8089
HCS_SAAS_URL=http://127.0.0.1:8087
HCS_SAAS_XME_AGENT_SERVICE_TOKEN=<与同一环境的 SaaS 服务保持一致>
OPENROUTER_API_KEY=<OpenRouter API Key>
```

```sh
npm start
```

在另一个终端检查服务。就绪后应返回 `{"status":"ready"}`。

```sh
curl -fsS http://127.0.0.1:8092/readyz
```

## 部署

每个租户独立部署。请将 Agent 部署在内网，由 CRM 网关验证客户身份并转发对话请求。网关需关闭 SSE 缓冲，请求超时应长于 85 秒。

| 环境 | 构建分支 `GIT_BRANCH` | 运行环境 `APP_ENV` | 配置文件 |
| --- | --- | --- | --- |
| 本地 | — | `dev` | `.env` |
| 测试 | `develop` | `test` | [`.env.test`](.env.test) |
| 预发 | `release` | `staging` | [`.env.staging`](.env.staging) |
| 生产 | `master` | `production` 或 `prod` | [`.env.production`](.env.production) |

`APP_ENV` 优先于显式传入的 `GIT_BRANCH`，两者均未设置时默认使用 `dev`。进程环境变量覆盖文件中的同名配置。测试、预发和生产环境不会读取本地 `.env`。

```sh
docker build -t xme-agent .
docker run --rm -p 127.0.0.1:8092:8092 --env-file /path/to/tenant.env -e APP_ENV=test xme-agent
```

示例中的 `/path/to/tenant.env` 由部署环境提供，包含 `CRM_ADAPTER_URL`、`DATABASE_URL`、`HCS_SAAS_XME_AGENT_SERVICE_TOKEN` 和 `OPENROUTER_API_KEY`。各环境已配置默认 SaaS 地址。

## 测试

无需连接数据库即可验证环境配置和账户访问范围。

```sh
node --test test/environment.test.js test/account-scope.test.js
```

> [!WARNING]
> `npm test` 会清空测试库中的 XME 表。仅使用独立的 `xme_agent_test` 数据库。

完整集成测试依赖 CRM 仓库的 `crm-client/client-api/src/test/resources/mcp/config-fixture.sql`。先用它初始化测试库的 `sys_config`，再执行 [sql/xme-agent.sql](sql/xme-agent.sql)。将 `XME_TEST_DATABASE_URL` 指向该库后运行 `npm test`。

## 运维

| 任务 | 入口 |
| --- | --- |
| 检查进程存活和数据库就绪状态 | `GET /healthz`、`GET /readyz` |
| 排查单次对话 | 用响应头 `X-Trace-Id` 检索 JSON 日志中的 `trace_id` |
| 补记未结算的模型费用 | 使用与服务相同的租户配置运行 `npm run reconcile` |

### 追踪一次对话

控制台默认输出 INFO 单行 JSON。设置 `HCS_LOGSTASH_DESTINATION=host:port` 后，同一行日志同时发送到 Logstash TCP JSON Lines 入口。复制 CRM Client 响应头中的 `X-Trace-Id` 替换下面的示例值，在 Kibana 按 `event_seq` 升序查看本次 Agent 请求。

```kql
service: "xme-agent" and trace_id: "0123456789abcdef0123456789abcdef"
```

| 排查问题 | 重点字段 |
| --- | --- |
| 守卫拒绝还是调用失败 | `guard.completed` 的 `verdict=BLOCK` 表示正常拒绝。`guard.failed` 查看 `failure_reason`、`http_status` 和 `finish_reason`。例如 `output_truncated` 加 `length` 表示输出截断，比较 `output_tokens` 和 `max_output_tokens`。单凭 Token 数相等无法判定截断。 |
| 是否带了上下文 | `context_messages` 排除系统消息。守卫的 `history_messages` 排除当前问题。知识检索看 `knowledge.searched` 的 `hits`，命中不代表模型实际引用。 |
| 模型做了哪些操作 | 每个 `stage` 的 `round` 从 1 开始。`model.completed` 记录 `decision` 和 `selected_tools`。用 `attempt_id` 对应单次模型调用和扣费。`model.rejected` 表示未发出模型请求。 |
| 工具是否重复执行 | 用 `verification` 和 `tool_seq` 对应同一次工具请求的开始、结束或失败。权限复核单独统计，`delivery.failed` 表示交付前复核失败。 |
| 总耗时与用量 | `chat.completed`、`chat.failed`、`chat.interrupted` 汇总此次 HTTP 请求各阶段调用次数、耗时和已知 Token 数。`missing_usage_calls` 大于 0 时用量不完整。`charged_credits` 仅估算同步确认的扣费，按 1 USD 对应 100 Credit 计算。实际扣费以 SaaS 账本为准。 |

同一消息重放会产生独立请求，`replay=true` 时不重复计算原调用。补账和异步用量上报使用独立的 `trace_id`，通过 `request_id` 或 `attempt_id` 关联。

需要排查版本、工具筛选条件或知识匹配时，设置 `LOG_LEVEL=debug` 后重启。调试日志只记录版本、预定义查询类型、筛选条件是否存在以及知识引用的哈希摘要。不要将对话正文、模型内部思维链、工具参数原值、客户数据或上游错误正文写入应用日志。
