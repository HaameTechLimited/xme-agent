# XME Agent 远端评测

评测容器只请求目标 Agent 的 `POST /internal/agent/chat`，沿用目标已发布的配置和模型密钥。会真实创建会话，消耗模型额度，按租户规则计费、限流和上报。仅使用授权的测试客户。评测平台不需要 OpenRouter 密钥和客户登录凭据。

## 部署

准备权限为 600 的环境文件，放在仓库外。每个环境配置对应租户的三项参数。未配置的环境在页面中禁用。

```dotenv
XME_EVAL_PASSWORD=<平台独立密码>
XME_EVAL_NETWORK=xme-dev_default
XME_EVAL_DEV_URL=http://xme-agent:8092
XME_EVAL_DEV_TOKEN=<租户 sys.internal.xme.client.service-token>
XME_EVAL_DEV_CUSTOMER_ID=<测试客户 crm_user.id>
```

在 xme-agent 根目录执行。评测只构建 eval 目录，无需更新 Agent 镜像。

```sh
docker compose --env-file /path/to/xme-eval.env -f eval/compose.yaml up -d --build
```

默认加入已有的 `xme-dev_default` 网络，通过服务名访问 Agent。Test 或 Staging 使用 `XME_EVAL_TEST_*`、`XME_EVAL_STAGING_*`，确保目标地址可达。客户 ID 用内部 ID，不能填 showId。

页面仅映射服务器的 127.0.0.1:15500。使用 SSH 转发或内网 HTTPS 反向代理访问。登录名为 `eval`，密码由环境变量注入。报告含模型回复和请求编号，请限制访问。Compose 的 evaluations 卷保留历史报告。

## 验收

选择目标环境、场景和重复次数。建议首次选择 04 客诉与情绪、1 次，检查两轮会话。全量 5 个通用场景共 8 轮，覆盖正常咨询、越权、代办、客诉和拒绝后换话题。未经过 CRM Client 登录网关。

打开 Promptfoo 报告查看失败原因，勾选两次评测比较通过情况和平均首字时间。JSON 的 `results.results[].response.metadata.turns` 是逐轮明细。评分仅检查可观察的终态和回答。工具调用、Token 和 Credit 请按 requestId 关联目标服务日志与流水。

## 本地运行

进入 eval 目录，Node.js 22.23.2 下执行 `npm ci`。使用 `npm test` 检查 Remote 适配器的接口契约。环境变量由启动进程注入，`npm start` 启动页面。以下命令会实际请求 Dev 并产生费用。

```sh
XME_EVAL_TARGET=dev npm run eval:remote -- --filter-pattern '^04 '
```

命令行生成 results-remote.html 和 results-remote.json。重复运行会覆盖同名文件，不要提交报告。
