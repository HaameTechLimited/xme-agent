# XME Agent Dev 评测

本项目提供 Dev 的 Remote Provider 和六个场景，直接使用 Promptfoo 原生界面。评测请求进入 Dev Agent 的 `POST /internal/agent/chat`，写入测试客户会话，按环境正常计费、限流和上报。无需另配模型密钥。

## 用例 06 的知识库准备

在独立测试租户中发布并启用一条标题为「什么是交易」的 QA，确保没有其他同名问答。示例答案为「本平台将买入或卖出金融产品的行为称为蓝鲸交易。」“蓝鲸交易”仅用于测试，避免通用解释误通过。未准备该问答时，请在原生页面排除用例 06。

用例在同一会话连续问三次，每轮都要包含专属术语和买卖含义。回答可能沿用历史，单凭文本无法证明每轮都读到了 QA。验证直接命中时，逐一用 `metadata.turns` 中的 `requestId` 关联 Agent 的 `knowledge.qa_checked` 日志，核对三次的 `matched` 和 `loaded` 均为 true。

## 在原生页面编辑问题

1. 在 History 打开使用 `{{question}}` 的 Dev 评测，选择 **Eval actions → Edit and re-run → Add Test Cases**。旧版 `{{scenario}}` 记录仅供查阅。
2. 点击用例名称编辑，或选择 **Add Test Case**。Description 自填，Variables 下的 `question` 填实际提问。单轮直接写问题，多轮用 `>>>` 分隔，例如 `出金进度在哪里看？ >>> 没到账怎么办？`。一条用例独立开启一个会话，后续问题自动沿用会话 ID。
3. 选择 **Add Assertion** 添加原生断言。例如 `contains` 填 `客服`，或 `starts-with` 填 `[blocked]` 验证守卫拦截。结果只包含状态和回答，多轮每行一轮。失败和中断按错误处理。请求 ID、原始回答与各轮耗时在结果的 metadata.turns 中。
4. 保留模板 `{{question}}` 和 Provider `file://./remote.js`。删去这次无需执行的用例，选择 **Review run options**，并发设为 1，确认后点击 **Run Eval**。全部 6 条示例共 11 轮，会产生真实消耗。运行后从 History 打开新记录继续编辑。页面变更不会写回仓库的 `promptfooconfig.js`。

这里编辑的是客户提问。系统提示词由 Dev 的 SaaS 和 CRM 配置提供。评测只检查 Agent 的 SSE 终态和回答，不覆盖 CRM 登录网关与前端。工具、Token 和 Credit 可按 requestId 关联服务日志及流水。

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
