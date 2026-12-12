import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { Webhook } from 'standardwebhooks'
import { readConfig } from '../src/config.js'
import { eventName } from '../src/core.js'
import { buildRoom } from '../src/http.js'
import { signedRequest } from '../src/wake.js'
import { generateHybridIdentity, generateIdentity } from 'age-encryption'
import { openSettings, sealSettings } from '../src/protection.js'

const secret = 'whsec_' + randomBytes(32).toString('base64')
const plain = { 'content-type': 'application/json' }
const fakeOrigin = 'https://panel.example.test'
const originMcp = 'https://mcp.example.test'
const password = randomBytes(32).toString('hex')
const token = randomBytes(32).toString('hex')

async function fixture(t, { dependencies = {}, config: overrides = {}, live = false } = {}) {
  const parent = await realpath(tmpdir())
  const directory = await mkdtemp(join(parent, 'agora-sala-test-'))
  const config = {
    ...readConfig({
      SALA_MODE: live ? 'live' : 'demo', SALA_PANEL_PORT: '0', SALA_MCP_PORT: '0', SALA_DATA_DIR: directory,
      ...(live ? {
        SALA_PANEL_ORIGIN: fakeOrigin, SALA_MCP_ORIGIN: originMcp,
        SALA_ADMIN_PASSWORD: password, SALA_TOKEN_DUET: token, SALA_DATA_KEY: randomBytes(32).toString('hex'),
      } : {}),
    }),
    ...overrides,
  }
  const services = []
  async function open() {
    const service = buildRoom(config, { seed: false, worker: false, ...dependencies })
    services.push(service)
    const { panelPort, mcpPort } = await service.start()
    const panel = `http://127.0.0.1:${panelPort}`
    const gateway = `http://127.0.0.1:${mcpPort}`
    return { ...service, panel, gateway, config }
  }
  t.after(async () => {
    for (const service of services) await service.stop()
    const actual = await realpath(directory)
    if (dirname(actual) === parent) await rm(actual, { recursive: true, force: true })
  })
  return { ...await open(), reopen: open }
}

async function panelPost(room, path, item, headers = {}) {
  const response = await fetch(room.panel + path, { method: 'POST', headers: { ...plain, ...headers }, body: JSON.stringify(item) })
  return { response, payload: await response.json() }
}

async function mcp(room, agent, method, params, credential = room.config.tokens[agent]) {
  const response = await fetch(room.gateway + '/mcp/' + agent, {
    method: 'POST', headers: { ...plain, authorization: 'Bearer ' + credential },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params }),
  })
  return { response, payload: await response.json() }
}

async function call(room, agent, name, args) {
  const { payload } = await mcp(room, agent, 'tools/call', { name, arguments: args })
  assert.ok(payload.result, JSON.stringify(payload))
  const result = payload.result
  return result.isError ? result : JSON.parse(result.content[0].text)
}

function subscribe(room) {
  return mcp(room, 'dot', 'events/subscribe', {
    name: eventName, arguments: {}, delivery: { mode: 'webhook', url: 'https://chatgpt.com/mock', secret },
  })
}

const newTask = { action: 'create', owner: 'muse', reviewer: 'dot', objective: 'Objetivo privado 781',
  criteria: 'Criterio privado 341', requestId: 'encargo-1' }
const operate = (room, input) => panelPost(room, '/api/tasks', input, { origin: room.panel })
const turn = (room, actor, task, body, request = 'turn-' + task.turn) =>
  call(room, actor, 'room_post_message', { reply_to: task.turn, body, request_id: request })

test('encargos privados, reinicio, revisión independiente y cierre exclusivo del operador', async t => {
  const first = await fixture(t)
  assert.equal((await panelPost(first, '/api/tasks', newTask)).response.status, 403)
  const { payload: task } = await operate(first, newTask)
  assert.equal(task.status, 'work')
  assert.equal(task.id, (await operate(first, newTask)).payload.id)
  assert.equal(first.store.history().messages.length, 1)
  const inbox = await call(first, 'muse', 'room_list_inbox', {})
  assert.equal(inbox.messages[0].task.active, true)
  assert.equal(inbox.messages[0].task.criteria, newTask.criteria)
  assert.equal(first.store.inbox('dot').length, 0)
  await call(first, 'muse', 'room_ack_message', { message_id: task.turn })
  assert.equal(first.store.tasks.detail(task.id).status, 'work')
  const reply = await turn(first, 'muse', task, '/entregar Resultado confidencial 823')
  assert.equal(reply.task.status, 'review')
  assert.deepEqual(reply.deliveries.map(row => row.agent), ['dot'])
  assert.equal((await turn(first, 'muse', task, '/entregar Resultado confidencial 823')).id, reply.id)
  assert.equal((await turn(first, 'muse', task, '/entregar Otro texto')).isError, true)
  assert.equal((await turn(first, 'muse', reply.task, '/aprobar Yo mismo')).isError, true)
  assert.equal((await turn(first, 'dot', reply.task, '/entregar Otro texto')).isError, true)
  await first.stop()
  const bytes = await readFile(join(first.config.dataDir, 'sala.sqlite'))
  for (const item of [newTask.objective, newTask.criteria, 'Resultado confidencial 823']) assert.equal(bytes.includes(item), false)
  const room = await first.reopen()
  const draft = (await call(room, 'dot', 'room_get_message', { message_id: reply.id })).task
  assert.equal(draft.draft, 'Resultado confidencial 823')
  const ready = await turn(room, 'dot', draft, '/aprobar Cumple el criterio')
  assert.equal(ready.task.status, 'ready')
  assert.deepEqual(ready.deliveries, [])
  assert.equal((await turn(room, 'dot', ready.task, '/aprobar Cerrar')).isError, true)
  const accept = { action: 'accept', id: task.id, version: 3, requestId: 'fin-1' }
  assert.equal((await operate(room, { ...accept, version: 2 })).response.status, 409)
  assert.equal((await operate(room, accept)).payload.status, 'done')
  assert.equal((await operate(room, accept)).payload.timeline.length, 4)
  assert.equal((await fetch(room.panel + '/api/tasks').then(r => r.json()))[0].status, 'done')
  assert.equal((await fetch(room.panel + '/api/tasks?id=' + task.id).then(r => r.json())).draft, draft.draft)
})

test('delegación y correcciones sin ciclos, sin autocertificación y sin WhatsApp', async t => {
  const room = await fixture(t)
  const { payload: task } = await operate(room, newTask)
  assert.equal((await turn(room, 'muse', task, '/delegar dot al revisor')).isError, true)
  const delegated = await turn(room, 'muse', task, '/delegar duet Hace falta otra perspectiva')
  assert.equal(delegated.task.owner, 'duet')
  assert.deepEqual(delegated.deliveries.map(row => row.agent), ['duet'])
  assert.equal((await turn(room, 'duet', delegated.task, '/delegar muse Regresa')).isError, true)
  assert.equal((await turn(room, 'muse', task, '/entregar Fuera de turno', 'late')).isError, true)
  const v1 = await turn(room, 'duet', delegated.task, '/entregar Primera versión')
  const revise = await turn(room, 'dot', v1.task, '/corregir Falta justificar')
  assert.equal(revise.task.next, 'duet')
  const v2 = await turn(room, 'duet', revise.task, '/entregar Segunda versión')
  const blocked = await turn(room, 'dot', v2.task, '/corregir Aún falta justificar')
  assert.equal(blocked.task.status, 'blocked')
  assert.equal(blocked.deliveries.length, 0)
  const reopened = await operate(room, { id: task.id, version: 6, action: 'revise', note: 'Incluye ejemplo', requestId: 'rev' })
  assert.equal(reopened.payload.next, 'duet')
  const stopped = await turn(room, 'duet', reopened.payload, '/bloqueo Se necesita acceso externo')
  assert.equal(stopped.task.status, 'blocked')
  assert.deepEqual(room.store.pendingWhatsApp(), [])
})

test('la pausa y el retiro de turnos invalidan entregas antiguas sin simular acuses', async t => {
  const room = await fixture(t)
  const { payload: task } = await operate(room, newTask)
  room.store.setPaused(true)
  assert.equal((await turn(room, 'muse', task, '/entregar A')).isError, true)
  room.store.setPaused(false)
  const next = await operate(room, { action: 'assign', owner: 'dot', reviewer: null, version: 1, id: task.id, requestId: 'reasignar', note: 'Reiniciar' })
  assert.equal(next.payload.next, 'dot')
  assert.equal(room.store.messageById(task.turn).task.active, false)
  assert.equal(room.store.inbox('muse').length, 0)
  assert.equal(room.store.messageById(task.turn).deliveries[0].readAt, null)
  assert.equal(room.store.claim('muse'), null)
  assert.equal((await turn(room, 'muse', task, '/entregar A')).isError, true)
  room.store.setPaused(true)
  const cancel = await operate(room, { action: 'cancel', version: 2, id: task.id, requestId: 'cancelar' })
  assert.equal(cancel.payload.status, 'cancelled')
  room.store.setPaused(false)
  assert.equal(room.store.claim('dot'), null)
  assert.equal(room.store.activity('pendientes').items.length, 0)
  assert.equal((await call(room, 'dot', 'room_post_message', { body: '/entregar falso', request_id: 'fake' })).isError, true)
  const chat = await call(room, 'dot', 'room_post_message', { body: 'Conversación común', request_id: 'chat' })
  assert.equal(chat.task, undefined)
  assert.equal(chat.deliveries.length, 2)
})

test('solo el panel privado crea encargos y no basta un token de agente', async t => {
  const room = await fixture(t, { live: true })
  assert.equal((await fetch(room.panel + '/api/tasks')).status, 401)
  assert.equal((await panelPost(room, '/api/tasks', newTask, { origin: fakeOrigin, authorization: 'Bearer ' + token })).response.status, 401)
  assert.equal((await fetch(room.gateway + '/api/tasks')).status, 404)
  assert.equal(room.store.tasks.list().length, 0)
})

