# XME Agent

XME v0.1.0 的站内 Agent 服务，使用 Node.js、Pi Coding Agent SDK 和 MySQL。首轮支持流式文本问答、余额查询和解释、同会话追问、逐次模型用量记录和 Credit 补记。CRM Client 提供八项只读查询，权益、固定模型和 Credit 来自 SaaS。客户身份由 CRM 登录网关确认。

## 运行

需要 Node.js 22.19+ 和 MySQL 8。每租户部署一套服务，同租户的所有副本使用同一租户数据库和 CRM Client 地址。

| 分支 | APP_ENV | 默认配置 |
| --- | --- | --- |
| 本地默认 | `dev` | `.env`（本地创建） |
| `develop` | `test` | [`.env.test`](.env.test) |
| `release` | `staging` | [`.env.staging`](.env.staging) |
| `master` | `prod` 或 `production` | [`.env.production`](.env.production) |

服务和补账任务优先使用 `APP_ENV`，其次按部署传入的 `GIT_BRANCH` 匹配，默认读取 `.env`。本地切换 Git 分支不会切换环境。

仅开发环境会加载项目根目录的私有 `.env`。在其中填写 `DATABASE_URL`、`CRM_ADAPTER_URL`、`HCS_SAAS_URL`、`HCS_SAAS_XME_AGENT_SERVICE_TOKEN` 和 `OPENROUTER_API_KEY`。进程环境变量优先级最高。

部署时按租户注入 `DATABASE_URL` 和 `CRM_ADAPTER_URL`，通过 Secret 注入 `OPENROUTER_API_KEY` 和 `HCS_SAAS_XME_AGENT_SERVICE_TOKEN`。同一环境的 SaaS 和各租户 Agent 共用同一枚服务凭据。

首次部署 XME 时，在已初始化的 CRM 租户库执行 [xme-agent.sql](sql/xme-agent.sql)。脚本创建五张 XME 表，并在 `sys_config` 预留 `sys.internal.xme.client.service-token`。填写至少 32 位可见 ASCII 的随机密钥，供 XME 调用 CRM Client 和 CRM 登录网关转发到 XME 共用。

两端在启动时读取对应密钥和 `sys_config` 中 `pay.gateway.app.id` 的租户编码，轮换凭据后重启调用双方。租户库默认字符集为 `utf8mb3`，排序规则为 `utf8mb3_general_ci`。

```sh
npm ci --ignore-scripts
npm start
```

容器运行时设置 `APP_ENV`，也可构建时传入分支短名，例如 `docker build --build-arg GIT_BRANCH=develop -t xme-agent .`。跨环境复用镜像时显式指定目标环境。

默认监听 `127.0.0.1:8092`。对话使用 SSE，入口网关需关闭缓冲并允许服务最长 85 秒的单轮处理时间。网关经内网访问服务并负责校验登录、注入客户身份。已完成但尚未扣减的成本，以及带 generation ID 的迟到回执，可用相同环境定期执行 `npm run reconcile`。节点进程收到终止信号后停止接受新连接并等待对话结束。

Pi SDK 负责同会话续接和自动压缩。MySQL 保存裁剪后的会话快照，保留摘要和近期消息。知识和私有工具轮次在快照中保留占位。每轮受理时校验 Credit 并绑定配额期，已受理的一轮可以结算为负余额，下一条新提问要求余额为正。守卫、推理和压缩按实际模型费用逐次结算。SaaS 运行接口返回固定的守卫和 Agent 模型。推理、工具续跑和压缩使用同一个 Agent 模型，并按每次调用执行客户限流。Pi 默认注册 CRM Client 的八项工具。余额直查复用钱包或交易账户查询，结果通过 SSE `delta.text` 返回。

`pay.gateway.app.id` 中的 SaaS 租户编码按字符串读取，保留前导零。该值用于查询运行配置、查询 Credit 和扣账，并作为 CRM 请求的租户头。`DATABASE_URL` 按 `mysql://用户名:密码@主机:端口/CRM租户库名` 填写。账号或密码中的 URL 保留字符需要编码。XME 自身使用 MySQL 保存会话、限频和用量记录。

统一交付目录 `docs/CRM-XBroker/xme-agent/v0.1.0/` 记录网关 API、CRM 和 SaaS 适配器契约、发版步骤及联验状态。

## 日志

服务及补账进程用 Pino 输出单行 JSON。设置 `APP_ENV` 标记环境，`LOG_LEVEL` 默认 `info`。配置 `HCS_LOGSTASH_DESTINATION=host:port` 后同时向 Logstash TCP 的 `json_lines` 入口发送日志。连接中断每 5 秒重连，内存队列最多保存 1024 条，队满丢弃新日志并在控制台告警。

取 `/agent/chat` 响应头中的 `X-Trace-Id`，用 `trace_id` 检索本次调用。用 SSE 终态的 `requestId` 检索 `request_id` 可关联重放和异步账务。守卫拦截记录 `guard.completed` 和 `verdict=BLOCK`，模型故障记录 `guard.failed`。日志仅记录调用元数据，问题、模型原文、工具参数和返回值均留在业务处理流程内。

## 验证

使用相同字符集和排序规则创建独立的 `xme_agent_test` 库。先用 CRM 仓库的 `crm-client/client-api/src/test/resources/mcp/config-fixture.sql` 初始化测试用的 `sys_config`，再执行同一份 XME SQL。测试会清空该库的 XME 表，使用实际的 Pi SDK 和 MySQL，以及模拟的 CRM、SaaS 和 OpenRouter HTTP 上游。

```sh
mysql --host=127.0.0.1 --user=test-user --password xme_agent_test < sql/xme-agent.sql
XME_TEST_DATABASE_URL='mysql://test-user:password@127.0.0.1:3306/xme_agent_test' npm test
```
