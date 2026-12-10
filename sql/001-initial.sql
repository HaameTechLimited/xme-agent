CREATE TABLE IF NOT EXISTS xme_agent_conversation (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT '自增主键',
    conversation_id CHAR(36) NOT NULL COMMENT '会话标识',
    customer_id VARCHAR(64) COLLATE utf8mb3_bin NOT NULL COMMENT '客户标识',
    title VARCHAR(120) CHARACTER SET utf8mb4 NOT NULL COMMENT '会话标题',
    active_request_id CHAR(36) COMMENT '正在处理的请求标识',
    active_until DATETIME(6) COMMENT '请求租约到期时间（UTC）',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间（UTC）',
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间（UTC）',
    UNIQUE KEY uk_conversation_id (conversation_id),
    KEY idx_conversation_owner (customer_id, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_general_ci COMMENT='XME Agent 会话';

CREATE TABLE IF NOT EXISTS xme_agent_turn (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT '自增主键',
    request_id CHAR(36) NOT NULL COMMENT '本轮请求标识',
    conversation_id CHAR(36) NOT NULL COMMENT '所属会话标识',
    customer_id VARCHAR(64) COLLATE utf8mb3_bin NOT NULL COMMENT '发起请求的客户标识',
    client_message_id CHAR(36) NOT NULL COMMENT '客户端消息标识，用于重送去重',
    question TEXT CHARACTER SET utf8mb4 NOT NULL COMMENT '本轮用户提问',
    status VARCHAR(16) NOT NULL COMMENT '本轮处理状态',
    response_payload JSON COMMENT '本轮回复、错误码和引用等信息',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间（UTC）',
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间（UTC）',
    UNIQUE KEY uk_turn_request_id (request_id),
    UNIQUE KEY uk_turn_idempotency (customer_id, client_message_id),
    KEY idx_turn_conversation (conversation_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_general_ci COMMENT='XME Agent 对话轮次';

CREATE TABLE IF NOT EXISTS xme_agent_rate (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT '自增主键',
    customer_id VARCHAR(64) COLLATE utf8mb3_bin NOT NULL COMMENT '限流对应的客户标识',
    minute_bucket BIGINT NOT NULL COMMENT '当前 UTC 分钟窗口编号',
    minute_count INT NOT NULL COMMENT '分钟窗口内计入限流的模型调用次数',
    day_bucket BIGINT NOT NULL COMMENT '当前 UTC 日窗口编号',
    day_count INT NOT NULL COMMENT '日窗口内计入限流的模型调用次数',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间（UTC）',
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间（UTC）',
    UNIQUE KEY uk_rate_customer (customer_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_general_ci COMMENT='XME Agent 客户限流计数';

CREATE TABLE IF NOT EXISTS xme_agent_model_attempt (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT '自增主键',
    attempt_id CHAR(36) NOT NULL COMMENT '单次模型调用标识，用于扣费和上报去重',
    request_id CHAR(36) NOT NULL COMMENT '所属对话请求标识',
    period_id VARCHAR(128) CHARACTER SET utf8mb4 NOT NULL COMMENT '调用绑定的 Credit 配额期标识',
    stage VARCHAR(16) NOT NULL COMMENT '守卫、推理或上下文压缩阶段',
    model_id VARCHAR(160) NOT NULL COMMENT '实际调用的模型标识',
    generation_id VARCHAR(200) CHARACTER SET utf8mb4 COMMENT 'OpenRouter 生成记录标识，用于补查用量和费用',
    outcome VARCHAR(16) NOT NULL DEFAULT 'in_progress' COMMENT '本次模型调用结果',
    input_tokens INT COMMENT '输入 Token 数，空值表示未知',
    output_tokens INT COMMENT '输出 Token 数，空值表示未知',
    cache_read_tokens INT COMMENT '从缓存读取的输入 Token 数，空值表示未知',
    cache_write_tokens INT COMMENT '写入缓存的输入 Token 数，空值表示未知',
    reasoning_tokens INT COMMENT '输出 Token 中的推理 Token 数，空值表示未知',
    latency_ms BIGINT NULL COMMENT '模型调用耗时，单位毫秒',
    amount_usd DECIMAL(38,18) COMMENT 'OpenRouter 确认的实际美元费用',
    charged_at DATETIME(6) COMMENT 'SaaS 确认扣费的时间（UTC）',
    usage_dirty TINYINT NOT NULL DEFAULT 1 COMMENT '用量是否待上报，1 为是，0 为否',
    usage_revision BIGINT NOT NULL DEFAULT 1 COMMENT '用量上报版本，用于识别迟到或重复的事件',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间（UTC）',
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间（UTC）',
    UNIQUE KEY uk_attempt_id (attempt_id),
    KEY idx_attempt_request (request_id),
    KEY idx_attempt_reconcile (charged_at, created_at),
    KEY idx_xme_usage_pending (usage_dirty, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_general_ci COMMENT='XME Agent 模型调用用量和扣费流水';

CREATE TABLE IF NOT EXISTS xme_agent_pi_session (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT '自增主键',
    conversation_id CHAR(36) NOT NULL COMMENT '所属会话标识',
    entries JSON NOT NULL COMMENT '用于续聊的 Pi 会话快照',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间（UTC）',
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间（UTC）',
    UNIQUE KEY uk_pi_session_conversation (conversation_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb3 COLLATE=utf8mb3_general_ci COMMENT='XME Agent Pi 会话快照';

-- Set the shared Agent and CRM Client credential before starting XME.
INSERT INTO sys_config (config_name, config_key, config_value, config_type, create_by, create_time, update_by, update_time, remark)
SELECT 'XME 与 CRM Client 服务凭据', 'sys.internal.xme.client.service-token', '', 'Y', 'admin', NOW(), 'admin', NOW(), 'XME 与 CRM Client 双向通信'
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM sys_config WHERE config_key = 'sys.internal.xme.client.service-token');