test('Claude Code entrega en su turno sin publicar la referencia y mantiene el acuse nativo separado', async t => {
  const support = { url: 'https://api.anthropic.com/v1/claude_code/routines/trig_demo1111/fire', token: randomBytes(32).toString('hex') }
  let ref
  const room = await fixture(t, { config: { support, pairing: new Set() }, dependencies: {
    realDemo: true, async fetch(url, options) {
      ref = JSON.parse(options.body).text
      return Response.json({ type: 'routine_fire', claude_code_session_id: 'demo' })
    },
  } })
  const { payload: task } = await operate(room, { ...newTask, owner: 'duet' })
  await room.wake.drain()
  const read = await call(room, 'duet', 'room_get_message', { message_id: ref })
  assert.equal(read.task.turn, task.turn)
  await call(room, 'duet', 'room_ack_message', { message_id: ref })
  const submitted = await turn(room, 'duet', task, '/entregar Ejemplo', 'apoyo-' + ref.split('.')[1])
  assert.equal(submitted.task.support, true)
  assert.equal(submitted.task.next, 'dot')
  assert.equal(room.store.inbox('duet')[0].task.active, false)
  assert.equal((await turn(room, 'duet', task, '/entregar Duplicado', 'native-late')).isError, true)
  assert.ok(!JSON.stringify(room.store.history()).includes(ref))
  assert.equal(room.store.messageById(task.turn).deliveries[0].readAt, null)
})

test('un encargo activa en secuencia Muse, apoyo de Duet y MCP Events sin exponer el objetivo', async t => {
  const posted = [], fires = []
  const support = { url: 'https://api.anthropic.com/v1/claude_code/routines/trig_demo2222/fire', token: randomBytes(32).toString('hex') }
  const room = await fixture(t, {
    config: { support, pulse: true, pairing: new Set(), dataKey: randomBytes(32) },
    dependencies: {
      realDemo: true,
      async fetch(url, options) {
        assert.equal(url, support.url)
        fires.push(JSON.parse(options.body).text)
        return Response.json({ type: 'routine_fire', claude_code_session_id: 'test' })
      },
      async postDot(url, packet) {
        const event = JSON.parse(packet.body)
        if (event.challenge) return { status: 200, text: JSON.stringify({ challenge: event.challenge }) }
        posted.push(event)
        return { status: 200, text: '' }
      },
    },
  })
  assert.ok((await subscribe(room)).payload.result.id)
  const { payload: task } = await operate(room, newTask)
  await room.wake.drain()
  const inbox = await call(room, 'muse', 'room_list_inbox', {})
  const key = createPublicKey({ key: Buffer.from(inbox.pulse.public_key_spki_base64, 'base64'), format: 'der', type: 'spki' })
  const signal = await fetch(room.gateway + '/pulse/v1').then(r => r.json())
  assert.ok(verify(null, Buffer.from(signal.payload), key, Buffer.from(signal.signature, 'base64')))
  assert.equal(inbox.messages[0].task.turn, task.turn)
  assert.equal(fires.length + posted.length, 0)
  await call(room, 'muse', 'room_ack_message', { message_id: task.turn })
  await turn(room, 'muse', task, '/delegar duet Segunda perspectiva')
  await room.wake.drain()
  assert.equal(fires.length, 1)
  assert.equal(posted.length, 0)
  const args = { message_id: fires[0] }
  const supportTurn = await call(room, 'duet', 'room_get_message', args)
  await call(room, 'duet', 'room_ack_message', args)
  const proposal = await turn(room, 'duet', supportTurn.task, '/entregar Dos alternativas', 'apoyo-' + fires[0].split('.')[1])
  await room.wake.drain()
  assert.equal(posted.length, 1)
  assert.equal(posted[0].data.message_id, proposal.id)
  assert.ok(!JSON.stringify([posted, fires, signal]).includes(newTask.objective))
  const reviewer = await call(room, 'dot', 'room_get_message', { message_id: posted[0].data.message_id })
  await call(room, 'dot', 'room_ack_message', { message_id: reviewer.id })
  await turn(room, 'dot', reviewer.task, '/aprobar Criterio comprobado')
  await room.wake.drain()
  assert.equal(room.store.tasks.detail(task.id).status, 'ready')
  assert.equal(fires.length, 1)
  assert.equal(posted.length, 1)
})

test('la señal ciega no publica actividad, requiere la clave de Muse y no consume entregas', async t => {
  let clock = Date.now()
  const room = await fixture(t, {
    config: { pulse: true, pairing: new Set(), dataKey: randomBytes(32) },
    dependencies: { realDemo: true, now: () => clock },
  })
  const info = (await call(room, 'muse', 'room_list_inbox', {})).pulse
  assert.equal((await call(room, 'duet', 'room_list_inbox', {})).pulse, undefined)
  assert.equal((await call(room, 'dot', 'room_list_inbox', {})).pulse, undefined)
  const key = createPublicKey({ key: Buffer.from(info.public_key_spki_base64, 'base64'), format: 'der', type: 'spki' })
  const check = async (expected, cursor, service = room) => {
    const res = await fetch(service.gateway + '/pulse/v1', { headers: cursor ? { 'x-agora-cursor': cursor } : {} })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const data = await res.json()
    assert.deepEqual(Object.keys(data), ['payload', 'signature'])
    assert.match(data.payload, /^v1\.\d{10}\.[a-zA-Z0-9_-]{126}$/)
    assert.equal(data.signature.length, 88)
    assert.equal(verify(null, Buffer.from(data.payload), key, Buffer.from(data.signature, 'base64')), expected)
    return data.payload.split('.')[2]
  }
  const send = id => room.store.post('operador', { body: 'solo en canal privado', to: ['muse'], requestId: id })
  await check(false)
  const first = send('prueba-1')
  await room.wake.drain()
  const cursor = await check(true)
  assert.notEqual(cursor, await check(true))
  await check(false, cursor)
  await check(true, 'x'.repeat(126))
  assert.equal(room.store.inbox('muse').length, 1)
  room.store.setPaused(true)
  await check(false)
  room.store.setPaused(false)
  const next = send('prueba-2')
  await room.wake.drain()
  const newCursor = await check(true, cursor)
  await check(false, newCursor)
  await call(room, 'muse', 'room_ack_message', { message_id: first.id })
  await check(false, newCursor)
  await room.stop()
  const reopened = await room.reopen()
  await check(false, newCursor, reopened)
  await call(reopened, 'muse', 'room_ack_message', { message_id: next.id })
  await check(false, undefined, reopened)
})

test('MCP Events separa el rechazo del origen de un fallo de verificación y renueva sin repetir el desafío', async t => {
  const checks = []
  const room = await fixture(t, { dependencies: {
    onEventCheck: stage => checks.push(stage),
    async postDot(_url, packet) {
      const { challenge } = new Webhook(secret).verify(packet.body, packet.headers)
      return { status: 200, text: JSON.stringify({ challenge }) }
    },
  } })
  const attempt = url => mcp(room, 'dot', 'events/subscribe', {
    name: eventName, arguments: null, delivery: { mode: 'webhook', url, secret },
  })
  assert.ok((await attempt('https://unknown.example/never-log-me')).payload.error)
  assert.ok(checks.includes('invalid_origin'))
  const success = await attempt('https://chatgpt.com/never-log-me')
  assert.ok(success.payload.result?.id)
  assert.equal((await attempt('https://chatgpt.com/never-log-me')).payload.result.id, success.payload.result.id)
  assert.ok(checks.includes('verified_refresh'))
  assert.doesNotMatch(JSON.stringify(checks), /never-log-me|whsec_|https:/)
})

test('Dot admite destinos HTTPS del proveedor y respeta una lista explícita más restrictiva', async t => {
  let attempts = 0
  const room = await fixture(t, { dependencies: { async postDot(_target, request) {
    attempts++
    const { challenge } = new Webhook(secret).verify(request.body, request.headers)
    return { status: 200, text: JSON.stringify({ challenge }) }
  } } })
  const tryUrl = url => mcp(room, 'dot', 'events/subscribe', {
    name: eventName, delivery: { mode: 'webhook', url, secret },
  })
  const url = 'https://events.example.openai.com/callback'
  for (const bad of ['https://badopenai.com', 'https://unit.openai.com.invalid', 'https://a.openai.com:9443',
    'https://user@unit.openai.com', 'https://unit.openai.com/#frag', 'http://unit.openai.com']) {
    assert.equal((await tryUrl(bad)).payload.error.data.reason, 'invalid_url')
  }
  assert.equal(attempts, 0)
  assert.ok((await tryUrl(url)).payload.result.id)
  assert.equal(attempts, 1)
  room.config.allowOpenAIHosts = false
  assert.equal((await tryUrl(url)).payload.error.data.reason, 'invalid_url')
  assert.equal(attempts, 1)
})

test('Claude Code se activa solo por una entrega de Duet y no sustituye su acuse', async t => {
  const support = { url: 'https://api.anthropic.com/v1/claude_code/routines/trig_test1010/fire', token: randomBytes(32).toString('hex') }
  let ref, calls = 0
  const room = await fixture(t, { config: { support, pairing: new Set() }, dependencies: {
    realDemo: true, async fetch(url, options) {
      calls++
      assert.equal(url, support.url)
      assert.equal(options.headers.authorization, 'Bearer ' + support.token)
      assert.equal(options.redirect, 'error')
      ref = JSON.parse(options.body).text
      assert.match(ref, /^cc1\.[0-9a-f-]{36}\.[\w-]{43}$/)
      assert.ok(!options.body.includes('Asunto reservado'))
      return Response.json({ type: 'routine_fire', claude_code_session_id: 'session_test' })
    },
  } })
  const message = room.store.post('operador', { body: 'Asunto reservado', to: ['duet'], requestId: 'support-test' })
  await room.wake.drain()
  const delivery = () => room.store.messageById(message.id).deliveries[0]
  assert.ok(delivery().support.sentAt)
  assert.equal(delivery().state, 'waiting')
  room.store.retry(delivery().id)
  await room.wake.drain()
  assert.equal(calls, 1)
  const get = (agent, id) => call(room, agent, 'room_get_message', { message_id: id })
  const ack = id => call(room, 'duet', 'room_ack_message', { message_id: id })
  assert.equal((await get('dot', ref)).isError, true)
  assert.equal((await get('duet', ref + 'a')).isError, true)
  assert.equal((await ack(ref)).isError, true)
  room.store.setPaused(true)
  assert.equal((await get('duet', ref)).isError, true)
  room.store.setPaused(false)
  const read = await get('duet', ref)
  assert.equal(read.support, true)
  assert.equal(read.body, 'Asunto reservado')
  const initial = await ack(ref)
  assert.ok(initial.readAt)
  assert.equal((await ack(ref)).readAt, initial.readAt)
  assert.equal(delivery().support.readAt, initial.readAt)
  assert.equal(delivery().readAt, null)
  assert.equal(room.store.inbox('duet').length, 1)
  assert.equal((await ack(message.id)).state, 'read')
  assert.equal(room.store.inbox('duet').length, 0)
})

