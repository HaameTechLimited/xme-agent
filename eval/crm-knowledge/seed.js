import { readdirSync, readFileSync } from "node:fs";
import { basename } from "node:path";

const documents = new URL("./documents/", import.meta.url);
const entries = [
  ...readdirSync(documents).filter(file => file.endsWith(".md")).sort().map(file => ({
    type: "DOCUMENT", title: basename(file, ".md"), answer: readFileSync(new URL(file, documents), "utf8").trim(),
  })),
  ...JSON.parse(readFileSync(new URL("./qa.json", import.meta.url), "utf8")),
];

const sql = text => "'" + text.replaceAll("'", "''") + "'";
console.log("-- CRM 客户知识库。已有同类型同名条目保持原样。\nSET NAMES utf8mb3;\nSTART TRANSACTION;");
for (const { type = "QA", title, answer, enabled = true } of entries) {
  console.log(`
INSERT INTO xme_knowledge (entry_type, title, published_content, enabled)
SELECT '${type}', ${sql(title)}, ${sql(answer)}, ${Number(enabled)}
WHERE NOT EXISTS (SELECT 1 FROM xme_knowledge WHERE entry_type = '${type}' AND title = ${sql(title)});`);
}
console.log("COMMIT;");
