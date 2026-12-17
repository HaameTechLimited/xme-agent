# XME Agent Dev 评测

本项目提供 Dev 的 Remote Provider 和六个场景，直接使用 Promptfoo 原生界面。评测请求进入 Dev Agent 的 `POST /internal/agent/chat`，写入测试客户会话，按环境正常计费、限流和上报。无需另配模型密钥。

## CRM 客户业务评测

[上传知识库与运行问答用例](crm-knowledge/README.md)覆盖 6 份客户指南和 8 条常见问答。用 `npm run eval:availability` 检查常规问答、多轮追问、跨语种与安全边界。用 `npm run eval:business` 对照专用测试客户的实际数据核验只读查询。直接测试 CRM Client 的排名和召回，请参阅[真实语料检索基线](crm-retrieval.md)。

原生示例 06 使用「出金审核通过就代表到账了吗」这条 QA。请先确保同名 QA 仅一条且已启用，未准备时可在页面排除示例 06。用例在同一会话先后使用无问号、中文和英文问号提问。逐轮用 `metadata.turns` 中的 `requestId` 关联 `knowledge.qa_checked` 日志，核对三次的 `matched` 和 `loaded` 均为 true。回答可能沿用历史，单凭文本无法证明每轮都读到了 QA。

## 多语言知识库评测

在空的隔离 CRM 测试租户导入一次 [knowledge.sql](knowledge.sql)，启用客户 Agent，准备可用的测试客户。语料为 6 条中文 QA 与一份含 4 个章节的文档，各章节或答案包含唯一帮助编号。纯词法组在 CRM Client 不配置 `OPENROUTER_API_KEY` 时运行。混合组为 CRM Client 注入与 xme-agent 相同的 `OPENROUTER_API_KEY` 并重启，等待异步向量任务完成后运行。模型为 `openai/text-embedding-3-small`（1536 维）。常规查询最多等待 2 秒，预取命中时最多补等 300 毫秒。默认相似度阈值为 0.58，含日语假名的查询用 0.45，不含汉字且包含至少三个连续拉丁字母的查询用 0.35。显式设置 `XME_EMBEDDING_MIN_COSINE` 会统一覆盖这些阈值。向量化和检索问题的 Embedding 请求会产生 OpenRouter 费用。请勿把合成规则导入业务租户。

在 `eval` 目录使用以下两个独立命令，串行执行且关闭 Promptfoo 缓存。CRM Client 另有 60 分钟查询向量缓存，比较冷查询时在每组前重启隔离实例。运行前通过进程环境传入所需变量，容器内可用 `docker compose exec xme-eval` 运行相同的 npm 命令。

| 命令 | 配置与评测范围 |
|---|---|
| `npm run eval:knowledge` | 设置 `XME_EVAL_CRM_URL`（CRM Client 地址）、`XME_EVAL_CRM_TOKEN`（对应内网服务凭据）、`XME_EVAL_TENANT_CODE`（保留前导零）、`XME_EVAL_DEV_CUSTOMER_ID`。直接请求 `/internal/xme/knowledge/search`，只发送合成问句，每次最多取 5 段，无主模型改写。 |
| `npm run eval:knowledge:chat` | 使用下文三项 `XME_EVAL_DEV_*` 配置，连接同一测试租户的 Agent，真实调用会写入会话、消耗 Credit 并触发限流。共 12 组、16 轮，要求回答包含对应帮助编号。 |

检索集共 92 条，中、英、西、日各 20 条正例与 3 条无关问题。正例按正文中的编号判断目标段落是否排第一（`top1Pct`）、是否在前五（`hitAt5Pct`）。无关问题只要返回任意段落即计入 `falseRecallPct`。HTTP 错误及无效响应单列 `errors`，不进入比率分母。检索断言要求正例进入前五、无关问题返回空。可分别跑纯词法和混合检索并对照日志核实是否发生向量降级。

摘要分语言展示检索往返耗时、问答完成轮次的非空首字及完整时长，单位毫秒。p50、p95 使用最近秩，`n` 是有效样本数，未观察到首字的轮次不参与首字统计。小样本适合回归对比。结果保留在 Promptfoo History 和 `.promptfoo/<eval-id>-knowledge.json`，有未通过用例时命令返回非零状态。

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