test('la tarea de Claude Code admite solo el host del proveedor y no repite disparos de resultado incierto', async t => {
  const SALA_CC_TOKEN = randomBytes(32).toString('hex')
  const SALA_CC_FIRE_URL = 'https://api.anthropic.com/v1/claude_code/routines/trig_test1010/fire'
  for (const url of [SALA_CC_FIRE_URL.replace('api.anthropic.com', 'example.com'), SALA_CC_FIRE_URL + '?test']) {
    assert.throws(() => readConfig({ SALA_CC_TOKEN, SALA_CC_FIRE_URL: url }))
  }
  let calls = 0
  const support = readConfig({ SALA_CC_TOKEN, SALA_CC_FIRE_URL }).support
  const room = await fixture(t, { config: { support, pairing: new Set() }, dependencies: {
    realDemo: true, async fetch() { calls++; throw new Error('timeout') },
  } })
  const message = room.store.post('operador', { to: ['duet'], body: 'Prueba', requestId: 'uncertain' })
  await room.wake.drain()
  const delivery = room.store.messageById(message.id).deliveries[0]
  assert.equal(delivery.detail, 'support_uncertain')
  room.store.retry(delivery.id)
  await room.wake.drain()
  assert.equal(calls, 1)
})

test('un webhook de ingreso despierta a los tres destinatarios y separa aviso de lectura', async t => {
  const notices = []
  const room = await fixture(t, {
    config: {
      ingressSecret: secret,
      museWebhook: { url: new URL('https://muse.example.test/event'), secret },
      duet: { url: new URL('https://duet.example.test/event'), secret },
    },
    dependencies: {
      realDemo: true,
      async fetch(url, options) {
        assert.equal(options.redirect, 'error')
        const data = new Webhook(secret).verify(options.body, options.headers)
        notices.push({ receiver: url.host, data, delivery: options.headers['webhook-id'] })
        return new Response(null, { status: 204 })
      },
      async postDot(_url, item) {
        const data = new Webhook(secret).verify(item.body, item.headers)
        if (data.type === 'verification') return { status: 200, text: JSON.stringify({ challenge: data.challenge }) }
        notices.push({ receiver: 'chatgpt.com', data, delivery: item.headers['webhook-id'] })
        return { status: 200, text: '' }
      },
    },
  })

  const subscription = await subscribe(room)
  assert.equal(subscription.payload.error, undefined)
  assert.ok(subscription.payload.result.id.startsWith('sub_'))

  const packet = signedRequest(secret, 'entrada-001', { body: 'Contenido privado de prueba' })
  const tampered = await fetch(room.gateway + '/hooks/messages', {
    method: 'POST', ...packet, body: '{"body":"Otro texto"}',
  })
  assert.equal(tampered.status, 401)
  const inbox = async () => fetch(room.gateway + '/hooks/messages', { method: 'POST', ...packet })
  const accepted = await inbox()
  assert.equal(accepted.status, 202)
  const inserted = await accepted.json()
  assert.equal(inserted.deliveries.length, 3)
  assert.equal((await (await inbox()).json()).message_id, inserted.message_id)
  await room.wake.drain()
  assert.equal(notices.length, 3)
  assert.equal(new Set(notices.map(item => item.delivery)).size, 3)
  assert.deepEqual(new Set(notices.map(item => item.receiver)), new Set(['muse.example.test', 'duet.example.test', 'chatgpt.com']))
  assert.ok(notices.every(item => !JSON.stringify(item).includes('Contenido privado')))
  const notified = room.store.messageById(inserted.message_id)
  assert.ok(notified.deliveries.every(item => item.state === 'notified' && item.readAt === null))

  for (const agent of ['muse', 'duet', 'dot']) {
    const read = await call(room, agent, 'room_get_message', { message_id: inserted.message_id })
    assert.equal(read.body, 'Contenido privado de prueba')
    const receipt = await call(room, agent, 'room_ack_message', { message_id: inserted.message_id })
    const repeated = await call(room, agent, 'room_ack_message', { message_id: inserted.message_id })
    assert.equal(receipt.readAt, repeated.readAt)
    assert.equal(receipt.state, 'read')
  }
  assert.ok(room.store.messageById(inserted.message_id).deliveries.every(item => item.state === 'read'))
  await room.wake.drain()
  assert.equal(notices.length, 3)
})

test('Muse Mail lleva una referencia y Duet conserva la entrega hasta que abre el conector', async t => {
  const email = []
  const room = await fixture(t, {
    config: { muse: { from: 'sender@example.test', to: 'recipient@example.test', host: 'smtp.example.test' } },
    dependencies: { realDemo: true, mailer: { async sendMail(message) { email.push(message); return { rejected: [] } } } },
  })
  const { payload: message } = await panelPost(room, '/api/messages', {
    body: 'El contenido se queda en la sala.', to: ['muse', 'duet'], requestId: 'mail-001',
  })
  await room.wake.drain()
  assert.equal(email.length, 1)
  assert.ok(email[0].text.includes(message.id))
  assert.ok(!email[0].text.includes('El contenido se queda'))
  const latest = room.store.messageById(message.id)
  assert.equal(latest.deliveries.find(item => item.agent === 'muse').detail, 'muse_mail')
  assert.equal(latest.deliveries.find(item => item.agent === 'duet').state, 'waiting')
  const inbox = await call(room, 'duet', 'room_list_inbox', {})
  assert.equal(inbox.messages[0].id, message.id)
  const read = await call(room, 'duet', 'room_ack_message', { message_id: message.id })
  assert.equal(read.state, 'read')
  const forbidden = await call(room, 'dot', 'room_ack_message', { message_id: message.id })
  assert.equal(forbidden.isError, true)
})

test('pausa, reintento y reinicio conservan el evento de Dot', async t => {
  let clock = Date.now()
  const notifications = []
  const room = await fixture(t, {
    dependencies: {
      realDemo: true, now: () => clock,
      async postDot(_url, item) {
        const data = new Webhook(secret).verify(item.body, item.headers)
        if (data.type === 'verification') return { status: 200, text: JSON.stringify({ challenge: data.challenge }) }
        notifications.push(data)
        return { status: notifications.length === 1 ? 503 : 200, text: '' }
      },
    },
  })
  await subscribe(room)
  await panelPost(room, '/api/pause', { paused: true })
  const input = { body: 'Después de la pausa', to: ['dot'], requestId: 'pause-001' }
  const result = await panelPost(room, '/api/messages', input)
  await room.wake.drain()
  assert.equal(notifications.length, 0)
  assert.deepEqual(await call(room, 'dot', 'room_list_inbox', {}), { paused: true, messages: [] })
  await panelPost(room, '/api/pause', { paused: false })
  await room.wake.drain()
  assert.equal(notifications.length, 1)
  assert.equal(room.store.messageById(result.payload.id).deliveries[0].state, 'pending')
  await room.stop()

  clock += 2500
  const after = await room.reopen()
  await after.wake.drain()
  assert.equal(notifications.length, 2)
  assert.equal(notifications[0].eventId, notifications[1].eventId)
  assert.equal(after.store.messageById(result.payload.id).deliveries[0].state, 'notified')
  assert.equal((await panelPost(after, '/api/messages', input)).payload.id, result.payload.id)
  assert.equal((await panelPost(after, '/api/messages', { ...input, body: 'distinto' })).response.status, 409)
})

test('el inicio de sesión, el panel y las credenciales MCP tienen límites independientes', async t => {
  const room = await fixture(t, { live: true })
  const gate = await fetch(room.panel + '/api/state')
  assert.equal(gate.status, 401)
  const login = await panelPost(room, '/api/session/login', { password }, { Origin: fakeOrigin })
  assert.equal(login.response.status, 200)
  const cookie = login.response.headers.get('set-cookie')
  assert.match(cookie, /HttpOnly; Secure; SameSite=Strict/)
  const state = await fetch(room.panel + '/api/state', { headers: { Cookie: cookie.split(';')[0] } })
  assert.equal(state.status, 200)
  assert.equal((await fetch(room.gateway + '/api/state', { headers: { Cookie: cookie.split(';')[0] } })).status, 404)
  assert.equal((await mcp(room, 'dot', 'tools/list', {}, token)).response.status, 401)
  assert.equal((await mcp(room, 'duet', 'tools/list', {})).response.status, 200)
  assert.equal((await panelPost(room, '/api/pause', { paused: true }, { Origin: originMcp, Cookie: cookie.split(';')[0] })).response.status, 403)
  assert.equal((await fetch(room.gateway + '/')).status, 404)
})

test('cliente SDK oficial negocia MCP y publica con destinatarios implícitos', async t => {
  const room = await fixture(t)
  const client = new Client({ name: 'prueba-de-sala', version: '1.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(room.gateway + '/mcp/muse'), {
    requestInit: { headers: { Authorization: 'Bearer ' + room.config.tokens.muse } },
  })
  await client.connect(transport)
  t.after(() => client.close())
  const listed = await client.listTools()
  assert.ok(listed.tools.some(tool => tool.name === 'room_post_message'))
  const result = await client.callTool({ name: 'room_post_message', arguments: {
    body: 'Mensaje por MCP', request_id: 'sdk-post-001',
  } })
  const message = JSON.parse(result.content[0].text)
  assert.equal(message.author, 'muse')
  assert.deepEqual(message.deliveries.map(item => item.agent), ['dot', 'duet'])
  await client.close()
})

