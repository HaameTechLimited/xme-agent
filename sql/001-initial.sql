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
