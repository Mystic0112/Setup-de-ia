import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store.mjs';
import { createBridge, sha256 } from '../src/server.mjs';

const S1 = 'sessao-liberada-1';
const S2 = 'sessao-liberada-2';

async function setup(t, { limits, sessions } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'muse-bridge-'));
  const file = join(dir, 'b.db');
  const clock = { t: Date.now() };
  const opts = { now: () => clock.t, limits };
  const live = sessions ?? [
    { sessionId: S1, name: 'A', cwd: 'C:\\x\\proj', status: 'idle', startedAt: 1, pid: 1 },
    { sessionId: S2, name: 'B', cwd: 'C:\\x\\proj2', status: 'busy', startedAt: 1, pid: 2 },
    { sessionId: 'sessao-privada', name: 'P', cwd: 'C:\\x\\segredo', status: 'idle', startedAt: 1, pid: 3 },
  ];
  const store = openStore(file, opts);
  const server = createBridge({
    store, listSessions: async () => live, allowlist: () => [[S1, 'proj'], [S2, 'proj2', 'dev'], ['sessao-dormindo', 'proj3']]
      .map(([session_id, project, profile]) => ({ session_id, project, profile, name: 'salvo', desktop_id: 'local_x' })), keyHash: () => sha256('k'),
    bootstrap: { base_url: 'https://x/v1', test_session_id: S1 },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => { server.close(r); server.closeAllConnections(); });
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const call = async (method, path, body, key = 'k') => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, headers: { authorization: `Bearer ${key}` }, body: body && JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const send = (id, extra = {}, session = S1) => call('POST', `/v1/sessions/${session}/messages`,
    { message_id: id, correlation_id: 'conversa-1', text: 'ping', ...extra });
  return { store, call, send, clock, file, opts };
}

test('exige chave, exceto em health', async (t) => {
  const { call } = await setup(t);
  assert.equal((await call('GET', '/v1/health', undefined, 'errada')).status, 200);
  const r = await call('GET', '/v1/sessions', undefined, 'errada');
  assert.equal(r.status, 401);
  assert.equal(r.body.error.code, 'unauthorized');
});

test('lista só sessões liberadas e sem caminho completo', async (t) => {
  const { call } = await setup(t);
  const { body } = await call('GET', '/v1/sessions');
  assert.deepEqual(body.sessions.map((s) => [s.session_id, s.project]), 
    [[S1, 'proj'], [S2, 'proj2'], ['sessao-dormindo', 'proj3']]);
  assert.deepEqual(body.sessions.map((s) => s.status), ['idle', 'busy', 'sleeping']);
});

test('sessão descarregada pelo Desktop aceita mensagem', async (t) => {
  const { store, send } = await setup(t);
  assert.equal((await send('mensagem-1', { if_busy: 'reject' }, 'sessao-dormindo')).status, 202);
  assert.equal(store.claim().message_id, 'mensagem-1');
});

test('ciclo completo, idempotência e eventos', async (t) => {
  const { store, call, send } = await setup(t);
  assert.equal((await send('mensagem-1')).status, 202);
  assert.equal(store.claim().message_id, 'mensagem-1');
  store.advance('mensagem-1', 'delivered');
  store.advance('mensagem-1', 'completed', { reply: 'pong' });
  const got = await call('GET', '/v1/messages/mensagem-1');
  assert.equal(got.body.status, 'completed');
  assert.equal(got.body.reply_text, 'pong');
  assert.deepEqual([got.body.from, got.body.reply_from], ['muse', 'claude']);

  const again = await send('mensagem-1');
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  assert.equal(store.claim(), null);
  assert.equal((await send('mensagem-1', { text: 'outro' })).body.error.code, 'message_id_conflict');

  const ev = (await call('GET', `/v1/sessions/${S1}/events?after=0`)).body;
  assert.deepEqual(ev.events.map((e) => e.type), ['queued', 'dispatching', 'delivered', 'completed']);
  assert.equal(ev.events.at(-1).detail, '4 caracteres');
  const rest = (await call('GET', `/v1/sessions/${S1}/events?after=${ev.next_cursor}`)).body;
  assert.deepEqual(rest, { events: [], next_cursor: ev.next_cursor });
});

test('envios iguais simultâneos criam uma só mensagem', async (t) => {
  const { store, send } = await setup(t);
  const rs = await Promise.all([1, 2, 3, 4].map(() => send('mensagem-1', { if_busy: 'reject' })));
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 200, 200, 202]);
  assert.ok(store.claim());
  assert.equal(store.claim(), null);
});

test('uma mensagem em andamento por sessão', async (t) => {
  const { store, send } = await setup(t);
  await send('mensagem-1');
  await send('mensagem-2');
  await send('mensagem-3', {}, S2);
  assert.equal(store.claim().message_id, 'mensagem-1');
  assert.equal(store.claim().message_id, 'mensagem-3');
  assert.equal(store.claim(), null);
  store.advance('mensagem-1', 'completed', { reply: 'ok' });
  assert.equal(store.claim().message_id, 'mensagem-2');
});