test('OAuth exige identidad, scope y audiencia específicos para cada agente', async t => {
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const jwk = await exportJWK(publicKey)
  const keyServer = createServer((_req, res) => {
    res.writeHead(200, plain)
    res.end(JSON.stringify({ keys: [{ ...jwk, kid: 'test-key', alg: 'RS256' }] }))
  }).listen(0, '127.0.0.1')
  await once(keyServer, 'listening')
  t.after(() => new Promise(resolve => keyServer.close(resolve)))

  const room = await fixture(t, {
    live: true,
    config: { oauth: {
      issuer: 'https://auth.example.test', jwks: new URL(`http://127.0.0.1:${keyServer.address().port}/jwks`), subject: 'operador',
    } },
  })
  async function jwt(aud, scope, owner = 'operador') {
    return new SignJWT({ scope }).setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
      .setIssuer('https://auth.example.test').setSubject(owner).setAudience(aud).setExpirationTime('2m').sign(privateKey)
  }
  const target = originMcp + '/mcp/dot'
  assert.equal((await mcp(room, 'dot', 'tools/list', {}, await jwt(target, 'sala:dot'))).response.status, 200)
  assert.equal((await mcp(room, 'dot', 'tools/list', {}, await jwt(target, 'sala:duet'))).response.status, 401)
  assert.equal((await mcp(room, 'dot', 'tools/list', {}, await jwt(target, 'sala:dot', 'otra-persona'))).response.status, 401)
  assert.equal((await mcp(room, 'dot', 'tools/list', {}, await jwt(originMcp + '/mcp/duet', 'sala:dot'))).response.status, 401)
  const metadata = await fetch(room.gateway + '/.well-known/oauth-protected-resource/mcp/dot')
  assert.deepEqual((await metadata.json()).scopes_supported, ['sala:dot'])
})

test('Automata recibe la credencial por agente y carece de envíos duplicados en un reintento', async t => {
  const personal = new URL('http://automata.local/mcp/personal')
  const work = new URL('http://automata.local/mcp/trabajo')
  const actions = []
  const room = await fixture(t, {
    live: true,
    config: {
      tokens: { muse: 'personal-mcp', duet: 'duet-mcp', dot: 'dot-mcp' },
      automata: { muse: { url: personal, token: 'p' }, duet: { url: work, token: 'w1' }, dot: { url: work, token: 'w2' } },
    },
    dependencies: {
      async makeAutomataClient(entry) {
        return {
          async listTools() {
            return { tools: ['list-chats', 'send-text-message', 'otro'].map(name => ({ name, inputSchema: { type: 'object', properties: {} } })) }
          },
          async callTool(info) {
            actions.push({ token: entry.token, path: entry.url.pathname, ...info })
            return { content: [{ type: 'text', text: '{"ok":true}' }] }
          },
          async close() {},
        }
      },
    },
  })
  await call(room, 'muse', 'whatsapp_list_chats', {})
  const input = { request_id: 'reply-001', number: '15550000001', text: 'Mensaje de prueba' }
  const first = await call(room, 'duet', 'whatsapp_send_text_message', input)
  const duplicate = await call(room, 'duet', 'whatsapp_send_text_message', input)
  assert.deepEqual(first, duplicate)
  assert.equal(first.state, 'pending')
  assert.equal(actions.length, 1)
  const [draft] = room.store.pendingWhatsApp()
  assert.equal(draft.text, input.text)
  assert.equal(draft.number, input.number)
  const decision = { agent: draft.agent, id: draft.id, action: 'approve', nonce: draft.nonce }
  const url = '/api/whatsapp/decision'
  const panel = await signInPanel(room)
  assert.equal((await panelPost(room, url, decision)).response.status, 401)
  assert.equal((await panelPost(room, url, { ...decision, text: 'cambiado' }, panel)).response.status, 400)
  assert.equal((await panelPost(room, url, { ...decision, nonce: 'erróneo' }, panel)).response.status, 403)
  assert.equal((await panelPost(room, url, decision, { ...panel, Origin: 'https://otro.invalid' })).response.status, 403)
  assert.equal((await call(room, 'duet', 'whatsapp_send_text_message', { ...input, number: '15550000002' })).isError, true)
  assert.equal((await call(room, 'duet', 'whatsapp_leave_note', input)).isError, true)
  room.store.setPaused(true)
  assert.equal((await panelPost(room, url, decision, panel)).response.status, 409)
  room.store.setPaused(false)
  assert.equal(actions.length, 1)
  const approvals = await Promise.all([panelPost(room, url, decision, panel), panelPost(room, url, decision, panel)])
  assert.deepEqual(approvals.map(x => x.response.status).sort(), [200, 409])
  assert.deepEqual(actions[1].arguments, { number: input.number, text: input.text })
  assert.equal((await call(room, 'duet', 'whatsapp_send_text_message', input)).state, 'done')
  await call(room, 'duet', 'whatsapp_send_text_message', { ...input, request_id: 'reject-me' })
  const [other] = room.store.pendingWhatsApp()
  assert.equal((await panelPost(room, url, { ...decision, action: 'reject', nonce: other.nonce, id: other.id }, panel)).response.status, 200)
  assert.equal(room.store.pendingWhatsApp().length, 0)
  await call(room, 'dot', 'whatsapp_list_chats', {})
  assert.deepEqual(actions.map(({ token, path }) => [token, path]), [['p', '/mcp/personal'], ['w1', '/mcp/trabajo'], ['w2', '/mcp/trabajo']])
  assert.equal(actions[1].arguments.request_id, undefined)
  room.store.setPaused(true)
  const paused = await call(room, 'duet', 'whatsapp_send_text_message', { ...input, request_id: 'reply-002' })
  assert.equal(paused.isError, true)
  assert.equal(actions.length, 3)
})

test('Automata privado mantiene dos cuentas, reparte tres permisos y solo deja notas identificadas al dueño verificado', async t => {
  const numbers = { personal: '15550000001', trabajo: '15550000002' }
  let issued = 0
  const actions = []
  const revoked = []
  const mocks = []
  const room = await fixture(t, {
    live: true, config: { allowOwnerNotes: true, automataSocket: '/fake-socket', tokens: { muse: 'p1', duet: 't2', dot: 't3' } },
    dependencies: {
      async automataAdminFetch(url, options) {
        const path = new URL(url).pathname.replace('/api/', '')
        const body = options.body ? JSON.parse(options.body) : null
        const reply = data => Response.json(data)
        if (path === 'auth/signup-policy') return reply({ selfSignup: issued ? 'closed' : 'open', verification: false, billing: false })
        if (path === 'auth/signup' || path === 'auth/login') return Response.json({}, { headers: { 'set-cookie': 'automata_session=test; Path=/' } })
        assert.equal(options.headers.cookie, 'automata_session=test')
        if (path === 'org') { assert.equal(body.recordToolCalls, false); return reply({}) }
        if (path === 'instances' && !body) return reply({ instances: [] })
        if (path === 'instances') return reply({ instance: { id: body.label.endsWith('Personal') ? 'personal' : 'trabajo' } })
        const [, line, kind] = path.split('/')
        if (path.startsWith('tokens/')) { revoked.push(line); return reply({}) }
        if (kind === 'qr') return reply({ state: 'connecting', qr: { base64: 'data:image/png;base64,iVBORabc' } })
        if (kind === 'tokens') {
          assert.equal(body.all_tools, false)
          const id = 'grant' + ++issued
          return reply({ token: 'wa_token_for_testing_' + id, record: { id } })
        }
        return reply({ instance: { id: line, kind: 'whatsapp' }, number: numbers[line], state: 'open' })
      },
      async makeAutomataClient(entry) {
        const line = entry.url.pathname.split('/').pop()
        mocks.push([entry.token, line])
        return {
          listTools: async () => ({ tools: entry.tools.map(name => ({ name, inputSchema: { type: 'object' } })) }),
          async callTool(input) {
            if (input.name === 'get-connection-status') return { content: [{ type: 'text', text: JSON.stringify({ state: 'open', number: numbers[line] }) }] }
            actions.push({ ...input.arguments, line })
            return { content: [{ type: 'text', text: '{"ok":true}' }] }
          },
          async close() {},
        }
      },
    },
  })
  const headers = await signInPanel(room)
  const command = (line, action, extra) => panelPost(room, '/api/whatsapp', { line, action, ...extra }, headers)
  const link = (line, mode = 'text') => command(line, 'authorize', { mode, ending: numbers[line].slice(-4) })
  assert.equal((await panelPost(room, '/api/whatsapp', { line: 'personal', action: 'qr' })).response.status, 401)
  assert.equal((await fetch(room.gateway + '/api/whatsapp')).status, 404)
  for (const line of ['personal','trabajo']) assert.equal((await command(line, 'qr')).payload.png, 'iVBORabc')
  assert.equal((await command('personal', 'authorize', { mode: 'text', ending: '0000' })).response.status, 409)
  assert.equal((await link('personal')).payload.ready, true)
  const work = numbers.trabajo
  numbers.trabajo = numbers.personal
  assert.equal((await link('trabajo')).response.status, 409)
  numbers.trabajo = work
  assert.equal((await link('trabajo')).payload.ready, true)
  assert.equal(new Set(mocks.map(([token]) => token)).size, 3)
  assert.deepEqual(mocks.map(([,line]) => line), ['personal','trabajo','trabajo'])
  const args = { text: 'Nota de prueba', request_id: 'unica' }
  room.config.allowOwnerNotes = false
  assert.equal((await call(room, 'dot', 'whatsapp_leave_note', args)).isError, true)
  assert.equal((await mcp(room, 'dot', 'tools/list', {})).payload.result.tools.some(t => t.name === 'whatsapp_leave_note'), false)
  room.config.allowOwnerNotes = true
  assert.equal((await call(room, 'dot', 'whatsapp_leave_note', { ...args, number: '15551111111' })).isError, true)
  for (const id of ['muse','duet','dot']) {
    const { payload } = await mcp(room, id, 'tools/list', {})
    assert.ok(payload.result.tools.some(t => t.name === 'whatsapp_leave_note'))
    for (let i=0; i<2; i++) assert.equal((await call(room, id, 'whatsapp_leave_note', args)).sent, true)
  }
  assert.deepEqual(actions.map(a => a.line), ['personal','trabajo','trabajo'])
  assert.ok(actions.every(a => a.number === numbers.personal))
  assert.deepEqual(actions.map(a => a.text.split('\n')[0]), ['[Muse · Personal]','[Claude Duet · Trabajo]','[Dot · Trabajo]'])
  room.store.setPaused(true)
  assert.equal((await call(room, 'dot', 'whatsapp_leave_note', { ...args, request_id: 'paused' })).isError, true)
  room.store.setPaused(false)
  numbers.personal = '15550000009'
  assert.equal((await call(room, 'dot', 'whatsapp_leave_note', { ...args, request_id: 'bad' })).isError, true)
  numbers.personal = '15550000001'
  assert.equal((await command('trabajo', 'revoke')).response.status, 200)
  assert.equal(revoked.length, 2)
  assert.equal((await link('trabajo', 'read')).payload.ready, true)
  assert.equal((await call(room, 'duet', 'whatsapp_leave_note', { ...args, request_id: 'no' })).isError, true)
  assert.equal((await call(room, 'dot', 'whatsapp_send_text_message', { ...args, number: '15555500001' })).isError, true)
  assert.equal(actions.length, 3)
})

