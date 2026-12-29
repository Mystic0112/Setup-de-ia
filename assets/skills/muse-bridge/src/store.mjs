// Fila e log de eventos. Servidor e sessão-ponte abrem o mesmo arquivo SQLite (WAL).
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

export const TERMINAL = ['completed', 'failed', 'cancelled'];
export const LIMITS = { perMinute: 20, perCorrelationHour: 20, maxOpen: 20 };
const IN_FLIGHT = "('dispatching','delivered','needs_input')";

export class BridgeError extends Error {
  constructor(http, code, message) {
    super(message);
    this.http = http;
    this.code = code;
  }
}

export function openStore(path, { now = Date.now, limits = {} } = {}) {
  const lim = { ...LIMITS, ...limits };
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS messages (
      message_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, correlation_id TEXT NOT NULL,
      sender TEXT NOT NULL, text TEXT NOT NULL, body_hash TEXT NOT NULL,
      permission_profile TEXT NOT NULL, status TEXT NOT NULL, reply_text TEXT,
      error_code TEXT, error_message TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deadline INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS messages_status ON messages(status, created_at);
    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, message_id TEXT NOT NULL,
      type TEXT NOT NULL, at INTEGER NOT NULL, detail TEXT);
    CREATE INDEX IF NOT EXISTS events_session ON events(session_id, seq);
    CREATE TABLE IF NOT EXISTS worker (
      id INTEGER PRIMARY KEY CHECK (id = 1), owner TEXT NOT NULL, last_seen INTEGER NOT NULL);
  `);

  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  };
  const row = (id) => db.prepare('SELECT * FROM messages WHERE message_id = ?').get(id);
  const event = (m, type, detail = null) =>
    db.prepare('INSERT INTO events (session_id, message_id, type, at, detail) VALUES (?,?,?,?,?)')
      .run(m.session_id, m.message_id, type, now(), detail);

  const setStatus = (m, status, { reply = null, code = null, message = null } = {}) => {
    db.prepare(`UPDATE messages SET status=?, reply_text=?, error_code=?, error_message=?, updated_at=?
                WHERE message_id=?`).run(status, reply, code, message, now(), m.message_id);
    event(m, status, code ?? (reply === null ? null : `${reply.length} caracteres`));
  };

  // Prazos são aplicados a cada acesso, então valem também após reinício.
  const expire = () => {
    const late = db.prepare(`SELECT * FROM messages
      WHERE status NOT IN ('completed','failed','cancelled') AND deadline <= ?`).all(now());
    for (const m of late) {
      setStatus(m, 'failed', { code: 'timeout', message: `Prazo esgotado no estado "${m.status}".` });
    }
  };

  const mustGet = (id) => {
    const m = row(id);
    if (!m) throw new BridgeError(404, 'message_not_found', 'Mensagem inexistente.');
    return m;
  };

  return {
    close: () => db.close(),

    // Repetição do mesmo envio devolve a mensagem original, sem recriar.
    findDuplicate(input) {
      const existing = row(input.message_id);
      if (!existing) return null;
      if (existing.body_hash !== hashBody(input)) {
        throw new BridgeError(409, 'message_id_conflict', 'message_id já usado com outro conteúdo.');
      }
      return tx(() => { expire(); return row(input.message_id); });
    },

    enqueue(input) {
      return tx(() => {
        expire();
        const t = now();
        const count = (sql, ...args) => db.prepare(sql).get(...args).n;
        if (count("SELECT count(*) n FROM messages WHERE status NOT IN ('completed','failed','cancelled')") >= lim.maxOpen) {
          throw new BridgeError(429, 'queue_full', 'Fila cheia.');
        }
        if (count('SELECT count(*) n FROM messages WHERE created_at > ?', t - 60_000) >= lim.perMinute) {
          throw new BridgeError(429, 'rate_limited', 'Muitas mensagens por minuto.');
        }
        if (count('SELECT count(*) n FROM messages WHERE correlation_id = ? AND created_at > ?',
          input.correlation_id, t - 3_600_000) >= lim.perCorrelationHour) {
          throw new BridgeError(429, 'conversation_limit', 'Limite de mensagens desta conversa por hora.');
        }
        db.prepare(`INSERT INTO messages (message_id, session_id, correlation_id, sender, text, body_hash,
          permission_profile, status, created_at, updated_at, deadline) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
          .run(input.message_id, input.session_id, input.correlation_id, 'muse', input.text, hashBody(input),
            input.permission_profile, 'queued', t, t, t + input.timeout_seconds * 1000);
        const m = row(input.message_id);
        event(m, 'queued');
        return m;
      });
    },

    get: (id) => tx(() => { expire(); return mustGet(id); }),

    events(sessionId, after, limit = 100) {
      return tx(() => {
        expire();
        return db.prepare('SELECT * FROM events WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?')
          .all(sessionId, after, limit);
      });
    },

    cancel(id) {
      return tx(() => {
        expire();
        const m = mustGet(id);
        if (!TERMINAL.includes(m.status)) setStatus(m, 'cancelled');
        return row(id);
      });
    },

    // No máximo uma mensagem em andamento por sessão, e só para a espera mais recente da sessão-ponte.
    claim(owner) {
      return tx(() => {
        expire();
        if (owner !== undefined && db.prepare('SELECT owner FROM worker WHERE id = 1').get()?.owner !== owner) {
          return { superseded: true };
        }
        const m = db.prepare(`SELECT * FROM messages q WHERE status = 'queued' AND NOT EXISTS (
            SELECT 1 FROM messages f WHERE f.session_id = q.session_id AND f.status IN ${IN_FLIGHT})
          ORDER BY created_at, rowid LIMIT 1`).get();
        if (!m) return null;
        setStatus(m, 'dispatching');
        return row(m.message_id);
      });
    },

    // Transições feitas pela sessão-ponte. Resposta tardia fica registrada, mas não muda o estado final.
    advance(id, status, fields) {
      return tx(() => {
        expire();
        const m = mustGet(id);
        if (TERMINAL.includes(m.status) || m.status === 'queued') {
          event(m, 'ignored_update', `${m.status} -> ${status}`);
          return { applied: false, message: m };
        }
        setStatus(m, status, fields);
        return { applied: true, message: row(id) };
      });
    },

    // Uma espera nova assume o lugar da anterior; a antiga se encerra.
    takeOver(owner) {
      db.prepare(`INSERT INTO worker VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, last_seen = excluded.last_seen`).run(owner, now());
    },
    heartbeat(owner) {
      db.prepare('UPDATE worker SET last_seen = ? WHERE id = 1 AND owner = ?').run(now(), owner);
    },

    // Após queda no meio de uma entrega não dá para saber se ela saiu; reenviar poderia duplicar.
    recover() {
      return tx(() => {
        expire();
        const lost = db.prepare("SELECT * FROM messages WHERE status = 'dispatching'").all();
        for (const m of lost) {
          setStatus(m, 'failed', { code: 'delivery_unknown', message: 'A sessão-ponte caiu durante a entrega.' });
        }
        return lost.length;
      });
    },

    workerState() {
      const seen = db.prepare('SELECT last_seen FROM worker WHERE id = 1').get()?.last_seen ?? null;
      const stuck = db.prepare("SELECT 1 FROM messages WHERE status = 'dispatching' AND updated_at < ?").get(now() - 60_000);
      const age = seen === null ? Infinity : now() - seen;
      const state = stuck ? 'stalled' : age < 5000 ? 'idle' : age < 120_000 ? 'working' : 'offline';
      return { state, last_seen: seen };
    },
  };
}

function hashBody(i) {
  return createHash('sha256')
    .update(JSON.stringify([i.session_id, i.correlation_id, i.text, i.permission_profile, i.timeout_seconds]))
    .digest('hex');
}
