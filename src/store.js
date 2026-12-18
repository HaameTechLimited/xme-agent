import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { RequestError } from "./errors.js";
import { measurePhase } from "./logging.js";

const turnFields = "request_id AS id, conversation_id AS conversationId, question, status, response_payload AS result";
const conversationPageSize = 20;
const historyPageSize = 10;

function page(items, size, cursor) {
  const hasMore = items.length > size;
  if (hasMore) items.pop();
  return { items, hasMore, nextCursor: hasMore ? cursor(items.at(-1)) : null };
}

async function rows(db, sql, params = []) {
  const [result] = await db.execute(sql, params);
  return result;
}

export class AgentStore extends EventEmitter {
  constructor(pool) {
    super();
    this.pool = pool;
  }

  async transaction(phase, work) {
    const db = await measurePhase(phase + "_pool_ms", () => this.pool.getConnection());
    try {
      await db.beginTransaction();
      const result = await work(db);
      await measurePhase(phase + "_commit_ms", () => db.commit());
      return result;
    } catch (error) {
      await db.rollback();
      throw error;
    } finally {
      db.release();
    }
  }

  async ready() {
    await this.pool.query(`
      SELECT c.conversation_id, a.attempt_id, p.conversation_id
      FROM xme_agent_conversation c
      CROSS JOIN xme_agent_model_attempt a
      CROSS JOIN xme_agent_pi_session p
      LIMIT 0
    `);
  }

  async internalConfig() {
    const tokenKey = "sys.internal.xme.client.service-token";
    const tenantKey = "pay.gateway.app.id";
    const configs = await rows(this.pool,
      "SELECT config_key AS name, config_value AS value FROM sys_config WHERE config_key IN (?, ?)", [tokenKey, tenantKey]);
    const tokens = configs.filter(({ name }) => name === tokenKey);
    const crmToken = tokens[0]?.value;
    if (tokens.length !== 1 || typeof crmToken !== "string" || crmToken.length < 32 || /[^!-~]/.test(crmToken)) {
      throw new RequestError(503, "crm_adapter_token_unconfigured");
    }
    const tenants = configs.filter(({ name }) => name === tenantKey);
    const saasTenantCode = tenants[0]?.value;
    if (tenants.length !== 1 || !/^[A-Za-z0-9._:-]{1,64}$/.test(saasTenantCode ?? "")) {
      throw new RequestError(503, "crm_tenant_code_unconfigured");
    }
    return { crmToken, saasTenantCode };
  }

  async recoverExpired(db, id, requestId) {
    await rows(db, `
      UPDATE xme_agent_turn SET status = 'interrupted', response_payload = JSON_OBJECT('code', 'request_interrupted')
      WHERE request_id = ? AND status = 'running'
    `, [requestId]);
    await rows(db, `
      UPDATE xme_agent_conversation SET active_request_id = NULL, active_until = NULL WHERE conversation_id = ?
    `, [id]);
  }

  async existing(subject, input) {
    const [turn] = await rows(this.pool, `
      SELECT ${turnFields} FROM xme_agent_turn WHERE customer_id = ? AND client_message_id = ?
    `, [subject.customerId, input.clientMessageId]);
    if (!turn) return null;
    if (turn.question !== input.message || (input.conversationId && turn.conversationId !== input.conversationId)) {
      throw new RequestError(409, "request_conflict");
    }
    if (turn.status !== "running") return turn;
    return this.transaction("replay", async (db) => {
      const [conversation] = await rows(db, `
        SELECT active_request_id AS active, active_until <= UTC_TIMESTAMP(6) AS expired
        FROM xme_agent_conversation WHERE conversation_id = ? FOR UPDATE
      `, [turn.conversationId]);
      const [current] = await rows(db, `SELECT ${turnFields} FROM xme_agent_turn WHERE request_id = ? FOR UPDATE`, [turn.id]);
      if (current.status !== "running") return current;
      if (conversation.active !== turn.id || !conversation.expired) {
        throw new RequestError(409, "conversation_busy");
      }
      await this.recoverExpired(db, turn.conversationId, turn.id);
      return { ...turn, status: "interrupted", result: { code: "request_interrupted" } };
    });
  }

  async creditWatermark() {
    const [row] = await rows(this.pool, "SELECT CAST(UTC_TIMESTAMP(6) AS CHAR) AS watermark");
    return row.watermark;
  }

