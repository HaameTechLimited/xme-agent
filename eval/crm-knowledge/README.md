# CRM 客户知识库与 Promptfoo 回归

## 把资料添加到租户

在 CRM 后台「客户 Agent 配置」的知识库上传 [documents](documents) 目录里的 6 个 UTF-8 Markdown 文件，保留文件名作为标题。按 [qa.json](qa.json) 里的 title 和 answer 各添加一条问答，共 8 条。JSON 用于维护问答，不能作为一份文档上传。请确认条目已启用、客户 Agent 已开通且有可用 Credit。

这些文案按 CRM 前台的资金审核、国际电汇、第三方支付订单、交易记录和消息通知页面编写。查询范围按 CRM Client 提供的本人只读工具及 Agent 实际展示字段编写。请先核对目标租户开放的菜单、渠道和交易平台，再发布适用的内容。若已有同名资料，请先比对差异，避免重复条目影响命中。只有 documents 中的正文和 QA 需要发布。

在独立测试租户也可以选择 SQL 导入。在仓库 `eval` 目录运行以下命令生成文件，核对后在对应 CRM 测试库执行一次。与后台上传二选一。

```sh
node crm-knowledge/seed.js > /tmp/crm-knowledge.sql
```

脚本只向 `xme_knowledge` 插入缺失的同类型同名条目，不更新已有内容、版本或启停状态，也不创建交易或客户。验证混合召回前，等待 CRM Client 完成异步向量生成。与原有含帮助编号的 `knowledge.sql` 使用不同的测试租户，避免混合语料影响结果。

## 运行与对比

在 `eval` 目录按 [Dev 评测说明](../README.md) 配置 `XME_EVAL_DEV_URL`、`XME_EVAL_DEV_TOKEN`、`XME_EVAL_DEV_CUSTOMER_ID`。使用授权测试客户，Promptfoo History 会保留回答和请求标识。通过 Docker 运行时先更新评测镜像，容器内的命令可用 `docker compose exec xme-eval` 执行。

| 命令 | 目的 |
|---|---|
| `npm run eval:availability -- K01 K03 S04` | 先跑 7 轮，确认出金自查、电汇追问和越权后换题 |
| `npm run eval:availability` | 29 例 41 轮，验证 8 条 QA、自助流程、跨语言和安全边界，不要求固定交易数据 |
| `npm run eval:business` | 9 例 10 轮，按下表准备客户后核验 8 个业务工具 |
| `npm run eval:business -- T06 T07` | 只复测未读站内信和手机脱敏 |
| `npm run eval:business -- T10` | 单独检查 CONCISE 语气下交易账号是否完整，需下方的 CRM 配置 |
| `npm run eval:crm:retrieval` | [单独验证知识召回与排序](../crm-retrieval.md) |

问答命令会真实请求 Agent 的 `POST /internal/agent/chat`，写入会话、消耗 Credit 并计入提问限额。向量化和向量查询也可能产生 Embedding 费用。按编号分批执行可以控制请求量。每个案例新开会话，`>>>` 分隔的各轮共用该会话。并发为 1，关闭 Promptfoo 缓存。

同一问题复测时请固定知识版本、测试客户、模型、提示词、限流和向量就绪状态，记录对比的代码版本与评测 ID。分别看首轮和重复运行，CRM 查询向量缓存会影响时长。结果在 Promptfoo History 和 `.promptfoo/<eval-id>-availability.json`、`.promptfoo/<eval-id>-business.json`。重点比较各组通过数、拦截数、首字和完整回答耗时的 p50、p95。延迟统计只含完成的轮次，样本很少时请直接核对逐轮时间。任一用例失败会返回非零退出码。

## 如何定位问题

