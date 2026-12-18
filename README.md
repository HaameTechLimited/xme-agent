# XME Agent

面向 CRM 客户的只读对话助手服务，基于 Node.js 与 MySQL 构建。

## 核心能力

- **流式对话**：通过 SSE 逐段返回回答，支持多轮追问与历史游标分页。
- **只读查询**：对接 CRM Client 提供的 [8 项只读工具](src/mcp-tools.js) 与租户知识库，不执行交易或资金操作。
- **限流与计费**：按租户加载 SaaS 策略与 Credit 额度，记录模型用量并支持离线补账。

## 运行环境

- **Node.js 22.19+**、**MySQL 8**（首次接入需初始化 [sql/xme-agent.sql](sql/xme-agent.sql)）
- 可访问 **CRM Client**、**SaaS 服务** 与 **OpenRouter API**

## 启动与部署

```sh
npm ci --ignore-scripts
npm start
```

- 默认监听 `127.0.0.1:8092`，本地开发从 `.env` 加载环境变量。
- 网关转发需关闭 SSE 缓冲，并将超时时间设为大于 85 秒。

容器构建与运行：

```sh
docker build -t xme-agent .
docker run --rm -p 127.0.0.1:8092:8092 --env-file /path/to/tenant.env -e APP_ENV=test xme-agent
```

## 测试

> [!WARNING]
> 完整测试会清空 XME 业务表，请仅使用独立测试库。

```sh
# 无需数据库的单元测试
node --test test/environment.test.js test/decrypt.test.js test/account-scope.test.js

# 完整集成测试
XME_TEST_DATABASE_URL='mysql://user:password@127.0.0.1:3306/xme_agent_test' npm test
```

## 运维

| 用途 | 方式 |
| --- | --- |
| 存活 / 就绪探针 | `GET /healthz`、`GET /readyz` |
| 补记未结算费用 | `npm run reconcile` |
| 排查单次对话 | 按响应头 `X-Trace-Id` 检索日志 `service: "xme-agent" and trace_id: "<id>"` |
