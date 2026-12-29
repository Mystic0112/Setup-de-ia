import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { BridgeError, LIMITS } from './store.mjs';

const MAX_TEXT = 8000;
const MAX_BODY = 64 * 1024;
const ID = /^[A-Za-z0-9._-]{8,100}$/;
const iso = (ms) => (ms === null ? null : new Date(ms).toISOString());

export const sha256 = (s) => createHash('sha256').update(s).digest('hex');

export function publicMessage(m) {
  return {
    message_id: m.message_id, session_id: m.session_id, correlation_id: m.correlation_id,
    from: m.sender, status: m.status,
    reply_from: m.reply_text === null ? null : 'claude', reply_text: m.reply_text,
    created_at: iso(m.created_at), updated_at: iso(m.updated_at), deadline: iso(m.deadline),
    error: m.error_code ? { code: m.error_code, message: m.error_message } : null,
  };
}

// listSessions: sessões carregadas; allowlist: [{session_id, desktop_id, name, project}]; keyHash: sha256 da chave atual (ou null).
export function createBridge({ store, listSessions, allowlist, keyHash, bootstrap = {} }) {
  const authorized = (req) => {
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    const expected = keyHash();
    if (!token || !expected) return false;
    return timingSafeEqual(Buffer.from(sha256(token), 'hex'), Buffer.from(expected, 'hex'));
  };

  const requireAllowed = (id) => {
    if (!allowlist().some((a) => a.session_id === id)) {
      throw new BridgeError(404, 'session_not_found', 'Sessão inexistente ou não liberada pelo dono.');
    }
  };

  const visibleSessions = async () => {
    const live = await listSessions();
    // O Desktop descarrega sessões ociosas; elas continuam alcançáveis e aparecem como "sleeping".
    return allowlist().map((a) => {
      const s = live.find((x) => x.sessionId === a.session_id);
      return {
        session_id: a.session_id, name: s?.name ?? a.name, project: a.project,
        permission_profile: a.profile ?? 'read_only', status: s?.status ?? 'sleeping', started_at: iso(s?.startedAt ?? null),
      };
    });
  };

  async function postMessage(sessionId, req) {
    requireAllowed(sessionId);
    const body = await readJson(req);
    const maxProfile = allowlist().find((a) => a.session_id === sessionId)?.profile ?? 'read_only';
    const input = validate(sessionId, body, maxProfile);
    const duplicate = store.findDuplicate(input);
    if (duplicate) return [200, { ...publicMessage(duplicate), duplicate: true }];

    if (body.if_busy === 'reject') {
      const session = (await visibleSessions()).find((s) => s.session_id === sessionId);
      if (session?.status === 'busy') throw new BridgeError(409, 'session_busy', 'A sessão está ocupada.');
      // Dois envios iguais podem ter passado juntos pelo await acima.
      const raced = store.findDuplicate(input);
      if (raced) return [200, { ...publicMessage(raced), duplicate: true }];
    }
    return [202, { ...publicMessage(store.enqueue(input)), duplicate: false }];
  }

  async function route(req) {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '');
    const key = `${req.method} ${path}`;
    if (key === 'GET /v1/health') return [200, { ok: true }];
    // Sem chave, como o health: só dados de conexão, nada de segredo nem de atividade.
    if (key === 'GET /v1/bootstrap') {
      const { state } = store.workerState();
      const missing = [];
      if (!bootstrap.base_url) missing.push('Acesso HTTPS pelo Tailscale ainda não configurado.');
      if (!['idle', 'working'].includes(state)) missing.push(`Sessão-ponte fora de operação (${state}).`);
      if (!allowlist().some((a) => a.session_id === bootstrap.test_session_id)) missing.push('Sessão de teste não liberada.');
      return [200, {
        ready: missing.length === 0, missing, key_configured: keyHash() !== null,
        worker_waiting: state === 'idle', ...bootstrap,
      }];
    }
    if (!authorized(req)) throw new BridgeError(401, 'unauthorized', 'Chave ausente ou inválida.');

    if (key === 'GET /v1/capabilities') {
      const worker = store.workerState();
      return [200, {
        version: '0.1.0',
        permission_profiles: ['read_only', 'dev'],
        limits: {
          max_text_chars: MAX_TEXT, timeout_seconds: { min: 10, default: 300, max: 1800 },
          max_open_messages: LIMITS.maxOpen, per_minute: LIMITS.perMinute,
          per_correlation_hour: LIMITS.perCorrelationHour,
        },
        worker: { state: worker.state, last_seen: iso(worker.last_seen) },
        enforcement: {
          permission_profile: 'advisory', max_turns: 'not_enforced', cancel_interrupts_target: false,
        },
      }];
    }
    if (key === 'GET /v1/sessions') {
      return [200, { sessions: await visibleSessions() }];
    }

    let m;
    if ((m = /^\/v1\/sessions\/([^/]+)\/messages$/.exec(path)) && req.method === 'POST') {
      return postMessage(m[1], req);
    }
    if ((m = /^\/v1\/sessions\/([^/]+)\/events$/.exec(path)) && req.method === 'GET') {
      requireAllowed(m[1]);
      const after = Number(url.searchParams.get('after') ?? 0);
      if (!Number.isSafeInteger(after) || after < 0) {
        throw new BridgeError(400, 'invalid_request', 'after deve ser um inteiro >= 0.');
      }
      const events = store.events(m[1], after);
      return [200, {
        events: events.map((e) => ({
          cursor: e.seq, message_id: e.message_id, type: e.type, at: iso(e.at), detail: e.detail,
        })),
        next_cursor: events.at(-1)?.seq ?? after,
      }];
    }
    if ((m = /^\/v1\/messages\/([^/]+)$/.exec(path)) && req.method === 'GET') {
      return [200, publicMessage(store.get(m[1]))];
    }
    if ((m = /^\/v1\/messages\/([^/]+)\/cancel$/.exec(path)) && req.method === 'POST') {
      return [200, publicMessage(store.cancel(m[1]))];
    }
    throw new BridgeError(404, 'not_found', 'Rota inexistente.');
  }

  return createServer(async (req, res) => {
    let status, body;
    try {
      [status, body] = await route(req);
    } catch (e) {
      const known = e instanceof BridgeError;
      if (!known) console.error('erro interno:', e.message);
      status = known ? e.http : 500;
      body = { error: { code: known ? e.code : 'internal_error', message: known ? e.message : 'Erro interno.' } };
    }
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  });
}

