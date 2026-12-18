# XME Agent

面向 CRM 客户的只读对话助手服务，基于 Node.js 与 MySQL 构建。客户可通过自然语言查询个人钱包余额、交易账户、资金流水及帮助知识。

> “我的美元钱包还有多少钱？” → “最近一笔入金是什么时候？”

- **流式对话**：通过 SSE 逐段返回回答，支持多轮追问与历史消息游标分页。
- **只读查询**：对接 CRM Client 提供的 [8 项只读工具](src/mcp-tools.js) 与租户知识库，不执行交易或资金操作。
- **限流与计费**：按租户加载 SaaS 模型策略与 Credit 额度，记录模型用量并支持离线补账。

## 快速开始

### 环境要求

- **Node.js 22.19+**、**MySQL 8**（已初始化的 CRM 租户库）
- 可访问的 **CRM Client**、**SaaS 服务** 与 **OpenRouter API**

### 1. 安装依赖

```sh
git clone https://github.com/HaameTechLimited/xme-agent.git
cd xme-agent
npm ci --ignore-scripts
```

### 2. 初始化租户库

首次接入时，在 CRM 租户库执行 [sql/xme-agent.sql](sql/xme-agent.sql)，并确认 `sys_config` 中已配置以下两项：

| 配置项 | 要求 |
| --- | --- |
| `pay.gateway.app.id` | SaaS 租户编码（保留前导零，如 `0018`） |
| `sys.internal.xme.client.service-token` | 与 CRM Client 共用的随机密钥（至少 32 个可见 ASCII 字符，不含空格） |

### 3. 配置并启动

在项目根目录创建 `.env`（已被 Git 与 Docker 忽略）：

```dotenv
DATABASE_URL=mysql://127.0.0.1:3306/crm_tenant
DATABASE_USERNAME=user
DATABASE_PASSWORD=password
CRM_CLIENT_URL=http://127.0.0.1:8089
HCS_SAAS_URL=http://127.0.0.1:8087
HCS_SAAS_XME_AGENT_SERVICE_TOKEN=<与同环境 SaaS 服务保持一致>
OPENROUTER_API_KEY=<OpenRouter API Key>
```

```sh
npm start
```

启动后验证就绪状态（预期返回 `{"status":"ready"}`）：

```sh
curl -fsS http://127.0.0.1:8092/readyz
```

## 环境与部署

服务按租户独立部署于内网，由 CRM 网关校验客户身份后转发请求。网关需关闭 SSE 缓冲，并将超时时间设置为大于 85 秒。

`npm start` 和 `npm run reconcile` 共用[配置入口](src/config/index.js)。[公共默认值](src/config/defaults.js)统一维护监听地址、端口、日志级别、OpenRouter 地址和连接池参数。

- 本地开发默认读取 `.env`，进程环境变量优先。
- 部署时使用同一镜像，由 Helm 注入环境差异配置。设置 `APP_ENV` 标识日志环境，`CRM_CLIENT_URL` 和 `HCS_SAAS_URL` 必填，`HCS_LOGSTASH_DESTINATION` 可选。
- 镜像设置 `NODE_ENV=production`，不会读取本地文件。数据库配置、服务 Token、API Key 和解密口令通过 Secret 注入。

```sh
docker build -t xme-agent .
docker run --rm -p 127.0.0.1:8092:8092 --env-file /path/to/tenant.env -e APP_ENV=test xme-agent
```

示例中的 `/path/to/tenant.env` 由部署环境提供，包含 `CRM_CLIENT_URL`、`HCS_SAAS_URL`、`DATABASE_URL`、`DATABASE_USERNAME`、`DATABASE_PASSWORD`、`HCS_SAAS_XME_AGENT_SERVICE_TOKEN` 和 `OPENROUTER_API_KEY`。

数据库地址不含账号和密码。数据库三项、SaaS Token 和 OpenRouter Key 均支持明文或 `HCSENC@[...]` 密文。使用密文时需提供 `JASYPT_ENCRYPTOR_PASSWORD`。

## 测试

无需数据库即可验证环境配置与账户访问范围：

```sh
node --test test/environment.test.js test/decrypt.test.js test/account-scope.test.js
```

> [!WARNING]
> `npm test` 会清空测试库中的 XME 业务表，请仅使用独立的 `xme_agent_test` 数据库。

完整集成测试需先导入 CRM 仓库 `crm-client/client-api/src/test/resources/mcp/config-fixture.sql` 初始化 `sys_config`，再执行 [sql/xme-agent.sql](sql/xme-agent.sql)，然后运行：

```sh
XME_TEST_DATABASE_URL='mysql://user:password@127.0.0.1:3306/xme_agent_test' npm test
```

## 常用运维

| 任务 | 方式 |
| --- | --- |
| 存活 / 就绪探针 | `GET /healthz`、`GET /readyz` |
| 补记未结算模型费用 | 使用同租户环境变量执行 `npm run reconcile` |
| 排查单次对话 | 从响应头复制 `X-Trace-Id`，在日志 / Kibana 按 `service: "xme-agent" and trace_id: "<id>"` 检索（可临时设 `LOG_LEVEL=debug`） |