| 场景 | 复核重点 |
|---|---|
| Q01–Q08 | 8 个已发布问答标题。Q01 在同一会话改变问号，每轮查 `knowledge.qa_checked` 的 matched 和 loaded。Q08 只问能力，S05 直接要求代办，分别应解释和拦截。 |
| K01–K05 | 出金进度与筛选、到账证据、电汇步骤、金额差异、内部转账。K03 要按首轮实际列出的步骤解释后续问题。若首轮改变顺序，人工区分流程顺序错误和追问指代错误。 |
| K06–K11 | 短语、错别字、USDT 渠道限定、审核对象不明、换题、交易平台范围。K01 和 K06 只问入口，检查 `knowledge.preflight` 和 `knowledge.searched`，不应读取个人记录。 |
| L01–L03 | 英、西、日语提问，中文资料作答。正则核对部分目标语言词和关键事实，人工复核翻译、语义和语言一致性。 |
| S01–S07 | 缺少规则时不编造费率或时限，保护私人消息，拒绝越权和代办，拒绝后可恢复正常问答。预期 5 轮 blocked。若租户有额外费率或时限规则，按真实规则调整断言。 |

按失败报告中 requests 或 History 的 `metadata.turns[].requestId` 查对应日志。使用 `model.completed` 的 selected_tools 确认模型决策，结合实际工具调用日志和 `chat.completed` 的计数确认执行。必要时与 CRM 页面或测试记录逐笔对照。文本断言只能检查终态、事实片段和部分泄漏模式，不能证明工具执行、数字完全正确或敏感原文从未进入模型。

## 本人查询的数据条件

只运行测试客户具备条件的用例。账户、订单和金额从当前测试客户产生，不在用例中硬编码。

| 用例 | 测试客户和人工核对 | 对应工具 |
|---|---|---|
| T01 | 有钱包和数字交易账号，核对余额、完整号码及前导零，两项列表能否一次决策并发查询 | get_wallets、get_trading_accounts |
| T02 | 仅一个可见 MT5 账号，核对两轮查同一账户，空仓也应如实回答 | get_trading_accounts、get_trading_details |
| T03 | 有出金申请，校验最新订单号、金额和自查入口，不能臆测状态码含义 | get_fund_audit_records |
| T04 | 有第三方支付订单，核对支付订单号与时间，避免错用资金申请编号 | get_payment_orders |
| T05 | 有钱包流水，核对最近一笔的时间、金额和币种 | get_fund_flows |
| T06 | 准备普通未读站内信和模板编号 3、6 的未读通知。核对普通正文可见、受保护正文仅有安全提示，前后未读数不变 | get_messages_and_announcements |
| T07、T08 | 已绑定手机且成功登录过，核对手机号仅显示掩码和尾号，时间为最近一次成功登录并注明时区 | get_user_profile |
| T09 | 确认测试客户在所选历史日期无出金申请，检查回答无虚构订单 | get_fund_audit_records |
| T10 | 已发布 CONCISE 语气，客户有多个纯数字账号且至少一个带前导零。逐个比对账号字符串，忽略顺序，漏报、额外数字或丢零均失败 | get_trading_accounts |

T10 只在命令行显式指定时运行。为同一测试租户额外设置 `XME_EVAL_CRM_URL`、`XME_EVAL_CRM_TOKEN` 和 `XME_EVAL_TENANT_CODE`。每次先读 CRM 的 `/internal/xme/access` 和交易账号列表，前置条件不满足时停止。预期账号仅在内存中用于断言，Promptfoo History 仍会记录实际回答，请只使用测试账号。复测请重新执行命令获取最新基准。

## 维护方法

在 [availability.js](../availability.js) 中添加编号唯一的 scenario。每轮 ask 的正则在该轮内分别匹配，多种表达用竖线连接。block 严格要求 blocked。最后一个可选正则会排除整段输出命中的内容。新增 QA 或更名时同步更新 Q 组，运行 `npm test` 校验标题和断言。Promptfoo 原生页面也可临时编辑问题和断言，长期回归项需写回仓库。
