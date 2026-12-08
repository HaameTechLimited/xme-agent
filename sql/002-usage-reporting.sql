-- Apply after 001-initial.sql, before starting the usage reporter. Existing attempts are replayed.
ALTER TABLE xme_agent_model_attempt
    ADD COLUMN latency_ms BIGINT NULL,
    ADD COLUMN usage_dirty TINYINT NOT NULL DEFAULT 1,
    ADD COLUMN usage_revision BIGINT NOT NULL DEFAULT 1,
    ADD KEY idx_xme_usage_pending (usage_dirty, id);

-- Legacy failed requests without a provider receipt used placeholder zeros.
UPDATE xme_agent_model_attempt SET input_tokens = NULL, output_tokens = NULL
WHERE outcome IN ('failed', 'aborted') AND generation_id IS NULL AND amount_usd IS NULL
  AND input_tokens = 0 AND output_tokens = 0;