test('erros explícitos', async (t) => {
  const { send, call } = await setup(t);
  const code = async (p) => (await p).body.error.code;
  assert.equal(await code(send('mensagem-1', {}, 'sessao-privada')), 'session_not_found');
  assert.equal(await code(send('mensagem-1', { if_busy: 'reject' }, S2)), 'session_busy');
  assert.equal(await code(send('mensagem-1', { permission_profile: 'edit' })), 'profile_not_allowed');
  assert.equal(await code(send('mensagem-1', { text: 'x'.repeat(8001) })), 'text_too_long');
  assert.equal(await code(send('mensagem-1', { timeout_seconds: 9999 })), 'invalid_request');
  assert.equal(await code(call('GET', '/v1/messages/nao-existe')), 'message_not_found');
  assert.equal(await code(call('GET', '/v1/sessions/sessao-privada/events')), 'session_not_found');
});

test('timeout e cancelamento ignoram resposta tardia', async (t) => {
  const { store, call, send, clock } = await setup(t);
  await send('mensagem-1', { timeout_seconds: 10 });
  store.claim();
  clock.t += 10_000;
  assert.equal((await call('GET', '/v1/messages/mensagem-1')).body.error.code, 'timeout');
  assert.equal(store.advance('mensagem-1', 'completed', { reply: 'tarde' }).applied, false);

  await send('mensagem-2');
  store.claim();
  assert.equal((await call('POST', '/v1/messages/mensagem-2/cancel')).body.status, 'cancelled');
  assert.equal(store.advance('mensagem-2', 'completed', { reply: 'tarde' }).applied, false);
  assert.equal((await call('GET', '/v1/messages/mensagem-2')).body.reply_text, null);
});

test('limites por minuto e por conversa', async (t) => {
  const { send, clock } = await setup(t, { limits: { perMinute: 2, perCorrelationHour: 3 } });
  await send('mensagem-1');
  await send('mensagem-2');
  assert.equal((await send('mensagem-3')).body.error.code, 'rate_limited');
  clock.t += 61_000;
  assert.equal((await send('mensagem-3')).status, 202);
  assert.equal((await send('mensagem-4')).body.error.code, 'conversation_limit');
});

test('fila máxima libera vaga quando uma mensagem termina', async (t) => {
  const { send, call } = await setup(t, { limits: { maxOpen: 1 } });
  await send('mensagem-1');
  assert.equal((await send('mensagem-2')).body.error.code, 'queue_full');
  assert.equal((await send('mensagem-1')).body.duplicate, true);
  await call('POST', '/v1/messages/mensagem-1/cancel');
  assert.equal((await send('mensagem-2')).status, 202);
});

test('espera nova substitui a antiga', async (t) => {
  const { store, send } = await setup(t);
  store.takeOver('a');
  store.takeOver('b');
  await send('mensagem-1');
  assert.deepEqual(store.claim('a'), { superseded: true });
  assert.equal(store.claim('b').message_id, 'mensagem-1');
});

test('queda durante a entrega não reenvia, e o resto da fila segue', async (t) => {
  const { store, send } = await setup(t);
  await send('mensagem-1');
  await send('mensagem-2');
  await send('mensagem-3', {}, S2);
  store.claim();
  store.claim();
  store.advance('mensagem-3', 'delivered');
  assert.equal(store.recover(), 1);
  assert.equal(store.get('mensagem-1').error_code, 'delivery_unknown');
  assert.equal(store.get('mensagem-3').status, 'delivered');
  assert.equal(store.claim().message_id, 'mensagem-2');
});

test('estado da sessão-ponte', async (t) => {
  const { store, send, clock } = await setup(t);
  const state = () => store.workerState().state;
  assert.equal(state(), 'offline');
  store.takeOver('a');
  assert.equal(state(), 'idle');
  clock.t += 10_000;
  assert.equal(state(), 'working');
  await send('mensagem-1');
  store.claim('a');
  clock.t += 61_000;
  assert.equal(state(), 'stalled');
  store.recover();
  clock.t += 60_000;
  assert.equal(state(), 'offline');
});

test('bootstrap sem chave diz o que falta e não vaza chave', async (t) => {
  const { store, call } = await setup(t);
  const get = () => call('GET', '/v1/bootstrap', undefined, 'errada');
  const before = await get();
  assert.equal(before.status, 200);
  assert.equal(before.body.ready, false);
  assert.equal(before.body.missing.length, 1);
  store.takeOver('a');
  const { body } = await get();
  assert.deepEqual([body.ready, body.missing, body.worker_waiting, body.key_configured], [true, [], true, true]);
  assert.ok(!JSON.stringify(body).includes(sha256('k')));
});

test('perfil dev só na sessão liberada para dev', async (t) => {
  const { store, send, call } = await setup(t);
  const dev = { permission_profile: 'dev' };
  assert.equal((await send('mensagem-1', dev)).body.error.code, 'profile_not_allowed');
  assert.equal((await send('mensagem-1', dev, 'sessao-dormindo')).body.error.code, 'profile_not_allowed');
  assert.equal((await send('mensagem-1', dev, S2)).status, 202);
  assert.equal(store.claim().permission_profile, 'dev');
  const { body } = await call('GET', '/v1/sessions');
  assert.deepEqual(body.sessions.map((s) => s.permission_profile), ['read_only', 'dev', 'read_only']);
});

test('estado sobrevive à reabertura do banco', async (t) => {
  const { store, send, file, opts } = await setup(t);
  await send('mensagem-1');
  store.claim();
  store.advance('mensagem-1', 'completed', { reply: 'pong' });
  const again = openStore(file, opts);
  assert.equal(again.get('mensagem-1').reply_text, 'pong');
  assert.equal(again.events(S1, 0).length, 3);
  again.close();
});