  // 每租户独立库。读取 SaaS 余额期间刚确认的扣费可能尚未反映在余额中，临界时重读一次。
  async checkCredit(db, { availableCredit, watermark }) {
    const [state] = await rows(db, `
      SELECT COALESCE(SUM(amount_usd), 0) * 100 >= CAST(? AS DECIMAL(38,18)) AS exhausted,
             COUNT(charged_at) AS confirmed
      FROM xme_agent_model_attempt
      WHERE (charged_at IS NULL OR charged_at >= ?) AND amount_usd IS NOT NULL
    `, [availableCredit, watermark]);
    if (state.exhausted) {
      const error = new RequestError(409, "credit_exhausted");
      error.retryCredit = state.confirmed > 0;
      throw error;
    }
  }

  async begin(subject, input, credit) {
    const id = randomUUID();
    const conversationId = input.conversationId ?? randomUUID();
    try {
      return await this.transaction("begin", async (db) => {
        let sessionEntries;
        if (input.conversationId) {
          const [conversation] = await rows(db, `
            SELECT c.active_request_id AS active, c.active_until <= UTC_TIMESTAMP(6) AS expired, s.entries
            FROM xme_agent_conversation c LEFT JOIN xme_agent_pi_session s ON s.conversation_id = c.conversation_id
            WHERE c.conversation_id = ? AND c.customer_id = ? FOR UPDATE
          `, [conversationId, subject.customerId]);
          if (!conversation) throw new RequestError(404, "conversation_not_found");
          sessionEntries = conversation.entries ?? [];
          if (conversation.active) {
            if (!conversation.expired) throw new RequestError(409, "conversation_busy");
            await this.recoverExpired(db, conversationId, conversation.active);
          }
        } else {
          await rows(db, `
            INSERT INTO xme_agent_conversation(conversation_id, customer_id, title)
            VALUES (?, ?, ?)
          `, [conversationId, subject.customerId, [...input.message].slice(0, 60).join("")]);
        }
        await rows(db, `
          INSERT INTO xme_agent_turn(request_id, conversation_id, customer_id, client_message_id, question, status)
          VALUES (?, ?, ?, ?, ?, 'running')
        `, [id, conversationId, subject.customerId, input.clientMessageId, input.message]);
        await measurePhase("credit_check_ms", () => this.checkCredit(db, credit));
        await rows(db, `
          UPDATE xme_agent_conversation SET active_request_id = ?,
          active_until = TIMESTAMPADD(SECOND, 120, UTC_TIMESTAMP(6)) WHERE conversation_id = ?
        `, [id, conversationId]);
        return { id, conversationId, question: input.message, status: "running", sessionEntries };
      });
    } catch (error) {
      if (error.code !== "ER_DUP_ENTRY" && error.code !== "conversation_busy") throw error;
      const previous = await this.existing(subject, input);
      if (!previous) throw error;
      return previous;
    }
  }

  async checkRate(db, subject, { perMinute, perDay }) {
    await rows(db, `
      INSERT INTO xme_agent_rate(customer_id, minute_bucket, minute_count, day_bucket, day_count)
      VALUES (?, 0, 0, 0, 0)
      ON DUPLICATE KEY UPDATE customer_id = customer_id
    `, [subject.customerId]);
    const [rate] = await rows(db, `
      SELECT minute_bucket, minute_count, day_bucket, day_count,
             FLOOR(UNIX_TIMESTAMP() / 60) AS minute_now, FLOOR(UNIX_TIMESTAMP() / 86400) AS day_now
      FROM xme_agent_rate WHERE customer_id = ? FOR UPDATE
    `, [subject.customerId]);
    const minute = Number(rate.minute_now);
    const day = Number(rate.day_now);
    const minuteCount = Number(rate.minute_bucket) === minute ? rate.minute_count : 0;
    const dayCount = Number(rate.day_bucket) === day ? rate.day_count : 0;
    if (minuteCount >= perMinute || dayCount >= perDay) throw new RequestError(429, "agent_rate_limited");
    await rows(db, `
      UPDATE xme_agent_rate SET minute_bucket = ?, minute_count = ?, day_bucket = ?, day_count = ?
      WHERE customer_id = ?
    `, [minute, minuteCount + 1, day, dayCount + 1, subject.customerId]);
  }

  async piSession(conversationId) {
    const [session] = await rows(this.pool, "SELECT entries FROM xme_agent_pi_session WHERE conversation_id = ?", [conversationId]);
    return session?.entries;
  }

