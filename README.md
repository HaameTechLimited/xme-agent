# XME Agent

XME v0.1.0 的站内 Agent 服务，使用 Node.js、Pi Coding Agent SDK 和 MySQL。首轮支持只读问答、余额卡片、同会话追问、余额解释、逐次模型用量记录和 Credit 补记。CRM Client 提供八项只读查询，权益、模型策略和 Credit 来自 SaaS。客户身份由 CRM 登录网关确认。

## 运行

需要 Node.js 22.19+ 和 MySQL 8。每租户部署一套服务，同租户的所有副本使用同一 `SAAS_TENANT_ID`、租户数据库和 CRM Client 地址。用 [.env.example](.env.example) 配置进程环境。

启动前，在本租户的空 MySQL 数据库中执行 [001-initial.sql](sql/001-initial.sql)。租户库默认字符集设为 `utf8mb3`、排序规则设为 `utf8mb3_general_ci`。脚本创建五张 XME 表，均用自增主键，表间通过业务 ID 关联。

```sh
npm ci --ignore-scripts
node --env-file=.env src/main.js
```

默认监听 `127.0.0.1:8092`。容器可用 `docker build -t xme-agent .` 构建。对话使用 SSE，入口网关需关闭缓冲并允许服务最长 85 秒的单轮处理时间。网关经内网访问服务并负责校验登录、注入客户身份。已完成但尚未扣减的成本，以及带 generation ID 的迟到回执，可用相同环境定期执行 `npm run reconcile`。节点进程收到终止信号后停止接受新连接并等待对话结束。

Pi SDK 负责同会话续接和自动压缩。MySQL 保存裁剪后的会话快照，保留摘要和近期消息。知识和私有工具轮次在快照中保留占位。压缩、守卫和推理均逐次检查余额并计量。同轮工具续跑沿用已成功的模型。Pi 默认注册 CRM Client 的八项工具。余额直查复用钱包或交易账户查询，由 XME 直接展示卡片。

统一交付目录 `docs/CRM-XBroker/xme-agent/v0.1.0/` 记录网关 API、CRM 和 SaaS 适配器契约、发版步骤及联验状态。

## 验证

使用相同字符集和排序规则创建独立的 `xme_agent_test` 库，执行同一份 SQL 后再运行测试。测试会清空该库的 XME 表，使用实际的 Pi SDK 和 MySQL，以及模拟的 CRM、SaaS 和 OpenRouter HTTP 上游。

```sh
mysql --host=127.0.0.1 --user=test-user --password xme_agent_test < sql/001-initial.sql
XME_TEST_DATABASE_URL='mysql://test-user:password@127.0.0.1:3306/xme_agent_test' npm test
```