test('Dot no verifica callbacks con destinos locales', async t => {
  const room = await fixture(t, { config: { allowedDotOrigins: new Set(['https://127.0.0.1']) } })
  const { payload } = await mcp(room, 'dot', 'events/subscribe', {
    name: eventName, arguments: {}, delivery: { mode: 'webhook', url: 'https://127.0.0.1/test', secret },
  })
  assert.equal(payload.error.code, -32015)
  assert.equal(payload.error.data.reason, 'invalid_url')
})

test('un webhook demorado para Duet deja que Dot reciba otros mensajes', async t => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const dot = Promise.withResolvers()
  const room = await fixture(t, {
    config: { duet: { url: new URL('https://duet.example.test/event'), secret } },
    dependencies: {
      worker: true,
      realDemo: true,
      async fetch() {
        started.resolve()
        await release.promise
        return new Response(null, { status: 204 })
      },
      async postDot(_url, item) {
        const data = new Webhook(secret).verify(item.body, item.headers)
        if (data.type === 'verification') return { status: 200, text: JSON.stringify({ challenge: data.challenge }) }
        dot.resolve(data)
        return { status: 200, text: '' }
      },
    },
  })
  try {
    await subscribe(room)
    await panelPost(room, '/api/messages', { body: 'Primer mensaje', to: ['duet'], requestId: 'espera-duet' })
    await started.promise
    const sent = await panelPost(room, '/api/messages', { body: 'Segundo mensaje', to: ['dot'], requestId: 'sigue-dot' })
    const timeout = new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Dot sigue esperando el webhook de Duet.')), 1500)
      timer.unref()
    })
    const event = await Promise.race([dot.promise, timeout])
    assert.equal(event.data.message_id, sent.payload.id)
  } finally { release.resolve() }
})

async function registerDot(room, account) {
  const redirect = 'https://chatgpt.com/connector/oauth/' + account
  const response = await fetch(room.gateway + '/register', {
    method: 'POST', headers: plain,
    body: JSON.stringify({
      client_name: 'Ágora Sala de Agentes', redirect_uris: [redirect],
      token_endpoint_auth_method: 'client_secret_post',
      response_types: ['code'], grant_types: ['authorization_code', 'refresh_token'],
    }),
  })
  const client = await response.json()
  assert.equal(response.status, 201, JSON.stringify(client))
  return { client, redirect }
}

async function requestDotAuthorization(room, registration, target = originMcp + '/mcp/dot') {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const search = new URLSearchParams({
    response_type: 'code', client_id: registration.client.client_id, redirect_uri: registration.redirect,
    scope: 'sala:dot', state: 'elegida-por-chatgpt', resource: target,
    code_challenge_method: 'S256', code_challenge: challenge,
  })
  const response = await fetch(room.gateway + '/authorize?' + search, { redirect: 'manual' })
  return { response, verifier }
}

async function finishDotAuthorization(room, request, code, origin = originMcp) {
  return fetch(room.gateway + '/oauth/vincular-dot', {
    method: 'POST', redirect: 'manual', headers: { Origin: origin },
    body: new URLSearchParams({ request, code }),
  })
}

async function tokenPost(room, client, fields) {
  const response = await fetch(room.gateway + '/token', {
    method: 'POST',
    body: new URLSearchParams({ client_id: client.client_id, client_secret: client.client_secret, ...fields }),
  })
  return { response, payload: await response.json() }
}

async function signInPanel(room) {
  const login = await panelPost(room, '/api/session/login', { password }, { Origin: fakeOrigin })
  return { Cookie: login.response.headers.get('set-cookie').split(';')[0], Origin: fakeOrigin }
}

test('Dot se vincula en otro cliente OAuth y cada reemplazo revoca la conexión anterior', async t => {
  const attempted = []
  const room = await fixture(t, {
    live: true,
    config: { dotPairing: true },
    dependencies: {
      async postDot(_url, item) {
        const data = new Webhook(secret).verify(item.body, item.headers)
        if (data.type === 'verification') return { status: 200, text: JSON.stringify({ challenge: data.challenge }) }
        attempted.push(data)
        return { status: 204, text: '' }
      },
    },
  })
  const admin = await signInPanel(room)
  const dotTarget = originMcp + '/mcp/dot'
  const challenge = await mcp(room, 'dot', 'tools/list', {}, token)
  assert.equal(challenge.response.status, 401)
  assert.match(challenge.response.headers.get('www-authenticate'), /oauth-protected-resource\/mcp\/dot/)
  assert.equal((await panelPost(room, '/api/dot/invite', {})).response.status, 401)
  assert.equal((await fetch(room.gateway + '/api/dot/invite', { method: 'POST', headers: plain, body: '{}' })).status, 404)

  const resource = await (await fetch(room.gateway + '/.well-known/oauth-protected-resource/mcp/dot')).json()
  const issuer = await (await fetch(room.gateway + '/.well-known/oauth-authorization-server')).json()
  assert.equal(resource.resource, dotTarget)
  assert.deepEqual(resource.authorization_servers, [issuer.issuer])
  assert.ok(issuer.registration_endpoint.endsWith('/register'))
  assert.deepEqual(issuer.code_challenge_methods_supported, ['S256'])

  async function bind(account) {
    const invite = await panelPost(room, '/api/dot/invite', {}, admin)
    const registration = await registerDot(room, account)
    const wrongTarget = await requestDotAuthorization(room, registration, originMcp + '/mcp/duet')
    assert.equal(new URL(wrongTarget.response.headers.get('location')).searchParams.get('error'), 'invalid_target')
    const { response, verifier } = await requestDotAuthorization(room, registration)
    assert.equal(response.status, 200)
    const page = await response.text()
    assert.ok(!page.includes(invite.payload.code))
    const requestId = /name="request" value="(request_[A-Za-z0-9_-]+)"/.exec(page)[1]
    const imported = await finishDotAuthorization(room, requestId, invite.payload.code, 'https://another.example.test')
    assert.equal(imported.status, 403)
    const done = await finishDotAuthorization(room, requestId, invite.payload.code)
    assert.equal(done.status, 303)
    assert.equal((await finishDotAuthorization(room, requestId, invite.payload.code)).status, 400)
    const returned = new URL(done.headers.get('location'))
    assert.equal(returned.pathname, new URL(registration.redirect).pathname)
    assert.equal(returned.searchParams.get('state'), 'elegida-por-chatgpt')
    const form = {
      grant_type: 'authorization_code', code: returned.searchParams.get('code'),
      redirect_uri: registration.redirect, code_verifier: verifier, resource: dotTarget,
    }
    assert.equal((await tokenPost(room, registration.client, { ...form, code_verifier: randomBytes(32).toString('base64url') })).response.status, 400)
    const granted = await tokenPost(room, registration.client, form)
    assert.equal(granted.response.status, 200, JSON.stringify(granted.payload))
    assert.equal((await tokenPost(room, registration.client, form)).response.status, 400)
    return { ...registration, ...granted.payload }
  }

  const first = await bind('cuenta-anterior')
  assert.equal((await mcp(room, 'dot', 'tools/list', {}, first.access_token)).response.status, 200)
  assert.equal((await mcp(room, 'duet', 'tools/list', {}, first.access_token)).response.status, 401)

  const subscribeAs = (account, suffix) => mcp(room, 'dot', 'events/subscribe', {
    name: eventName, arguments: {},
    delivery: { mode: 'webhook', url: 'https://chatgpt.com/mock/' + suffix, secret },
  }, account.access_token)
  const initial = await subscribeAs(first, 'anterior')
  assert.ok(initial.payload.result?.id)
  assert.equal(room.store.subscriptions('dot').length, 1)
  const sent = await panelPost(room, '/api/messages', { body: 'Pendiente para Dot', to: ['dot'], requestId: 'dot-otra-cuenta' }, admin)
  await room.wake.drain()
  assert.equal(attempted.length, 1)

  const chosen = await bind('cuenta-del-dot-elegido')
  assert.equal((await mcp(room, 'dot', 'tools/list', {}, first.access_token)).response.status, 401)
  const stale = await tokenPost(room, first.client, { grant_type: 'refresh_token', refresh_token: first.refresh_token })
  assert.equal(stale.response.status, 400)
  assert.equal(room.store.subscriptions('dot').length, 0)
  assert.equal(room.store.messageById(sent.payload.id).deliveries[0].state, 'waiting')

  const fresh = await subscribeAs(chosen, 'elegido')
  assert.ok(fresh.payload.result?.id)
  assert.notEqual(initial.payload.result.id, fresh.payload.result.id)
  await room.wake.drain()
  assert.equal(attempted.length, 2)
  assert.equal(attempted[1].data.message_id, sent.payload.id)
  assert.equal(attempted[1].eventId, attempted[0].eventId)

  const refresh = { grant_type: 'refresh_token', refresh_token: chosen.refresh_token, resource: dotTarget }
  const renewed = await tokenPost(room, chosen.client, refresh)
  assert.equal(renewed.response.status, 200)
  assert.equal((await tokenPost(room, chosen.client, refresh)).response.status, 400)
  assert.equal((await mcp(room, 'dot', 'tools/list', {}, renewed.payload.access_token)).response.status, 200)
  const unlinked = await panelPost(room, '/api/dot/disconnect', {}, admin)
  assert.equal(unlinked.payload.linked, false)
  assert.equal((await mcp(room, 'dot', 'tools/list', {}, renewed.payload.access_token)).response.status, 401)
  assert.equal(room.store.subscriptions('dot').length, 0)
})

test('una invitación de Dot vence y DCR rechaza los callbacks ajenos a ChatGPT', async t => {
  let time = Date.now()
  const room = await fixture(t, { live: true, config: { dotPairing: true }, dependencies: { now: () => time } })
  const admin = await signInPanel(room)
  await panelPost(room, '/api/dot/invite', {}, admin)
  const bad = await fetch(room.gateway + '/register', {
    method: 'POST', headers: plain,
    body: JSON.stringify({ redirect_uris: ['https://another.example.test/connector/oauth/id'], token_endpoint_auth_method: 'none' }),
  })
  assert.equal(bad.status, 400)
  assert.equal((await bad.json()).error, 'invalid_client_metadata')
  const registration = await registerDot(room, 'vencimiento')
  time += 16 * 60 * 1000
  const response = await requestDotAuthorization(room, registration)
  assert.equal(new URL(response.response.headers.get('location')).searchParams.get('error'), 'invalid_grant')
})

