import { randomUUID } from "node:crypto";
import { RequestError } from "./errors.js";

const owner = ({ tenantId, customerId }) => [tenantId, customerId];
const turnFields = "id, conversation_id AS conversationId, question, status, result";

async function rows(db, sql, params = []) {
  const [result] = await db.execute(sql, params);
  return result;
}

export class AgentStore {
  constructor(pool) {
    this.pool = pool;
  }

  async transaction(work) {
    const db = await this.pool.getConnection();
    try {
      await db.beginTransaction();
      const result = await work(db);
      await db.commit();
      return result;
    } catch (error) {
      await db.rollback();
      throw error;
    } finally {
      db.release();
    }
  }

  async ready() {
    await rows(this.pool, "SELECT id FROM xme_agent_conversation LIMIT 0");
    await rows(this.pool, "SELECT id FROM xme_agent_model_attempt LIMIT 0");
    await rows(this.pool, "SELECT conversation_id FROM xme_agent_pi_session LIMIT 0");
  }

  async recoverExpired(db, id, requestId) {
    await rows(db, `
      UPDATE xme_agent_turn SET status = 'interrupted', result = JSON_OBJECT('code', 'request_interrupted')
      WHERE id = ? AND status = 'running'
    `, [requestId]);
    await rows(db, `
      UPDATE xme_agent_conversation SET active_request_id = NULL, active_until = NULL WHERE id = ?
    `, [id]);
  }

  async existing(subject, input) {
    const [turn] = await rows(this.pool, `
      SELECT ${turnFields} FROM xme_agent_turn WHERE tenant_id = ? AND customer_id = ? AND client_message_id = ?
    `, [...owner(subject), input.clientMessageId]);
    if (!turn) return null;
    if (turn.question !== input.message || (input.conversationId && turn.conversationId !== input.conversationId)) {
      throw new RequestError(409, "request_conflict");
    }
    if (turn.status !== "running") return turn;
    return this.transaction(async (db) => {
      const [conversation] = await rows(db, `
        SELECT active_request_id AS active, active_until <= UTC_TIMESTAMP(6) AS expired
        FROM xme_agent_conversation WHERE id = ? FOR UPDATE
      `, [turn.conversationId]);
      const [current] = await rows(db, `SELECT ${turnFields} FROM xme_agent_turn WHERE id = ? FOR UPDATE`, [turn.id]);
      if (current.status !== "running") return current;
      if (conversation.active !== turn.id || !conversation.expired) {
        throw new RequestError(409, "conversation_busy");
      }
      await this.recoverExpired(db, turn.conversationId, turn.id);
      return { ...turn, status: "interrupted", result: { code: "request_interrupted" } };
    });
  }

