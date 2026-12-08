import { createConnection } from "mysql2/promise";
import { deploymentBinding } from "./runtime.js";
import { migrateSchema } from "./schema.js";

const { databaseUrl, saasTenantId } = deploymentBinding();
const db = await createConnection({ uri: databaseUrl, multipleStatements: true, connectTimeout: 5000 });
try {
  await migrateSchema(db, saasTenantId);
  console.info("xme_agent_schema_ready");
} catch (error) {
  console.error("xme_agent_schema_migration_failed", error.code ?? error.message);
  process.exitCode = 1;
} finally {
  await db.end();
}