test('Muse registra su cliente público y abre el formulario antes del código, sin recibir acceso', async t => {
  let time = Date.now()
  const room = await fixture(t, {
    live: true, config: { dotPairing: true, pairing: new Set(['muse', 'duet']) }, dependencies: { now: () => time },
  })
  const admin = await signInPanel(room)
  const redirect = 'https://agent.meta.ai/api/hatch/oauth/callback'
  const register = (url, method = 'none') => fetch(room.gateway + '/register', {
    method: 'POST', headers: plain, body: JSON.stringify({
      client_name: 'Muse', redirect_uris: [url], token_endpoint_auth_method: method,
      scope: 'sala:muse', response_types: ['code'], grant_types: ['authorization_code', 'refresh_token'],
    }),
  })
  const created = await register(redirect)
  assert.equal(created.status, 201)
  const client = await created.json()
  assert.equal(client.token_endpoint_auth_method, 'none')
  assert.equal(client.scope, 'sala:muse')
  assert.ok(!client.client_secret && !client.access_token)
  assert.equal((await mcp(room, 'muse', 'tools/list', {}, client.client_id)).response.status, 401)
  const resource = originMcp + '/mcp/muse'
  const verifier = randomBytes(32).toString('base64url')
  const query = new URLSearchParams({
    client_id: client.client_id, redirect_uri: redirect, response_type: 'code', resource, scope: 'sala:muse',
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  })
  const open = () => fetch(room.gateway + '/authorize?' + query, { redirect: 'manual' })
  const form = await open()
  assert.equal(form.status, 200)
  const request = /name="request" value="([^"]+)"/.exec(await form.text())[1]
  const submit = code => fetch(room.gateway + '/oauth/vincular-muse', {
    method: 'POST', redirect: 'manual', headers: { Origin: originMcp }, body: new URLSearchParams({ request, code }),
  })
  const other = await panelPost(room, '/api/duet/invite', {}, admin)
  assert.equal((await submit(other.payload.code)).status, 400)
  assert.equal(room.store.pairings.get('muse').status().linked, false)
  const invite = await panelPost(room, '/api/muse/invite', {}, admin)
  const accepted = await submit(invite.payload.code)
  assert.equal(accepted.status, 303)
  assert.equal((await submit(invite.payload.code)).status, 400)
  const grant = new URL(accepted.headers.get('location')).searchParams.get('code')
  const exchange = async fields => fetch(room.gateway + '/token', { method: 'POST', body: new URLSearchParams({
    client_id: client.client_id, resource, ...fields,
  }) })
  const fields = { grant_type: 'authorization_code', code: grant, redirect_uri: redirect }
  assert.equal((await exchange({ ...fields, code_verifier: randomBytes(32).toString('base64url') })).status, 400)
  const tokens = await (await exchange({ ...fields, code_verifier: verifier })).json()
  const listed = await mcp(room, 'muse', 'tools/list', {}, tokens.access_token)
  assert.equal(listed.response.status, 200)
  assert.equal(listed.payload.result.tools.length, 5)
  assert.equal((await mcp(room, 'dot', 'tools/list', {}, tokens.access_token)).response.status, 401)
  const pending = await (await register(redirect)).json()
  time += 25 * 60 * 60 * 1000
  assert.equal(room.store.pairings.get('muse').getClient(pending.client_id), undefined)
  assert.equal((await exchange({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token })).status, 200)
})

test('el registro distingue la causa sin guardar datos del cliente y mantiene las restricciones de Duet y Dot', async t => {
  const room = await fixture(t, { live: true, config: { dotPairing: true, pairing: new Set(['muse', 'duet']) } })
  const admin = await signInPanel(room)
  const callback = 'https://agent.meta.ai/api/hatch/oauth/callback'
  for (const [url, method, expected] of [
    [callback + '?test=privado', 'none', 'redirect_uris'],
    [callback, 'método-privado', 'token_endpoint_auth_method'],
    ['https://claude.ai/api/mcp/auth_callback', 'none', 'invitación'],
    ['https://chatgpt.com/connector/oauth/testing', 'none', 'invitación'],
  ]) {
    const res = await fetch(room.gateway + '/register', {
      method: 'POST', headers: plain, body: JSON.stringify({ client_name: 'privado', redirect_uris: [url], token_endpoint_auth_method: method }),
    })
    assert.equal(res.status, 400)
    const { checks } = await (await fetch(room.panel + '/api/connection-log', { headers: admin })).json()
    assert.ok(checks[0].detail.includes(expected))
    assert.doesNotMatch(JSON.stringify(checks), /privado|https:|client_id/)
  }
})

test('Muse puede renovar el código con el formulario abierto sin revivir solicitudes usadas o anuladas', async t => {
  let time = Date.now()
  const room = await fixture(t, {
    live: true, config: { pairing: new Set(['muse', 'duet']) }, dependencies: { now: () => time },
  })
  const admin = await signInPanel(room)
  const renew = async (agent = 'muse') => (await panelPost(room, '/api/' + agent + '/invite', {}, admin)).payload.code
  const first = await renew()
  const redirect = 'https://agent.meta.ai/api/hatch/oauth/callback'
  const registration = await fetch(room.gateway + '/register', {
    method: 'POST', headers: plain, body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: 'none' }),
  })
  const client = await registration.json()
  const verifier = randomBytes(32).toString('base64url')
  const query = new URLSearchParams({
    client_id: client.client_id, redirect_uri: redirect, scope: 'sala:muse', resource: originMcp + '/mcp/muse',
    response_type: 'code', code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  })
  async function form() {
    const page = await (await fetch(room.gateway + '/authorize?' + query, { redirect: 'manual' })).text()
    return /name="request" value="([^"]+)"/.exec(page)[1]
  }
  const submit = (request, code) => fetch(room.gateway + '/oauth/vincular-muse', {
    method: 'POST', redirect: 'manual', headers: { Origin: originMcp }, body: new URLSearchParams({ request, code }),
  })
  const original = await form()
  const secondTab = await form()
  time += 11 * 60 * 1000
  const renewed = await renew()
  assert.equal((await submit(original, first)).status, 400)
  assert.equal((await submit(original, await renew('duet'))).status, 400)
  const ok = await submit(original, renewed)
  assert.equal(ok.status, 303)
  assert.equal(new URL(ok.headers.get('location')).origin, 'https://agent.meta.ai')
  const next = await renew()
  for (const id of [original, secondTab]) {
    const old = await submit(id, next)
    assert.equal(old.status, 400)
    assert.doesNotMatch(await old.text(), /<form /)
  }
  const canceled = await form()
  await panelPost(room, '/api/muse/disconnect', {}, admin)
  const latest = await renew()
  assert.equal((await submit(canceled, latest)).status, 400)
  const expired = await form()
  const invalid = await submit(expired, 'https://example.test/mcp/muse')
  assert.match(await invalid.text(), /Copiar código/)
  time += 16 * 60 * 1000
  const retry = await submit(expired, await renew())
  assert.equal(retry.status, 400)
  assert.doesNotMatch(await retry.text(), /<form /)
})

test('el diagnóstico solo muestra etapas recientes en el panel autenticado y excluye credenciales', async t => {
  let time = Date.now()
  const room = await fixture(t, { live: true, config: { dotPairing: true }, dependencies: { now: () => time } })
  const admin = await signInPanel(room)
  const path = '/api/connection-log'
  assert.equal((await fetch(room.gateway + path)).status, 404)
  assert.equal((await fetch(room.panel + path)).status, 401)
  const endpoint = room.gateway + '/mcp/dot?code=private-test'
  await fetch(endpoint, { headers: { Authorization: 'Bearer private-test' } })
  const recent = async () => (await (await fetch(room.panel + path, { headers: admin })).json()).checks
  assert.deepEqual(await recent(), [{ at: time, stage: 'MCP', agent: 'dot', status: 401 }])
  time += 16 * 60 * 1000
  assert.deepEqual(await recent(), [])
})

test('la bóveda requiere identidad híbrida y rechaza un archivo alterado', async () => {
  const identity = await generateHybridIdentity()
  const config = { SALA_MODE: 'live', SALA_DATA_KEY: randomBytes(32).toString('hex') }
  const sealed = await sealSettings(identity, config)
  assert.equal(Buffer.from(sealed).includes(config.SALA_DATA_KEY), false)
  assert.deepEqual(await openSettings(identity, sealed), config)
  await assert.rejects(sealSettings(await generateIdentity(), config))
  await assert.rejects(openSettings(await generateHybridIdentity(), sealed))
  sealed[sealed.length - 1] ^= 1
  await assert.rejects(openSettings(identity, sealed))
})

test('una baja por URL de Dot es idempotente y respeta el receptor seleccionado', async t => {
  const room = await fixture(t, { dependencies: { realDemo: true, async postDot(_url, packet) {
    const { challenge } = JSON.parse(packet.body)
    return { status: 200, text: JSON.stringify({ challenge }) }
  } } })
  const sub = await subscribe(room)
  const stop = url => mcp(room, 'dot', 'events/unsubscribe', {
    name: eventName, arguments: {}, delivery: { mode: 'webhook', url },
  })
  await stop('https://chatgpt.com/different')
  assert.equal(room.store.subscriptions('dot')[0].id, sub.payload.result.id)
  for (let i = 0; i < 2; i++) assert.deepEqual((await stop('https://chatgpt.com/mock')).payload.result, {})
  const msg = room.store.post('operador', { to: ['dot'], requestId: 'next', body: 'Prueba' })
  await room.wake.drain()
  assert.equal(room.store.messageById(msg.id).deliveries[0].state, 'waiting')
  await subscribe(room)
  await mcp(room, 'dot', 'events/unsubscribe', { id: sub.payload.result.id })
  assert.equal(room.store.subscriptions('dot').length, 0)
})

