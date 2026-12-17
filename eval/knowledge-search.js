export default class KnowledgeSearch {
  id() { return "xme:crm:knowledge"; }

  async callApi(query, context) {
    const { XME_EVAL_CRM_URL: url, XME_EVAL_CRM_TOKEN: token, XME_EVAL_TENANT_CODE: tenant,
      XME_EVAL_DEV_CUSTOMER_ID: customer } = process.env;
    if (!url || !token || !tenant || !customer) throw new Error("Missing CRM URL, service token, tenant or customer");
    const started = performance.now();
    const response = await fetch(new URL("/internal/xme/knowledge/search", url), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(4000),
      headers: { Authorization: "Bearer " + token, "X-Tenant-Code": tenant, "X-Customer-Id": customer,
        "Content-Type": "application/json" },
      body: JSON.stringify({ query, limit: 5 }),
    });
    if (!response.ok) throw new Error("CRM search HTTP " + response.status);
    const rows = await response.json();
    if (!Array.isArray(rows) || rows.length > 5 || rows.some(row => typeof row?.excerpt !== "string")) {
      throw new Error("Invalid knowledge search response");
    }
    // CRM 语料按章节或 QA 标题匹配。保留未命中的排名，不向评测历史写入检索原文。
    const targets = context?.vars?.sections?.split("|");
    const codes = rows.map(({ title, excerpt }) => {
      if (!targets) return /帮助编号 ([A-Z]{2}-\d{3})/.exec(excerpt)?.[1] ?? "unknown";
      const heading = /^#{1,6}[ \t]+([^\r\n]+)/.exec(excerpt)?.[1].trim();
      return targets.includes(heading ?? title) ? "hit" : "miss";
    });
    return { output: codes.join(" ") || "empty", metadata: { codes, durationMs: performance.now() - started } };
  }
}