function validate(sessionId, b, maxProfile) {
  const bad = (msg) => { throw new BridgeError(400, 'invalid_request', msg); };
  if (b === null || typeof b !== 'object' || Array.isArray(b)) bad('O corpo deve ser um objeto JSON.');
  if (typeof b.message_id !== 'string' || !ID.test(b.message_id)) bad('message_id inválido.');
  if (typeof b.correlation_id !== 'string' || !ID.test(b.correlation_id)) bad('correlation_id inválido.');
  if (typeof b.text !== 'string' || !b.text.trim()) bad('text é obrigatório.');
  if (b.text.length > MAX_TEXT) throw new BridgeError(413, 'text_too_long', `Máximo de ${MAX_TEXT} caracteres.`);
  const profile = b.permission_profile ?? 'read_only';
  if (profile !== 'read_only' && !(profile === 'dev' && maxProfile === 'dev')) {
    throw new BridgeError(403, 'profile_not_allowed', `Esta sessão aceita no máximo ${maxProfile}.`);
  }
  const timeout = b.timeout_seconds ?? 300;
  if (!Number.isInteger(timeout) || timeout < 10 || timeout > 1800) bad('timeout_seconds deve ficar entre 10 e 1800.');
  if (![undefined, 'queue', 'reject'].includes(b.if_busy)) bad('if_busy deve ser queue ou reject.');
  return {
    session_id: sessionId, message_id: b.message_id, correlation_id: b.correlation_id,
    text: b.text, permission_profile: profile, timeout_seconds: timeout,
  };
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new BridgeError(413, 'body_too_large', 'Corpo grande demais.');
    chunks.push(c);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new BridgeError(400, 'invalid_json', 'JSON inválido.');
  }
}
