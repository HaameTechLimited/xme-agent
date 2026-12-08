# XME Agent

XME v0.1.0 的站内 Agent 服务，使用 Node.js、Pi Coding Agent SDK 和 MySQL。首轮支持只读问答、余额卡片、同会话追问、余额解释、逐次模型用量记录和 Credit 补记。业务数据来自 CRM 内网适配器，权益、模型策略和 Credit 来自 SaaS。客户身份由 CRM 登录网关确认。

## 运行

需要 Node.js 22.19+ 和 MySQL 8。每租户部署一套服务，同租户的所有副本使用同一 `SAAS_TENANT_ID`、租户数据库和 CRM Client 地址。用 [.env.example](.env.example) 配置进程环境。

```sh
npm ci --ignore-scripts
node --env-file=.env src/migrate.js
node --env-file=.env src/main.js
```

迁移命令使用唯一的 [001-initial.sql](sql/001-initial.sql)，以 `utf8mb3` 和 `utf8mb3_general_ci` 作为数据库及 XME 表的默认设置。空库可直接初始化，已有旧库应先备份并停止旧版本服务和补账任务，迁移会先核验已有记录的租户归属。部署中可用同一镜像执行 `npm run migrate`，迁移只需 `DATABASE_URL` 与 `SAAS_TENANT_ID`。

默认监听 `127.0.0.1:8092`。容器可用 `docker build -t xme-agent .` 构建。对话使用 SSE，入口网关需关闭缓冲并允许服务最长 85 秒的单轮处理时间。网关经内网访问服务并负责校验登录、注入客户身份。已完成但尚未扣减的成本，以及带 generation ID 的迟到回执，可用相同环境定期执行 `npm run reconcile`。节点进程收到终止信号后停止接受新连接并等待对话结束。

Pi SDK 负责同会话续接和自动压缩。MySQL 保存 Pi 会话条目，升级前的会话在首次生成回复时导入合规文本历史。压缩、守卫和推理均逐次检查余额并计量。余额解释的私有工具结果仅用于当轮。简单余额仍直接返回 CRM 卡片。

统一交付目录 `docs/CRM-XBroker/xme-agent/v0.1.0/` 记录网关 API、CRM 和 SaaS 适配器契约、发版步骤及联验状态。

## 验证

使用独立的 `xme_agent_test` 数据库运行测试。测试对该库的 XME 表应用 DDL 并清空测试数据，模拟 CRM、SaaS 和 OpenRouter HTTP 上游，实际运行 Pi SDK 和 MySQL。

```sh
XME_TEST_DATABASE_URL='mysql://test-user:password@127.0.0.1:3306/xme_agent_test' npm test
```