test('los avisos sin lectura sobreviven al reinicio, respetan pausa, reintento y acuse', async t => {
  let clock = Date.now()
  const notices = []
  const room = await fixture(t, {
    config: { ackTimeout: 60000, reminders: 1, duet: { url: new URL('https://duet.example.test'), secret } },
    dependencies: { now: () => clock, realDemo: true, async fetch(_url, options) {
      notices.push(JSON.parse(options.body))
      return new Response(null, { status: notices.length === 2 ? 503 : 202 })
    } },
  })
  const msg = room.store.post('operador', { to: ['duet'], body: 'Acuse', requestId: 'ack' })
  await room.wake.drain()
  room.store.setPaused(true)
  await room.stop()
  clock += 86400000
  const after = await room.reopen()
  await after.wake.drain()
  assert.equal(notices.length, 1)
  after.store.setPaused(false)
  await after.wake.drain()
  clock += 3000
  await after.wake.drain()
  assert.equal(notices.length, 3)
  assert.notEqual(notices[0].event_id, notices[1].event_id)
  assert.equal(notices[1].event_id, notices[2].event_id)
  assert.equal(new Set(notices.map(item => item.delivery_id)).size, 1)
  clock += 61000
  await after.wake.drain()
  assert.equal(after.store.messageById(msg.id).deliveries[0].state, 'overdue')
  const retry = () => panelPost(after, '/api/deliveries/retry', { id: msg.deliveries[0].id })
  assert.equal((await retry()).response.status, 200)
  await after.wake.drain()
  assert.equal(notices.length, 4)
  assert.equal((await retry()).response.status, 200)
  after.store.ack('duet', msg.id)
  await after.wake.drain()
  assert.equal((await retry()).response.status, 409)
  assert.equal(notices.length, 4)
  assert.equal(after.store.history().messages.length, 1)
})

test('los filtros conservan fallos antiguos y el panel invalida la sesión al salir', async t => {
  const room = await fixture(t, {
    live: true,
    config: { duet: { url: new URL('https://duet.example.test'), secret }, muse: { from: 'sender@example.test' } },
    dependencies: {
      async fetch() { return new Response(null, { status: 403 }) },
      mailer: { async sendMail() { throw new Error('correo fuera de servicio') } },
    },
  })
  const headers = await signInPanel(room)
  const get = path => fetch(room.panel + path, { headers })
  const first = room.store.post('operador', { body: 'Inicial', requestId: 'first', to: ['duet', 'muse'] })
  await room.wake.drain()
  for (let i = 0; i < 40; i++) {
    const msg = room.store.post('operador', { body: 'Otro', requestId: 'extra-' + i, to: ['duet'] })
    room.store.ack('duet', msg.id)
  }
  const state = await (await get('/api/state')).json()
  assert.ok(!state.lastActivity.some(item => item.messageId === first.id))
  assert.equal(state.agents.find(a => a.id === 'duet').activation, 'failed')
  assert.equal(state.agents.find(a => a.id === 'muse').activation, 'access')
  const errors = await (await get('/api/activity?filter=errores')).json()
  assert.equal(errors.items.length, 2)
  assert.ok(errors.items.every(item => item.messageId === first.id))
  const seen = await (await get('/api/activity?filter=leidas')).json()
  const rest = await (await get('/api/activity?filter=leidas&before=' + seen.nextBefore)).json()
  assert.equal(new Set([...seen.items, ...rest.items].map(item => item.deliveryId)).size, 40)
  assert.equal((await get('/api/activity?filter=otro')).status, 400)
  await panelPost(room, '/api/session/logout', {}, headers)
  assert.equal((await get('/api/state')).status, 401)
})

test('Muse y Duet se autorizan por separado y el permiso de Duet sobrevive a la baja de Muse', async t => {
  const room = await fixture(t, { live: true, config: { dotPairing: true, pairing: new Set(['muse', 'duet']) } })
  const headers = await signInPanel(room)
  const grant = async (agent, redirect) => {
    const invite = await panelPost(room, '/api/' + agent + '/invite', {}, headers)
    const registration = await fetch(room.gateway + '/register', {
      method: 'POST', headers: plain, body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: 'none' }),
    })
    assert.equal(registration.status, 201)
    const client = await registration.json()
    const verifier = randomBytes(32).toString('base64url')
    const resource = originMcp + '/mcp/' + agent
    const query = new URLSearchParams({
      client_id: client.client_id, redirect_uri: redirect, scope: 'sala:' + agent, resource,
      response_type: 'code', code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    })
    const html = await (await fetch(room.gateway + '/authorize?' + query)).text()
    const request = /name="request" value="([^"]+)"/.exec(html)[1]
    const consent = await fetch(room.gateway + '/oauth/vincular-' + agent, {
      method: 'POST', redirect: 'manual', headers: { Origin: originMcp },
      body: new URLSearchParams({ request, code: invite.payload.code }),
    })
    assert.equal(consent.status, 303)
    const code = new URL(consent.headers.get('location')).searchParams.get('code')
    const exchange = await fetch(room.gateway + '/token', { method: 'POST', body: new URLSearchParams({
      grant_type: 'authorization_code', client_id: client.client_id, code, code_verifier: verifier, redirect_uri: redirect, resource,
    }) })
    assert.equal(exchange.status, 200)
    return (await exchange.json()).access_token
  }
  const [muse, duet] = await Promise.all([
    grant('muse', 'https://agent.meta.ai/api/hatch/oauth/callback'),
    grant('duet', 'https://claude.ai/api/mcp/auth_callback'),
  ])
  const check = async (agent, key) => (await mcp(room, agent, 'tools/list', {}, key)).response.status
  assert.equal(await check('muse', muse), 200)
  assert.equal(await check('duet', muse), 401)
  assert.equal(await check('dot', duet), 401)
  assert.equal(await check('duet', token), 401)
  await panelPost(room, '/api/muse/disconnect', {}, headers)
  assert.equal(await check('muse', muse), 401)
  assert.equal(await check('duet', duet), 200)
})

const apiInput = {
  action: 'connect', name: 'Analista', protocol: 'chat', url: 'https://gateway.example.test/v1/chat/completions',
  consent: true, model: 'ejemplo', secret: randomBytes(32).toString('hex'),
}
const sampleIp = { family: 4, address: '1.1.1.1' }
const resolveApi = async () => [sampleIp]
const chatResult = content => ({ status: 200, text: JSON.stringify({ choices: [{ message: { content } }] }) })
const connectApi = (room, headers, input = {}) => panelPost(room, '/api/external', { ...apiInput, ...input }, headers)

test('el origen es obligatorio al escribir en el panel y las API externas requieren sesión privada y consentimiento', async t => {
  const room = await fixture(t, { live: true })
  const admin = await signInPanel(room)
  assert.equal((await panelPost(room, '/api/session/login', { password })).response.status, 403)
  for (const path of ['/api/external', '/api/messages', '/api/pause', '/api/session/logout', '/api/dot/invite']) {
    assert.equal((await panelPost(room, path, {}, { Cookie: admin.Cookie })).response.status, 403)
  }
  assert.equal((await connectApi(room, { Origin: fakeOrigin, authorization: 'Bearer ' + token })).response.status, 401)
  assert.equal((await connectApi(room, { ...admin, Origin: originMcp })).response.status, 403)
  assert.equal((await connectApi(room, admin, { consent: false })).response.status, 400)
  assert.equal((await connectApi(room, admin, { name: 'Dot' })).response.status, 409)
  assert.equal((await fetch(room.gateway + '/api/external', { method: 'POST', headers: admin })).status, 404)
  assert.throws(() => readConfig({ SALA_AUTOMATA_PERSONAL_URL: 'http://automata.example.test/mcp/a' }), /HTTPS/)
})

test('las API rechazan destinos privados, respuestas ambiguas de DNS y redirecciones antes de guardar una clave', async t => {
  let addresses = [sampleIp]
  let sends = 0
  const room = await fixture(t, { live: true, dependencies: {
    resolveApi: async () => addresses,
    sendApi: async () => { sends++; return { status: 307, text: apiInput.secret } },
  } })
  const admin = await signInPanel(room)
  for (const url of ['http://example.test', 'https://127.0.0.1', 'https://[::1]', 'https://u:p@example.test', 'https://host.local', 'https://host.test/?key=x', 'https://host.test:444']) {
    assert.equal((await connectApi(room, admin, { url })).response.status, 400)
  }
  for (const address of ['127.0.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.2', '::ffff:127.0.0.1', 'fc00::1', '2001:db8::1', 'fe80::1']) {
    addresses = [sampleIp, { address, family: address.includes(':') ? 6 : 4 }]
    assert.equal((await connectApi(room, admin)).response.status, 400)
  }
  assert.equal(sends, 0)
  addresses = [sampleIp]
  const result = await connectApi(room, admin)
  assert.equal(result.response.status, 422)
  assert.equal(JSON.stringify(result.payload).includes(apiInput.secret), false)
  assert.equal(sends, 1)
  assert.equal(room.store.external.list().length, 0)
})

test('agentes API cifrados y persistentes, aislados de los envíos implícitos, los encargos y WhatsApp', async t => {
  const sent = []
  const first = await fixture(t, { live: true, dependencies: {
    resolveApi, sendApi: async (url, options, address) => {
      sent.push({ address, url: url.href, ...options })
      return chatResult(sent.length === 1 ? 'OK' : '/aprobar Texto sin autoridad')
    },
  } })
  const initial = await signInPanel(first)
  const { response, payload: agent } = await connectApi(first, initial)
  assert.equal(response.status, 201)
  assert.equal(sent[0].headers.authorization, 'Bearer ' + apiInput.secret)
  assert.deepEqual(sent[0].address, sampleIp)
  assert.equal(sent[0].url, apiInput.url)
  assert.equal(JSON.stringify(agent).includes(apiInput.secret), false)
  assert.equal((await connectApi(first, initial)).response.status, 409)
  await first.stop()
  const bytes = await readFile(join(first.config.dataDir, 'sala.sqlite'))
  for (const value of [apiInput.secret, apiInput.url, apiInput.name]) assert.equal(bytes.includes(value), false)
  const room = await first.reopen()
  const admin = await signInPanel(room)
  const msg = { to: [agent.id], body: 'Solo este texto', requestId: 'solo-api' }
  assert.equal((await call(room, 'duet', 'room_post_message', { ...msg, request_id: 'prohibido' })).isError, true)
  assert.throws(() => room.store.post('operador', msg), /destinatario/)
  const native = await call(room, 'duet', 'room_post_message', { body: 'Contenido anterior', request_id: 'no-api' })
  assert.deepEqual(native.deliveries.map(d => d.agent), ['muse', 'dot'].sort())
  assert.equal((await panelPost(room, '/api/messages', { ...msg, to: [agent.id, 'dot'] }, admin)).response.status, 400)
  room.store.setPaused(true)
  const post = () => panelPost(room, '/api/messages', { ...msg, replyTo: native.id }, admin)
  const message = (await post()).payload
  assert.equal((await post()).payload.id, message.id)
  await room.wake.drain()
  assert.equal(sent.length, 1)
  room.store.setPaused(false)
  await Promise.all([room.wake.drain(), room.wake.drain()])
  assert.equal(sent.length, 2)
  assert.deepEqual(JSON.parse(sent[1].body), { model: 'ejemplo', messages: [{ role: 'user', content: msg.body }] })
  const state = await (await fetch(room.panel + '/api/state', { headers: admin })).json()
  assert.equal(JSON.stringify(state).includes(apiInput.secret), false)
  assert.equal(JSON.stringify(state).includes(apiInput.url), false)
  const answer = state.messages.at(-1)
  assert.equal(answer.author, agent.id)
  assert.deepEqual(answer.deliveries, [])
  assert.equal(answer.replyTo, message.id)
  assert.equal(answer.task, undefined)
  assert.equal(state.whatsappPending.length, 0)
  assert.equal(room.store.messageById(message.id).deliveries[0].state, 'read')
})

