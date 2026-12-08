export async function legacyTenantTables(db) {
  const [rows] = await db.query(`
    SELECT TABLE_NAME AS name FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'tenant_id'
      AND TABLE_NAME IN ('xme_agent_conversation', 'xme_agent_turn', 'xme_agent_rate', 'xme_agent_model_attempt')
  `);
  return rows.map(({ name }) => name);
}