  async knowledgeTurns(subject, conversationId, requestIds) {
    if (!requestIds.length) return [];
    const ids = requestIds.slice(-historyPageSize);
    return rows(this.pool, `
      SELECT request_id AS id, question, response_payload->>'$.text' AS answer
      FROM xme_agent_turn
      WHERE conversation_id = ? AND customer_id = ? AND status = 'completed'
        AND request_id IN (${ids.map(() => "?").join(",")})
        AND response_payload->'$.references' = JSON_ARRAY()
      ORDER BY created_at DESC, id DESC
    `, [conversationId, subject.customerId, ...ids]);
  }

  async finish(turn, status, result, sessionEntries) {
    return this.transaction("finish", async (db) => {
      const [conversation] = await measurePhase("finish_lock_ms", () => rows(db, `
        SELECT active_request_id AS active FROM xme_agent_conversation WHERE conversation_id = ? FOR UPDATE
      `, [turn.conversationId]));
      if (conversation.active !== turn.id) return false;
      await rows(db, `UPDATE xme_agent_turn SET status = ?, response_payload = ? WHERE request_id = ?`, [status, JSON.stringify(result), turn.id]);
      if (sessionEntries) {
        const snapshot = JSON.stringify(sessionEntries);
        await measurePhase("finish_snapshot_ms", () => rows(db, `
          INSERT INTO xme_agent_pi_session(conversation_id, entries) VALUES (?, ?)
          ON DUPLICATE KEY UPDATE entries = ?
        `, [turn.conversationId, snapshot, snapshot]));
      }
      await rows(db, `
        UPDATE xme_agent_conversation SET active_request_id = NULL, active_until = NULL WHERE conversation_id = ?
      `, [turn.conversationId]);
      return true;
    });
  }

  async list(subject, before) {
    const params = before ? [before.id, subject.customerId, before.time, before.time] : [subject.customerId];
    const records = await rows(this.pool, `
      SELECT c.conversation_id AS id, c.title, c.updated_at AS updatedAt
      FROM xme_agent_conversation c
      ${before ? `JOIN xme_agent_conversation anchor ON anchor.conversation_id = ?
        AND anchor.customer_id = c.customer_id` : ""}
      WHERE c.customer_id = ?
      ${before ? `AND (c.updated_at < ? OR (c.updated_at = ? AND c.id < anchor.id))` : ""}
      ORDER BY c.updated_at DESC, c.id DESC LIMIT ${conversationPageSize + 1}
    `, params);
    // 会话可能被再次更新，游标保留读取时的时间。
    const result = page(records, conversationPageSize, row => `${row.updatedAt.getTime()}.${row.id}`);
    result.items = result.items.map(({ id, title }) => ({ id, title }));
    return result;
  }

  async history(subject, conversationId, before) {
    const params = [conversationId, subject.customerId];
    if (before) params.unshift(before);
    // 时间相同的记录按主键续查，展开范围条件让 MySQL 使用索引中的主键后缀。
    const records = await rows(this.pool, `
      SELECT t.request_id AS id, t.question, t.status, t.response_payload AS result
      FROM xme_agent_turn t JOIN xme_agent_conversation c USING (conversation_id, customer_id)
      ${before ? `JOIN xme_agent_turn anchor ON anchor.request_id = ?
        AND anchor.conversation_id = t.conversation_id AND anchor.customer_id = t.customer_id` : ""}
      WHERE t.conversation_id = ? AND t.customer_id = ?
        ${before ? `AND (t.created_at < anchor.created_at OR (t.created_at = anchor.created_at AND t.id < anchor.id))` : ""}
      ORDER BY t.created_at DESC, t.id DESC LIMIT ${historyPageSize + 1}
    `, params);
    if (!records.length) {
      const [owner] = await rows(this.pool,
        "SELECT 1 FROM xme_agent_conversation WHERE conversation_id = ? AND customer_id = ?",
        [conversationId, subject.customerId]);
      if (!owner) throw new RequestError(404, "conversation_not_found");
    }
    const result = page(records, historyPageSize, row => row.id);
    result.items.reverse();
    return result;
  }