  async begin(subject, input, limits) {
    const id = randomUUID();
    const conversationId = input.conversationId ?? randomUUID();
    try {
      return await this.transaction(async (db) => {
        if (input.conversationId) {
          const [conversation] = await rows(db, `
            SELECT active_request_id AS active, active_until <= UTC_TIMESTAMP(6) AS expired
            FROM xme_agent_conversation WHERE id = ? AND tenant_id = ? AND customer_id = ? FOR UPDATE
          `, [conversationId, ...owner(subject)]);
          if (!conversation) throw new RequestError(404, "conversation_not_found");
          if (conversation.active) {
            if (!conversation.expired) throw new RequestError(409, "conversation_busy");
            await this.recoverExpired(db, conversationId, conversation.active);
          }
        } else {
          await rows(db, `
            INSERT INTO xme_agent_conversation(id, tenant_id, customer_id, title, updated_at)
            VALUES (?, ?, ?, ?, UTC_TIMESTAMP(6))
          `, [conversationId, ...owner(subject), [...input.message].slice(0, 60).join("")]);
        }
        await this.checkRate(db, subject, limits);
        await rows(db, `
          INSERT INTO xme_agent_turn(id, conversation_id, tenant_id, customer_id, client_message_id, question, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, 'running', UTC_TIMESTAMP(6))
        `, [id, conversationId, ...owner(subject), input.clientMessageId, input.message]);
        await rows(db, `
          UPDATE xme_agent_conversation SET active_request_id = ?,
          active_until = TIMESTAMPADD(SECOND, 120, UTC_TIMESTAMP(6)), updated_at = UTC_TIMESTAMP(6) WHERE id = ?
        `, [id, conversationId]);
        return { id, conversationId, question: input.message, status: "running" };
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
      INSERT INTO xme_agent_rate VALUES (?, ?, 0, 0, 0, 0)
      ON DUPLICATE KEY UPDATE tenant_id = tenant_id
    `, owner(subject));
    const [rate] = await rows(db, `
      SELECT minute_bucket, minute_count, day_bucket, day_count,
             FLOOR(UNIX_TIMESTAMP() / 60) AS minute_now, FLOOR(UNIX_TIMESTAMP() / 86400) AS day_now
      FROM xme_agent_rate WHERE tenant_id = ? AND customer_id = ? FOR UPDATE
    `, owner(subject));
    const minute = Number(rate.minute_now);
    const day = Number(rate.day_now);
    const minuteCount = Number(rate.minute_bucket) === minute ? rate.minute_count : 0;
    const dayCount = Number(rate.day_bucket) === day ? rate.day_count : 0;
    if (minuteCount >= perMinute || dayCount >= perDay) throw new RequestError(429, "agent_rate_limited");
    await rows(db, `
      UPDATE xme_agent_rate SET minute_bucket = ?, minute_count = ?, day_bucket = ?, day_count = ?
      WHERE tenant_id = ? AND customer_id = ?
    `, [minute, minuteCount + 1, day, dayCount + 1, ...owner(subject)]);
  }

  async piSession(conversationId) {
    const [session] = await rows(this.pool, "SELECT entries FROM xme_agent_pi_session WHERE conversation_id = ?", [conversationId]);
    return session?.entries;
  }

  async finish(turn, status, result, sessionEntries) {
    return this.transaction(async (db) => {
      const [conversation] = await rows(db, `
        SELECT active_request_id AS active FROM xme_agent_conversation WHERE id = ? FOR UPDATE
      `, [turn.conversationId]);
      if (conversation.active !== turn.id) return false;
      await rows(db, `UPDATE xme_agent_turn SET status = ?, result = ? WHERE id = ?`, [status, JSON.stringify(result), turn.id]);
      if (sessionEntries) {
        const snapshot = JSON.stringify(sessionEntries);
        await rows(db, `
          INSERT INTO xme_agent_pi_session(conversation_id, entries) VALUES (?, ?)
          ON DUPLICATE KEY UPDATE entries = ?
        `, [turn.conversationId, snapshot, snapshot]);
      }
      await rows(db, `
        UPDATE xme_agent_conversation SET active_request_id = NULL, active_until = NULL,
        updated_at = UTC_TIMESTAMP(6) WHERE id = ?
      `, [turn.conversationId]);
      return true;
    });
  }

  list(subject) {
    return rows(this.pool, `
      SELECT id, title FROM xme_agent_conversation WHERE tenant_id = ? AND customer_id = ?
      ORDER BY updated_at DESC, id DESC LIMIT 100
    `, owner(subject));
  }

  async history(subject, conversationId) {
    const [conversation] = await rows(this.pool, `
      SELECT id FROM xme_agent_conversation WHERE id = ? AND tenant_id = ? AND customer_id = ?
    `, [conversationId, ...owner(subject)]);
    if (!conversation) throw new RequestError(404, "conversation_not_found");
    const history = await rows(this.pool, `
      SELECT ${turnFields} FROM xme_agent_turn WHERE conversation_id = ?
      ORDER BY created_at DESC, id DESC LIMIT 100
    `, [conversationId]);
    return history.reverse();
  }

  newAttempt({ id, requestId, tenantId, periodId, stage, modelId }) {
    return rows(this.pool, `
      INSERT INTO xme_agent_model_attempt(id, request_id, tenant_id, period_id, stage, model_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(6))
    `, [id, requestId, tenantId, periodId, stage, modelId]);
  }

  recordGeneration(id, generationId) {
    return rows(this.pool, "UPDATE xme_agent_model_attempt SET generation_id = ? WHERE id = ? AND generation_id IS NULL",
      [generationId, id]);
  }

  recordReceipt(id, { outcome, inputTokens, outputTokens, amountUsd }) {
    return rows(this.pool, `
      UPDATE xme_agent_model_attempt
      SET outcome = IF(outcome = 'in_progress', ?, outcome),
          input_tokens = COALESCE(?, input_tokens), output_tokens = COALESCE(?, output_tokens),
          amount_usd = COALESCE(amount_usd, ?)
      WHERE id = ?
    `, [outcome, inputTokens, outputTokens, amountUsd, id]);
  }

  pendingAttempts() {
    return rows(this.pool, `
      SELECT id, request_id AS requestId, tenant_id AS tenantId, period_id AS periodId, stage,
             model_id AS modelId, generation_id AS generationId, input_tokens AS inputTokens,
             output_tokens AS outputTokens, CAST(amount_usd AS CHAR) AS amountUsd
      FROM xme_agent_model_attempt
      WHERE charged_at IS NULL AND (amount_usd IS NOT NULL OR
          (generation_id IS NOT NULL AND created_at < TIMESTAMPADD(SECOND, -120, UTC_TIMESTAMP(6))))
      ORDER BY created_at, id
    `);
  }

  charged(id) {
    return rows(this.pool, `
      UPDATE xme_agent_model_attempt SET charged_at = COALESCE(charged_at, UTC_TIMESTAMP(6)) WHERE id = ?
    `, [id]);
  }
}
