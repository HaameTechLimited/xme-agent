export default class KnowledgeSearch {
  id() { return "xme:crm:knowledge"; }

  async callApi(query) {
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
    // 只输出合成语料的帮助编号，未识别的段落也占一个排名。
    const codes = rows.map(row => /帮助编号 ([A-Z]{2}-\d{3})/.exec(row.excerpt)?.[1] ?? "unknown");
    return { output: codes.join(" ") || "empty", metadata: { codes, durationMs: performance.now() - started } };
  }
}
