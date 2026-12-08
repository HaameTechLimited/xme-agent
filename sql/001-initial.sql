-- Select the tenant database before running this file.
-- For an older database with tenant_id columns, uncomment and set the bound SaaS tenant:
-- SET @xme_saas_tenant_id = 'your-saas-tenant-id';

DROP PROCEDURE IF EXISTS xme_agent_apply_schema;
DELIMITER $$
CREATE PROCEDURE xme_agent_apply_schema(IN expected_tenant VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin)
SQL SECURITY INVOKER
BEGIN
    DECLARE table_name_to_update VARCHAR(64);
    DECLARE finished BOOLEAN DEFAULT FALSE;
    DECLARE schema_lock VARCHAR(64);
    DECLARE lock_held BOOLEAN DEFAULT FALSE;
    DECLARE failure_message VARCHAR(128);
    DECLARE legacy_tables CURSOR FOR
        SELECT TABLE_NAME FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND COLUMN_NAME = 'tenant_id'
          AND TABLE_NAME IN ('xme_agent_conversation', 'xme_agent_turn', 'xme_agent_rate', 'xme_agent_model_attempt');
    DECLARE old_defaults CURSOR FOR
        SELECT TABLE_NAME FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_COLLATION <> 'utf8mb3_general_ci'
          AND TABLE_NAME IN (
              'xme_agent_conversation', 'xme_agent_turn', 'xme_agent_rate',
              'xme_agent_model_attempt', 'xme_agent_pi_session'
          );
    DECLARE CONTINUE HANDLER FOR NOT FOUND SET finished = TRUE;
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        IF lock_held THEN
            DO RELEASE_LOCK(schema_lock);
        END IF;
        RESIGNAL;
    END;

    SET schema_lock = CONCAT('xme-agent:', LEFT(SHA2(DATABASE(), 256), 40));
    SET lock_held = COALESCE(GET_LOCK(schema_lock, 0), FALSE);
    IF NOT lock_held THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'xme_agent_schema_migration_busy';
    END IF;

    -- Verify all remaining legacy tables before dropping any tenant column.
    SET @xme_expected_tenant = expected_tenant;
    OPEN legacy_tables;
    verify_legacy: LOOP
        FETCH legacy_tables INTO table_name_to_update;
        IF finished THEN LEAVE verify_legacy; END IF;
        IF expected_tenant IS NULL OR expected_tenant NOT REGEXP '^[A-Za-z0-9._:-]{1,64}$' THEN
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Set @xme_saas_tenant_id before upgrading a legacy schema';
        END IF;

        SET @xme_schema_statement = CONCAT(
            'SELECT EXISTS(SELECT 1 FROM ', table_name_to_update,
            ' WHERE NOT (tenant_id <=> ?)) INTO @xme_wrong_tenant'
        );
        PREPARE xme_schema_step FROM @xme_schema_statement;
        EXECUTE xme_schema_step USING @xme_expected_tenant;
        DEALLOCATE PREPARE xme_schema_step;
        IF @xme_wrong_tenant THEN
            SET failure_message = CONCAT('xme_agent_tenant_mismatch: ', table_name_to_update);
            SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = failure_message;
        END IF;
    END LOOP;
    CLOSE legacy_tables;

    SET finished = FALSE;
    OPEN legacy_tables;
    upgrade_legacy: LOOP
        FETCH legacy_tables INTO table_name_to_update;
        IF finished THEN LEAVE upgrade_legacy; END IF;
        CASE table_name_to_update
            WHEN 'xme_agent_conversation' THEN
                ALTER TABLE xme_agent_conversation
                    DROP INDEX idx_conversation_owner, DROP COLUMN tenant_id,
                    ADD INDEX idx_conversation_owner (customer_id, updated_at);
            WHEN 'xme_agent_turn' THEN
                ALTER TABLE xme_agent_turn
                    DROP INDEX uk_turn_idempotency, DROP COLUMN tenant_id,
                    ADD UNIQUE KEY uk_turn_idempotency (customer_id, client_message_id);
            WHEN 'xme_agent_rate' THEN
                ALTER TABLE xme_agent_rate
                    DROP PRIMARY KEY, DROP COLUMN tenant_id, ADD PRIMARY KEY (customer_id);
            WHEN 'xme_agent_model_attempt' THEN
                ALTER TABLE xme_agent_model_attempt DROP COLUMN tenant_id;
        END CASE;
    END LOOP;
    CLOSE legacy_tables;

    ALTER DATABASE DEFAULT CHARACTER SET utf8mb3 COLLATE utf8mb3_general_ci;

    CREATE TABLE IF NOT EXISTS xme_agent_conversation (
        id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
        customer_id VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
        title VARCHAR(120) CHARACTER SET utf8mb4 NOT NULL,
        active_request_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin,
        active_until DATETIME(6),
        updated_at DATETIME(6) NOT NULL,
        KEY idx_conversation_owner (customer_id, updated_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_general_ci;

    CREATE TABLE IF NOT EXISTS xme_agent_turn (
        id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
        conversation_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        customer_id VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
        client_message_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        question TEXT CHARACTER SET utf8mb4 NOT NULL,
        status VARCHAR(16) NOT NULL,
        result JSON,
        created_at DATETIME(6) NOT NULL,
        UNIQUE KEY uk_turn_idempotency (customer_id, client_message_id),
        KEY idx_turn_conversation (conversation_id, created_at),
        FOREIGN KEY (conversation_id) REFERENCES xme_agent_conversation(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_general_ci;

    CREATE TABLE IF NOT EXISTS xme_agent_rate (
        customer_id VARCHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
        minute_bucket BIGINT NOT NULL,
        minute_count INT NOT NULL,
        day_bucket BIGINT NOT NULL,
        day_count INT NOT NULL,
        PRIMARY KEY (customer_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_general_ci;

    CREATE TABLE IF NOT EXISTS xme_agent_model_attempt (
        id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
        request_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        period_id VARCHAR(128) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
        stage VARCHAR(16) NOT NULL,
        model_id VARCHAR(160) NOT NULL,
        generation_id VARCHAR(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin,
        outcome VARCHAR(16) NOT NULL DEFAULT 'in_progress',
        input_tokens INT,
        output_tokens INT,
        amount_usd DECIMAL(38,18),
        charged_at DATETIME(6),
        created_at DATETIME(6) NOT NULL,
        KEY idx_attempt_reconcile (charged_at, created_at),
        FOREIGN KEY (request_id) REFERENCES xme_agent_turn(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_general_ci;

    CREATE TABLE IF NOT EXISTS xme_agent_pi_session (
        conversation_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
        entries JSON NOT NULL,
        FOREIGN KEY (conversation_id) REFERENCES xme_agent_conversation(id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_general_ci;

    -- Align table defaults without converting existing text or identifier columns.
    SET finished = FALSE;
    OPEN old_defaults;
    align_defaults: LOOP
        FETCH old_defaults INTO table_name_to_update;
        IF finished THEN LEAVE align_defaults; END IF;
        SET @xme_schema_statement = CONCAT(
            'ALTER TABLE ', table_name_to_update,
            ' DEFAULT CHARACTER SET utf8mb3 COLLATE utf8mb3_general_ci'
        );
        PREPARE xme_schema_step FROM @xme_schema_statement;
        EXECUTE xme_schema_step;
        DEALLOCATE PREPARE xme_schema_step;
    END LOOP;
    CLOSE old_defaults;

    DO RELEASE_LOCK(schema_lock);
END$$
DELIMITER ;

CALL xme_agent_apply_schema(@xme_saas_tenant_id);
DROP PROCEDURE xme_agent_apply_schema;
