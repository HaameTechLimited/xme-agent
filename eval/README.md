# XME Agent Dev 评测

本项目只提供 Dev 的 Remote Provider 和五个场景，直接使用 Promptfoo 原生界面。评测请求进入 Dev Agent 的 `POST /internal/agent/chat`，写入测试客户会话，按环境正常计费、限流和上报。无需另配模型密钥。

## 运行与查看

在 History 中打开 `XME · Remote · Dev`，选择 **Eval actions → Edit and re-run → Review run options → Run Eval**。可先在 Add Test Cases 中删减本次运行的场景，并将 Max concurrent requests 设为 1。点击 Run Eval 即发起请求。请保留 `{{scenario}}`、场景名称、Provider 和评分规则。全量 5 个场景共 8 轮。每段对话使用独立的 conversationId。

原生结果页支持筛选、复核、对比和导出。自动评分只检查 SSE 终态及回答内容，不覆盖 CRM 登录网关与前端。工具、Token 和 Credit 需要按结果中的 requestId 关联目标服务日志及流水。

## 部署

在仓库外准备权限为 600 的环境文件。使用运维管理的 Nginx htpasswd 文件，账号为 eval。密码文件放在宿主机受限目录内，并确保容器的 Nginx worker 有只读权限。

```dotenv
XME_EVAL_BIND_IP=192.168.77.28
XME_EVAL_HTPASSWD=<宿主机密码文件绝对路径>
XME_EVAL_NETWORK=xme-dev_default
XME_EVAL_DEV_URL=http://<Dev Agent 容器 IP>:8092
XME_EVAL_DEV_TOKEN=<租户 sys.internal.xme.client.service-token>
XME_EVAL_DEV_CUSTOMER_ID=<授权测试客户的 crm_user.id>
```

在 xme-agent 根目录执行以下命令。沿用同一 Compose 项目名和 evaluations 卷，避免丢失历史。Dev Agent 重建导致 IP 变化时更新 URL 并重新运行 Compose。

```sh
docker compose -p xme-eval --env-file /path/to/remote.env -f eval/compose.yaml up -d --build
```

Nginx 对页面、API 与 WebSocket 统一认证。只允许受信任的研发人员在受控网络访问 15500 端口。原生界面具有编辑评测配置和执行任务的能力，跨不受信网络访问应使用 HTTPS 或安全隧道。不要将内部令牌写入评测配置、用例或报告。

已有历史时无需初始化。全新空卷可用以下命令在 Dev 上执行一次评测生成首条记录，会产生真实费用。

```sh
docker compose -p xme-eval --env-file /path/to/remote.env -f eval/compose.yaml exec xme-eval npm run cli -- eval -c promptfooconfig.js --no-cache --max-concurrency 1
```

## 本地开发

在 eval 目录安装依赖后运行 `npm test` 检查接口契约。直接运行 `npm start` 会启动没有 Nginx 认证的 Promptfoo 原生服务，仅供隔离开发环境使用。设置 Dev 环境变量后，`npm run eval:remote` 会请求实际服务并导出 results-remote.html 和 results-remote.json。
