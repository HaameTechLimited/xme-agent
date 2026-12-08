CREATE TABLE IF NOT EXISTS xme_agent_conversation (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    conversation_id CHAR(36) NOT NULL,
    customer_id VARCHAR(64) COLLATE utf8mb3_bin NOT NULL,
    title VARCHAR(120) CHARACTER SET utf8mb4 NOT NULL,
    active_request_id CHAR(36),
    active_until DATETIME(6),
    updated_at DATETIME(6) NOT NULL,
    UNIQUE KEY uk_conversation_id (conversation_id),
    KEY idx_conversation_owner (customer_id, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_general_ci;

CREATE TABLE IF NOT EXISTS xme_agent_turn (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    request_id CHAR(36) NOT NULL,
    conversation_id CHAR(36) NOT NULL,
    customer_id VARCHAR(64) COLLATE utf8mb3_bin NOT NULL,
    client_message_id CHAR(36) NOT NULL,
    question TEXT CHARACTER SET utf8mb4 NOT NULL,
    status VARCHAR(16) NOT NULL,
    response_payload JSON,
    created_at DATETIME(6) NOT NULL,
    UNIQUE KEY uk_turn_request_id (request_id),
    UNIQUE KEY uk_turn_idempotency (customer_id, client_message_id),
    KEY idx_turn_conversation (conversation_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_general_ci;

CREATE TABLE IF NOT EXISTS xme_agent_rate (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    customer_id VARCHAR(64) COLLATE utf8mb3_bin NOT NULL,
    minute_bucket BIGINT NOT NULL,
    minute_count INT NOT NULL,
    day_bucket BIGINT NOT NULL,
    day_count INT NOT NULL,
    UNIQUE KEY uk_rate_customer (customer_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_general_ci;

CREATE TABLE IF NOT EXISTS xme_agent_model_attempt (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    attempt_id CHAR(36) NOT NULL,
    request_id CHAR(36) NOT NULL,
    period_id VARCHAR(128) CHARACTER SET utf8mb4 NOT NULL,
    stage VARCHAR(16) NOT NULL,
    model_id VARCHAR(160) NOT NULL,
    generation_id VARCHAR(200) CHARACTER SET utf8mb4,
    outcome VARCHAR(16) NOT NULL DEFAULT 'in_progress',
    input_tokens INT,
    output_tokens INT,
    amount_usd DECIMAL(38,18),
    charged_at DATETIME(6),
    created_at DATETIME(6) NOT NULL,
    UNIQUE KEY uk_attempt_id (attempt_id),
    KEY idx_attempt_request (request_id),
    KEY idx_attempt_reconcile (charged_at, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_general_ci;

CREATE TABLE IF NOT EXISTS xme_agent_pi_session (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    conversation_id CHAR(36) NOT NULL,
    entries JSON NOT NULL,
    UNIQUE KEY uk_pi_session_conversation (conversation_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_general_ci;

-- Set this tenant's gateway credential before starting XME.
INSERT INTO sys_config (config_name, config_key, config_value, config_type, create_by, create_time, remark)
SELECT 'XME 登录网关服务凭据', 'sys.internal.xme.gateway.service-token', '', 'Y', 'admin', NOW(), 'CRM 登录网关与 XME 通信'
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM sys_config WHERE config_key = 'sys.internal.xme.gateway.service-token');

-- Set a separate credential for XME calls to CRM Client.
INSERT INTO sys_config (config_name, config_key, config_value, config_type, create_by, create_time, remark)
SELECT 'XME 调用 CRM Client 服务凭据', 'sys.internal.xme.client.service-token', '', 'Y', 'admin', NOW(), 'XME 与 CRM Client 通信'
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM sys_config WHERE config_key = 'sys.internal.xme.client.service-token');
