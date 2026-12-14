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