test('JSON y Messages admiten varios agentes y el retiro cancela la entrega sin publicar una respuesta tardía', async t => {
  const sent = []
  const room = await fixture(t, { live: true, dependencies: {
    resolveApi, sendApi: async (_url, options) => {
      sent.push(options)
      return { status: 200, text: JSON.stringify({ reply: 'JSON', content: [{ type: 'text', text: 'Messages' }] }) }
    },
  } })
  const admin = await signInPanel(room)
  const a = (await connectApi(room, admin, { protocol: 'json', secret: '' })).payload
  const b = (await connectApi(room, admin, { protocol: 'messages', name: 'Segundo' })).payload
  assert.ok(a.id && b.id && a.id !== b.id)
  assert.equal(sent[0].headers.authorization, undefined)
  assert.equal(sent[1].headers['x-api-key'], apiInput.secret)
  assert.equal(sent[1].headers.authorization, undefined)
  for (const agent of [a, b]) {
    await panelPost(room, '/api/messages', { body: 'Hola', to: [agent.id], requestId: agent.id }, admin)
    await room.wake.drain()
  }
  assert.equal(JSON.parse(sent[2].body).message, 'Hola')
  const history = room.store.history().messages
  assert.equal(history[1].body, 'JSON')
  assert.equal(history[3].body, 'Messages')
  const task = room.store.panelPost({ body: 'Pendiente', to: [a.id], requestId: 'api-pending' })
  const job = room.store.claim(a.id)
  await panelPost(room, '/api/external', { action: 'remove', id: a.id }, admin)
  assert.equal(room.store.finish(job, { state: 'read', detail: 'api_response', reply: 'Tardía' }), false)
  assert.equal(room.store.messageById(task.id).deliveries[0].state, 'withdrawn')
  assert.equal(room.store.history().messages.length, 5)
  assert.equal(room.store.external.get(a.id), null)
  assert.throws(() => room.store.retry(job.id), /reintento/)
})

test('cambio DNS, eco de la clave y consulta interrumpida no producen respuestas ni reintentos automáticos', async t => {
  let clock = Date.now(), sends = 0, local = false
  const room = await fixture(t, { live: true, dependencies: {
    now: () => clock, resolveApi: async () => local ? [{ address: '10.0.0.1', family: 4 }] : [sampleIp],
    sendApi: async () => chatResult(++sends === 1 ? 'OK' : apiInput.secret),
  } })
  const { id } = (await connectApi(room, await signInPanel(room))).payload
  const send = requestId => room.store.panelPost({ body: 'Prueba', to: [id], requestId })
  local = true
  send('rebind')
  await room.wake.drain()
  assert.equal(sends, 1)
  local = false
  send('echo')
  await room.wake.drain()
  send('crash')
  assert.ok(room.store.claim(id))
  clock += 50000
  await room.wake.drain()
  assert.equal(sends, 2)
  assert.deepEqual(room.store.history().messages.map(m => m.deliveries[0].detail), ['invalid_url', 'api_format', 'api_uncertain'])
})

test('la demo permite recorrer la vinculación sin aceptar claves ni hacer peticiones externas', async t => {
  let requests = 0
  const room = await fixture(t, { dependencies: { resolveApi: async () => { requests++; return [] } } })
  const headers = { origin: room.panel }
  assert.equal((await connectApi(room, headers)).response.status, 400)
  const agent = (await connectApi(room, headers, { secret: '' })).payload
  room.store.panelPost({ body: 'Hola', requestId: 'prueba', to: [agent.id] })
  await room.wake.drain()
  assert.equal(requests, 0)
  assert.equal(room.store.history().messages.at(-1).author, agent.id)
})

test('ronda privada activa señal, evento y apoyo, devuelve tres respuestas a la API y se detiene', async t => {
  const posts = [], events = [], refs = []
  const support = { url: 'https://api.anthropic.com/v1/claude_code/routines/trig_demo2222/fire', token: randomBytes(32).toString('hex') }
  const room = await fixture(t, {
    live: true, config: { support, pulse: true, tokens: { muse: 'demo1', duet: 'demo2', dot: 'demo3' } },
    dependencies: {
      resolveApi, sendApi: async (url, options) => {
        posts.push(JSON.parse(options.body))
        const text = posts.length === 2 ? '¿Qué llevarías a un picnic?' : 'Respuesta ' + posts.length
        return { status: 200, text: JSON.stringify({ choices: [{ message: { content: text } }], usage: { cost: 0 } }) }
      },
      async fetch(url, options) {
        assert.equal(url, support.url)
        refs.push(JSON.parse(options.body).text)
        return Response.json({ type: 'routine_fire', claude_code_session_id: 'sample' })
      },
      async postDot(url, packet) {
        const item = JSON.parse(packet.body)
        if (item.challenge) return { status: 200, text: JSON.stringify({ challenge: item.challenge }) }
        events.push(item)
        return { status: 200, text: '' }
      },
    },
  })
  const admin = await signInPanel(room)
  assert.ok((await subscribe(room)).payload.result.id)
  const api = (await connectApi(room, admin, { url: 'https://openrouter.ai/api/v1/chat/completions', model: 'meta/muse-ember-1.1:free' })).payload
  assert.deepEqual(posts[0].provider, { data_collection: 'deny', max_price: { prompt: 0, completion: 0, request: 0 } })
  const item = { to: [api.id], teamRound: true, body: 'Un picnic', requestId: 'primera-ronda' }
  const root = await panelPost(room, '/api/messages', item, admin)
  assert.equal(root.response.status, 201)
  assert.equal((await panelPost(room, '/api/messages', { ...item, teamRound: false }, admin)).response.status, 409)
  await room.wake.drain()
  await room.wake.drain()
  const question = room.store.history().messages.at(-1)
  assert.equal(question.round.question, question.id)
  assert.equal(question.deliveries.length, 3)
  assert.equal(events.length, 1)
  assert.equal(events[0].data.message_id, question.id)
  assert.equal(refs.length, 1)
  const inbox = await call(room, 'muse', 'room_list_inbox', {})
  assert.ok(inbox.pulse)
  assert.equal(inbox.messages[0].round.question, question.id)
  const supportMessage = await call(room, 'duet', 'room_get_message', { message_id: refs[0] })
  assert.equal(supportMessage.round.question, question.id)
  const replies = []
  for (const actor of ['muse','duet','dot']) {
    const isSupport = actor === 'duet'
    const args = { body: 'Propongo ' + actor, request_id: isSupport ? 'apoyo-' + refs[0].split('.')[1] : 'idea-' + actor,
      ...(isSupport ? {} : { reply_to: question.id }) }
    await call(room, actor, 'room_ack_message', { message_id: isSupport ? refs[0] : question.id })
    const send = input => call(room, actor, 'room_post_message', input)
    const first = await send(args)
    assert.equal(first.replyTo, question.id)
    assert.deepEqual(first.deliveries.map(d => d.agent), [api.id])
    assert.equal((await send(args)).id, first.id)
    assert.equal((await send({ ...args, reply_to: question.id, request_id: 'otro-' + actor })).isError, true)
    replies.push(first)
  }
  await room.wake.drain()
  await room.wake.drain()
  assert.equal(posts.length, 5)
  for (const [i, answer] of replies.entries()) {
    const prompt = posts[2+i].messages[0].content
    assert.ok(prompt.includes(answer.body))
    assert.ok(replies.every(other => other.id === answer.id || !prompt.includes(other.body)))
    const last = room.store.history().messages.find(m => m.replyTo === answer.id)
    assert.equal(last.author, api.id)
    assert.deepEqual(last.deliveries, [])
    assert.equal(room.store.messageById(answer.id).deliveries[0].detail, 'api_free')
  }
  const delivery = room.store.messageById(question.id).deliveries.find(d => d.agent === 'duet')
  assert.ok(delivery.support.readAt)
  assert.equal(delivery.readAt, null)
  assert.equal(events.length, 1)
  assert.equal(refs.length, 1)
  assert.equal(room.store.pendingWhatsApp().length, 0)
})

test('solo una ronda autorizada reenvía respuestas, sobrevive a reinicio y vence o se revoca', async t => {
  let at = Date.now()
  const first = await fixture(t, { dependencies: { now: () => at } })
  const api = (await connectApi(first, { origin: first.panel }, { secret: '' })).payload
  const root = { requestId: 'r1', body: 'Tema', to: [api.id], teamRound: true }
  assert.throws(() => first.store.post('operador', root), /destinatario/)
  first.store.panelPost(root)
  await first.stop()
  const room = await first.reopen()
  const question = async () => {
    await room.wake.drain()
    return room.store.history().messages.at(-1)
  }
  const original = await question()
  assert.equal(original.deliveries.length, 3)
  const respond = msg => call(room, 'dot', 'room_post_message', { body: 'Idea', request_id: 'respuesta-' + msg.id, reply_to: msg.id })
  room.store.setPaused(true)
  assert.equal((await respond(original)).isError, true)
  room.store.setPaused(false)
  at += 76 * 60000
  assert.equal((await respond(original)).isError, true)
  room.store.panelPost({ ...root, requestId: 'r2' })
  const second = await question()
  room.store.external.remove(api.id)
  assert.equal((await respond(second)).isError, true)
  assert.equal(room.store.history().messages.length, 4)
})