  newAttempt({ id, requestId, periodId, stage, modelId }, subject, limits) {
    const insert = (db) => rows(db, `
      INSERT INTO xme_agent_model_attempt(attempt_id, request_id, period_id, stage, model_id)
      VALUES (?, ?, ?, ?, ?)
    `, [id, requestId, periodId, stage, modelId]);
    // 每条新提问只在调用守卫前计一次，推理、工具续跑和压缩仍逐次记账。
    if (stage !== "guard") return insert(this.pool);
    return this.transaction("guard", async (db) => {
      await measurePhase("rate_limit_ms", () => this.checkRate(db, subject, limits));
      return insert(db);
    });
  }

  recordGeneration(id, generationId) {
    return rows(this.pool, `
      UPDATE xme_agent_model_attempt SET generation_id = ?, usage_dirty = 1, usage_revision = usage_revision + 1
      WHERE attempt_id = ? AND generation_id IS NULL
    `, [generationId, id]);
  }

  async recordReceipt(id, { outcome, inputTokens, outputTokens, amountUsd, latencyMs, generationId,
    cacheReadTokens, cacheWriteTokens, reasoningTokens }) {
    const result = await rows(this.pool, `
      UPDATE xme_agent_model_attempt
      SET outcome = IF(outcome = 'in_progress', ?, outcome),
          generation_id = COALESCE(generation_id, ?),
          input_tokens = COALESCE(input_tokens, ?), output_tokens = COALESCE(output_tokens, ?),
          cache_read_tokens = COALESCE(cache_read_tokens, ?), cache_write_tokens = COALESCE(cache_write_tokens, ?),
          reasoning_tokens = COALESCE(reasoning_tokens, ?),
          amount_usd = COALESCE(amount_usd, ?), latency_ms = COALESCE(latency_ms, ?),
          usage_dirty = 1, usage_revision = usage_revision + 1
      WHERE attempt_id = ?
    `, [outcome, generationId ?? null, inputTokens, outputTokens, cacheReadTokens ?? null,
      cacheWriteTokens ?? null, reasoningTokens ?? null, amountUsd, latencyMs ?? null, id]);
    if (result.affectedRows) this.emit("usage");
    return result;
  }

  usageEvents(includePending = true) {
    return rows(this.pool, `
      SELECT attempt_id AS eventId, request_id AS requestId, generation_id AS generationId,
             stage, model_id AS dimension, usage_revision AS revision,
             TIMESTAMPDIFF(SECOND, '1970-01-01 00:00:00', created_at) * 1000 AS occurredAt,
             CASE outcome WHEN 'completed' THEN 'success' WHEN 'failed' THEN 'failed'
                  WHEN 'aborted' THEN 'aborted' ELSE 'pending' END AS outcome,
             input_tokens AS inputTokens, output_tokens AS outputTokens, latency_ms AS latencyMs,
             cache_read_tokens AS cacheReadTokens, cache_write_tokens AS cacheWriteTokens,
             reasoning_tokens AS reasoningTokens, CAST(amount_usd AS CHAR) AS amountUsd
      FROM xme_agent_model_attempt WHERE usage_dirty = 1
        ${includePending ? "" : "AND outcome <> 'in_progress'"}
      ORDER BY id LIMIT 100
    `);
  }

  usageReported(id, revision) {
    return rows(this.pool, "UPDATE xme_agent_model_attempt SET usage_dirty = 0 WHERE attempt_id = ? AND usage_revision = ?",
      [id, revision]);
  }

  pendingAttempts() {
    return rows(this.pool, `
      SELECT attempt_id AS id, request_id AS requestId, period_id AS periodId, stage,
             model_id AS modelId, generation_id AS generationId, input_tokens AS inputTokens,
             output_tokens AS outputTokens, CAST(amount_usd AS CHAR) AS amountUsd
      FROM xme_agent_model_attempt a
      WHERE charged_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM xme_agent_turn t WHERE t.request_id = a.request_id
            AND t.status = 'running' AND t.created_at > TIMESTAMPADD(SECOND, -120, UTC_TIMESTAMP()))
        AND (amount_usd IS NOT NULL OR
          (generation_id IS NOT NULL AND created_at < TIMESTAMPADD(SECOND, -120, UTC_TIMESTAMP())))
      ORDER BY created_at, id
    `);
  }

  charged(ids) {
    return rows(this.pool, `
      UPDATE xme_agent_model_attempt SET charged_at = UTC_TIMESTAMP(6)
      WHERE charged_at IS NULL AND attempt_id IN (${ids.map(() => "?").join(",")})
    `, ids);
  }
}
