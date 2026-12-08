import { readFile } from "node:fs/promises";

const singleTenantChanges = {
  xme_agent_conversation: `
    DROP INDEX idx_conversation_owner,
    DROP COLUMN tenant_id,
    ADD INDEX idx_conversation_owner (customer_id, updated_at)
  `,
  xme_agent_turn: `
    DROP INDEX uk_turn_idempotency,
    DROP COLUMN tenant_id,
    ADD UNIQUE KEY uk_turn_idempotency (customer_id, client_message_id)
  `,
  xme_agent_rate: `
    DROP PRIMARY KEY,
    DROP COLUMN tenant_id,
    ADD PRIMARY KEY (customer_id)
  `,
  xme_agent_model_attempt: "DROP COLUMN tenant_id",
};

export async function legacyTenantTables(db) {
  const [rows] = await db.query(`
    SELECT TABLE_NAME AS name FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'tenant_id' AND TABLE_NAME IN (?)
  `, [Object.keys(singleTenantChanges)]);
  return rows.map(({ name }) => name);
}

export async function migrateSchema(db, saasTenantId) {
  const [[{ lockName }]] = await db.query("SELECT CONCAT('xme-agent:', LEFT(SHA2(DATABASE(), 256), 40)) AS lockName");
  if (!lockName) throw new Error("xme_agent_database_required");
  const [[{ locked }]] = await db.execute("SELECT GET_LOCK(?, 0) AS locked", [lockName]);
  if (locked !== 1) throw new Error("xme_agent_schema_migration_busy");
  try {
    const schema = await readFile(new URL("../sql/001-initial.sql", import.meta.url), "utf8");
    const legacy = await legacyTenantTables(db);

    // Verify every remaining legacy table before running the first DDL statement.
    for (const table of legacy) {
      const [mismatched] = await db.execute(
        `SELECT 1 FROM ${table} WHERE NOT (tenant_id <=> ?) LIMIT 1`, [saasTenantId],
      );
      if (mismatched.length > 0) throw new Error(`xme_agent_tenant_mismatch: ${table}`);
    }

    for (const table of legacy) {
      await db.query(`ALTER TABLE ${table} ${singleTenantChanges[table]}`);
    }
    await db.query(schema);
    const [tables] = await db.query(`
      SELECT TABLE_NAME AS name FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?) AND TABLE_COLLATION <> 'utf8mb3_general_ci'
    `, [[...Object.keys(singleTenantChanges), "xme_agent_pi_session"]]);
    for (const { name } of tables) {
      await db.query(`ALTER TABLE ${name} DEFAULT CHARACTER SET utf8mb3 COLLATE utf8mb3_general_ci`);
    }
  } finally {
    await db.execute("SELECT RELEASE_LOCK(?)", [lockName]);
  }
}
