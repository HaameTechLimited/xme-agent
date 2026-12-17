# CRM 知识库段落召回

这组 Promptfoo 用例直接调用 CRM Client 的 `POST /internal/xme/knowledge/search`，可以区分「搜索没有找到」与「找到了但模型没有采用」。它跳过守卫、QA 精确预载、预取和主模型，使用固定的自然语言问题。正式 Agent 还会改写搜索词或同时发送多个关键词，回答质量请单独运行 [客户问答评测](crm-knowledge/README.md)。

## 运行

1. 在隔离测试租户导入 [6 份文档与 8 条 QA](crm-knowledge/README.md)，开启知识库与 Agent。保持候选库一致，避免与旧的 `knowledge.sql` 数据混用。
2. 按 [Dev 配置](README.md) 设置 `XME_EVAL_CRM_URL`、`XME_EVAL_CRM_TOKEN`、`XME_EVAL_TENANT_CODE` 和 `XME_EVAL_DEV_CUSTOMER_ID`。在 `eval` 目录运行下面的命令。
3. 比较算法时固定语料版本、向量模型、阈值与索引就绪状态。在 CRM 日志用 `knowledge.search` 核对 vectors，结合 `knowledge.rank` 的 vector_query 判断这一轮有没有使用向量。开启 Embedding 会产生服务商费用。

```sh
# 只跑中文和无关问题，适合无向量的词法基线
npm run eval:crm:retrieval -- R{01..21} R{26..31}

# 完整检索基线，包含跨语言
npm run eval:crm:retrieval

# 单独复查两个问题
npm run eval:crm:retrieval -- R07 R09
```

首条命令的花括号由 Bash 或 Zsh 展开。结果写入 Promptfoo History 和 `.promptfoo/<eval-id>-retrieval.json`。当目标没有进入前五、无关问题返回段落或请求出错，命令返回非零状态。

## 判定和维护

[crm-retrieval.js](crm-retrieval.js) 包含 31 例。R01–R06 和 R30–R31 检查业务短语，R07–R14 检查自然长句，R15–R18 区分相近业务，R19–R21 使用 QA 标题，R22–R25 以英、西、日语检索中文资料，R26–R29 为无关问题。

每个正例使用期望的 Markdown 章节标题或 QA 标题。只有多个段落各自足以回答时才用 `|` 分隔备选标题。请勿将整篇文档标题当成所有章节的正确答案。无关问题不填期望值，要求空结果。修改标题时请同步更新案例，运行 `npm test` 校验。

- `top1Pct` 和 `hitAt5Pct` 分别衡量有效正例的首位及前五命中率。前五命中仍可能排错第一名。
- `falseRecallPct` 衡量无关问题误召回率。`errors` 单列调用错误，不把错误当成空结果。
- `searchMs` 是直连 CRM 检索的往返耗时，不包含模型回答。评测结果只保存命中位置，正文不写入评测历史。
