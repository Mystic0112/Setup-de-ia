# API do muse-bridge

Base local: `http://127.0.0.1:8791`.

Cabeçalhos: `Authorization: Bearer <chave>` em tudo, menos `/v1/health` e `/v1/bootstrap`. Corpo em JSON UTF-8. Datas em ISO 8601 UTC.

| Rota | Sucesso |
|---|---|
| `GET /v1/health` | 200 `{"ok":true}` |
| `GET /v1/bootstrap` | 200, pacote de conexão: `ready`, `missing` (o que falta), `key_configured`, `worker_waiting` e o conteúdo de `~/.muse-bridge/bootstrap.json`, se existir |
| `GET /v1/capabilities` | 200, limites, garantias e estado da sessão-ponte (`worker.state`) |
| `GET /v1/sessions` | 200, só as sessões liberadas |
| `POST /v1/sessions/{session_id}/messages` | 202 criada; 200 com `duplicate: true` se repetida |
| `GET /v1/messages/{message_id}` | 200, estado e resposta |
| `GET /v1/sessions/{session_id}/events?after={cursor}` | 200, até 100 eventos e `next_cursor` |
| `POST /v1/messages/{message_id}/cancel` | 200, a mensagem no estado atual |

## Sessões

```json
{"sessions":[{"session_id":"00000000-0000-4000-8000-000000000000","name":"Teste descartável da ponte Muse","project":"teste","permission_profile":"read_only","status":"sleeping","started_at":null}]}
```

`status`: `idle`, `busy` ou `sleeping`. O Desktop descarrega sessões ociosas; uma sessão `sleeping` aceita mensagens e acorda ao recebê-las. Uma sessão apagada no Desktop também aparece como `sleeping`, e o envio falha na entrega.

`worker.state` em `capabilities`: `idle` (esperando a fila), `working` (vista há menos de 2 min), `stalled` (uma entrega parada há mais de 1 min) ou `offline`.

## Envio

| Campo | Regra |
|---|---|
| `message_id` | obrigatório, 8 a 100 caracteres `A-Za-z0-9._-` |
| `correlation_id` | obrigatório, mesma regra |
| `text` | obrigatório, até 8000 caracteres |
| `permission_profile` | `read_only` (padrão) ou `dev`, este só em sessão liberada para `dev` |
| `timeout_seconds` | 10 a 1800, padrão 300 |
| `if_busy` | `queue` (padrão) ou `reject` |

Outros campos são ignorados, inclusive `max_turns`, `type` e `from`.

```json
{"message_id":"e2e-ping-0002","correlation_id":"e2e-conversa-0002","text":"ping","permission_profile":"read_only","timeout_seconds":900}
```

Resposta do envio, da consulta e do cancelamento. `duplicate` só vem no envio.

```json
{"message_id":"e2e-ping-0002","session_id":"00000000-0000-4000-8000-000000000000","correlation_id":"e2e-conversa-0002","from":"muse","status":"completed","reply_from":"claude","reply_text":"pong","created_at":"2026-12-22T05:09:32.317Z","updated_at":"2026-12-22T05:10:24.744Z","deadline":"2026-12-22T05:24:32.317Z","error":null}
```

## Estados

| Estado | Significado |
|---|---|
| `queued` | na fila da ponte |
| `dispatching` | retirada pela sessão-ponte |
| `delivered` | aceita pelo Desktop; se a sessão alvo estiver ocupada, ainda espera lá |
| `needs_input` | retida, aguardando aprovação do dono |
| `completed` | final, com `reply_text` |
| `failed` | final, com `error` |
| `cancelled` | final |

Não há estado "trabalhando": use `delivered` junto com o `status` da sessão.

## Eventos

```json
{"events":[
 {"cursor":4,"message_id":"e2e-ping-0002","type":"queued","at":"2026-12-22T05:09:32.317Z","detail":null},
 {"cursor":5,"message_id":"e2e-ping-0002","type":"dispatching","at":"2026-12-22T05:09:32.574Z","detail":null},
 {"cursor":6,"message_id":"e2e-ping-0002","type":"delivered","at":"2026-12-22T05:09:44.455Z","detail":null},
 {"cursor":7,"message_id":"e2e-ping-0002","type":"completed","at":"2026-12-22T05:10:24.744Z","detail":"4 caracteres"}],
 "next_cursor":7}
```

`type` é um estado ou `ignored_update` (atualização tardia, descartada). `detail` traz o tamanho da resposta ou o código do erro. Comece com `after=0` e passe o `next_cursor` recebido. Cursores crescem sempre, mas podem pular números.

## Regras

- **Idempotência:** mesmo `message_id` e mesmo conteúdo devolvem a mensagem original, sem nova entrega, mesmo já terminada. Conteúdo diferente dá `message_id_conflict`.
- **Prazo:** conta desde a criação, incluindo o tempo na fila. Vencido, vira `failed` com `timeout`.
- **Cancelamento:** vale em qualquer estado não final. Resposta que chegar depois é descartada. Em estado final, não muda nada.
- **Limites:** 20 mensagens abertas, 20 por minuto, 20 por `correlation_id` por hora, uma em andamento por sessão.

## Erros HTTP

Formato: `{"error":{"code":"session_busy","message":"A sessão está ocupada."}}`

| HTTP | Códigos |
|---|---|
| 400 | `invalid_request`, `invalid_json` |
| 401 | `unauthorized` |
| 403 | `profile_not_allowed` |
| 404 | `session_not_found` (inexistente ou não liberada), `message_not_found`, `not_found` |
| 409 | `session_busy`, `message_id_conflict` |
| 413 | `text_too_long`, `body_too_large` (64 KB) |
| 429 | `rate_limited`, `conversation_limit`, `queue_full` |
| 500 | `internal_error` |

Em `error` da mensagem: `timeout`, `message_held`, `message_refused`, `session_offline`, `session_not_allowed`, `delivery_failed`, `delivery_unknown` (a sessão-ponte caiu durante a entrega; pode ter saído ou não).
