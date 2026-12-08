CREATE TABLE IF NOT EXISTS xme_agent_pi_session (
    conversation_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
    entries JSON NOT NULL,
    FOREIGN KEY (conversation_id) REFERENCES xme_agent_conversation(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
