import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { Webhook } from 'standardwebhooks'
import { agentIds, agents, identifier, plainObject, Problem, sameSecret } from './core.js'
import { makeAuth } from './auth.js'
import { makeMcp } from './mcp.js'
import { openStore } from './store.js'
import { makeWake } from './wake.js'
import { makeAutomata } from './automata.js'
import { seedDemo } from './demo.js'
import { makeOAuth, registrationInfo } from './oauth.js'
import { createServer as createHttpsServer } from 'node:https'

const cacheHeaders = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
}
const panelHeaders = {
  ...cacheHeaders,
  'content-security-policy': "default-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self'; style-src 'self'; font-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
}
const staticFiles = new Map([
  ['/', ['../web/index.html', 'text/html; charset=utf-8']],
  ['/agora.svg', ['../web/agora.svg', 'image/svg+xml']],
  ['/tokens.css', ['../web/tokens.css', 'text/css; charset=utf-8']],
  ['/styles.css', ['../web/styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['../web/app.js', 'application/javascript; charset=utf-8']],
  ['/connections.js', ['../web/connections.js', 'application/javascript; charset=utf-8']],
  ['/public-sans.woff2', ['../node_modules/@fontsource-variable/public-sans/files/public-sans-latin-wght-normal.woff2', 'font/woff2']],
])

function json(res, status, value, headers = {}) {
  res.writeHead(status, { ...cacheHeaders, 'content-type': 'application/json; charset=utf-8', ...headers })
  res.end(JSON.stringify(value))
}

async function body(req, max = 64000) {
  if (req.headers['content-type']?.toLowerCase().split(';')[0].trim() !== 'application/json') {
    throw new Problem(415, 'Usa application/json.')
  }
  if (Number(req.headers['content-length']) > max) throw new Problem(413, 'Solicitud demasiado grande.')
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > max) throw new Problem(413, 'Solicitud demasiado grande.')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function decode(text) {
  try { return JSON.parse(text) } catch { throw new Problem(400, 'JSON no válido.') }
}

function endpoint(req) {
  const target = req.url
  if (typeof target !== 'string' || !target.startsWith('/') || target.startsWith('//')) {
    throw new Problem(400, 'Ruta no válida.')
  }
  return new URL(target, 'http://local')
}

function samePanelOrigin(req, config, actualPort) {
  const origin = req.headers.origin
  const allowed = config.panelOrigin ?? `http://${req.headers.host}`
  if (origin && origin !== allowed) throw new Problem(403, 'El origen del panel no está autorizado.')
  if (config.demo && ![config.panelHost, '127.0.0.1', 'localhost', '[::1]'].some(host => {
    const expected = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
    return req.headers.host === `${expected}:${actualPort}`
  })) throw new Problem(403, 'El panel de muestra requiere una dirección local.')
}

function numericParameter(value, max) {
  if (!/^[1-9]\d*$/.test(value)) throw new Problem(400, 'Paginación no válida.')
  const result = Number(value)
  if (!Number.isSafeInteger(result) || result > max) throw new Problem(400, 'Paginación no válida.')
  return result
}

function agentState(store, config) {
  const counts = store.counts()
  return agents.map(agent => {
    const id = agent.id
    const pairing = store.pairings.get(id)?.status()
    const data = counts[id]
    const access = pairing ? pairing.linked : Boolean(config.tokens[id] || config.oauth?.subjects?.[id])
    const pulse = id === 'muse' && config.pulse && !config.museWebhook && !config.muse
    const support = id === 'duet' && config.support && !config.duet
    const route = support ? 'Duet + Claude Code' : pulse ? 'Señal firmada de Muse' :
      (id === 'muse' && config.museWebhook) || (id === 'duet' && config.duet) ? 'Webhook firmado' : agent.route
    const subscription = id === 'dot' ? store.subscriptions('dot')[0] : null
    const configured = id === 'dot' ? subscription : id === 'muse' ? config.muse || config.museWebhook : config.duet
    let activation = 'configured'
    if (config.demo) activation = 'simulated'
    else if (!access) activation = 'access'
    else if (pulse) activation = 'pulse'
    else if (support) activation = data.failed ? 'failed' : 'support'
    else if (!configured) activation = { muse: 'setup', duet: 'inbox', dot: 'unsubscribed' }[id]
    else if (data.failed) activation = 'failed'
    else if (data.overdue) activation = 'overdue'
    else if (data.lastRead && data.lastRead >= (pairing?.linkedAt ?? 0)) activation = 'confirmed'
    return {
      ...agent, ...data, route, activation, access, pairing,
      subscriptionExpiresAt: subscription?.expiresAt ?? null,
      whatsappReady: Boolean(!config.demo && config.automata[id]),
    }
  })
}

function listen(server, host, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      resolve(server.address().port)
    })
  })
}

export function buildRoom(config, dependencies = {}) {
  const now = dependencies.now ?? Date.now
  const store = openStore(config, now)
  if (config.demo && dependencies.seed !== false) seedDemo(store)
  let oauth
  const auth = makeAuth(config, now, () => oauth)
  const loginFailures = new Map()
  // Only fixed stage labels and status codes. Keep traffic out of SQLite and
  // never store URLs, cookies, OAuth parameters, IP addresses or MCP payloads.
  const checks = []
  function record(stage, agent, status, detail) {
    checks.unshift({ at: now(), stage, agent, status, ...(detail ? { detail } : {}) })
    if (checks.length > 30) checks.pop()
  }
  const stages = new Map([
    ['mcp/', 'MCP'], ['.well-known/oauth-protected-resource/mcp/', 'Metadatos MCP'],
    ['oauth/vincular-', 'Código de vinculación'], ['/.well-known/oauth-authorization-server', 'Metadatos OAuth'],
    ['/register', 'Registro del conector'], ['/authorize', 'Formulario OAuth'], ['/token', 'Canje OAuth'],
  ])
  function traceConnector(path, req, res) {
    const route = /^\/(mcp\/|\.well-known\/oauth-protected-resource\/mcp\/|oauth\/vincular-)(muse|duet|dot)\/?$/.exec(path)
    const stage = stages.get(route?.[1] ?? path)
    if (!stage) return
    res.once('finish', () => {
      if (path === '/register') {
        const { agent, detail } = registrationInfo(req.body, res.statusCode, store.pairings)
        record(stage, agent, res.statusCode, detail)
        return
      }
      const rejected = res.statusCode === 302 && /[?&]error=/.test(String(res.getHeader('location')))
      record(stage, route?.[2] ?? null, rejected ? 'Error de autorización' : res.statusCode)
    })
  }
  function eventCheck(code) {
    record('MCP Events', 'dot', code)
    dependencies.onEventCheck?.(code)
  }
  const wake = makeWake(config, store, { ...dependencies, onEventCheck: eventCheck })
  const automata = makeAutomata(config, store, dependencies)
  const mcp = makeMcp(store, wake, automata)
  const signingSecret = config.ingressSecret ?? store.demoSecret
  const ingress = signingSecret && new Webhook(signingSecret)
  const streams = new Set()
  let panelPort
  let connectorPort

  function broadcast() {
    for (const stream of streams) {
      if (stream.writableLength > 32000) stream.destroy()
      else stream.write('event: change\ndata: {}\n\n')
    }
  }
  store.changes.on('change', broadcast)

  async function panel(req, res) {
    const url = endpoint(req)
    const path = url.pathname
    samePanelOrigin(req, config, panelPort)
    if (req.method === 'GET' && staticFiles.has(path)) {
      const [file, type] = staticFiles.get(path)
      const content = await readFile(new URL(file, import.meta.url))
      res.writeHead(200, { ...panelHeaders, 'content-type': type, ...(path === '/' ? {} : { 'cache-control': 'private, max-age=60' }) })
      return res.end(content)
    }
    if (req.method === 'GET' && path === '/api/session') {
      return json(res, 200, { authenticated: auth.panel(req), demo: config.demo })
    }
    if (req.method === 'POST' && path === '/api/session/login') {
      if (!config.demo && !req.headers.origin) throw new Problem(403, 'Inicia sesión desde el panel privado.')
      const address = req.socket.remoteAddress
      for (const [key, entry] of loginFailures) if (entry.until <= now()) loginFailures.delete(key)
      const attempts = loginFailures.get(address) ?? { count: 0, until: now() + 60000 }
      if (attempts.count >= 8) throw new Problem(429, 'Demasiados intentos. Espera un minuto.')
      const { password } = plainObject(decode(await body(req, 2000)))
      if (!config.demo && !sameSecret(password, config.adminPassword)) {
        attempts.count++
        loginFailures.set(address, attempts)
        throw new Problem(401, 'Contraseña incorrecta.')
      }
      loginFailures.delete(address)
      return json(res, 200, { authenticated: true, demo: config.demo }, { 'set-cookie': auth.loginCookie() })
    }
    if (!auth.panel(req)) throw new Problem(401, 'Inicia sesión para abrir la sala.')
    if (req.method === 'POST' && !config.demo && !req.headers.origin) {
      throw new Problem(403, 'Realiza esta operación desde el panel privado.')
    }
    if (req.method === 'POST' && path === '/api/external') {
      if (!req.headers.origin) throw new Problem(403, 'Usa Conexiones en el panel privado.')
      const input = plainObject(decode(await body(req, 8192)))
      if (input.action === 'remove') {
        const result = store.external.remove(identifier(input.id))
        wake.cancelApi(input.id)
        return json(res, 200, result)
      }
      if (input.action !== 'connect') throw new Problem(400, 'Operación de conexión desconocida.')
      return json(res, 201, await wake.connect(input, () => auth.panel(req)))
    }
    if (path === '/api/tasks' && req.method === 'GET') {
      const id = url.searchParams.get('id')
      return json(res, 200, id === null ? store.tasks.list() : store.tasks.detail(id))
    }
    if (path === '/api/tasks' && req.method === 'POST') {
      if (!req.headers.origin) throw new Problem(403, 'Gestiona los encargos desde el panel privado.')
      const event = store.tasks.operate(decode(await body(req)))
      return json(res, 200, store.tasks.detail(event.task.id))
    }
    if (req.method === 'POST' && path === '/api/whatsapp/decision' && !config.demo) {
      if (!req.headers.origin) throw new Problem(403, 'Decide desde el panel privado.')
      return json(res, 200, await automata.decide(decode(await body(req, 1500))))
    }
    if (req.method === 'POST' && path === '/api/whatsapp' && automata.manage) {
      if (!req.headers.origin) throw new Problem(403, 'Abre la vinculación en el panel privado.')
      const input = plainObject(decode(await body(req, 1500)))
      try {
        return json(res, 200, await automata.manage(input))
      } finally {
        if (['authorize', 'revoke'].includes(input.action)) broadcast()
      }
    }
    if (req.method === 'GET' && path === '/api/connection-log') {
      return json(res, 200, { checks: checks.filter(item => item.at >= now() - 15 * 60000) })
    }
    if (req.method === 'POST' && path === '/api/session/logout') {
      return json(res, 200, { authenticated: false }, { 'set-cookie': auth.logoutCookie(req) })
    }
    if (req.method === 'GET' && path === '/api/state') {
      return json(res, 200, {
        demo: config.demo, paused: store.paused(), agents: agentState(store, config), whatsappLocal: !!automata.manage,
        ownerNotes: config.allowOwnerNotes && !!automata.manage,
        whatsappPending: store.pendingWhatsApp(), external: store.external.list(),
        mcpBase: config.mcpOrigin ?? (config.demo ? 'http://127.0.0.1:' + connectorPort : null),
        ingress: Boolean(ingress), totals: store.totals(),
        dotPairing: store.pairings.get('dot')?.status() ?? null,
        protection: { vault: Boolean(config.sealed), panel: config.tls ? 'hybrid' : null, connector: config.tls?.connector ?? null },
        ackMinutes: config.ackTimeout / 60000, reminders: config.reminders,
        lastActivity: store.activity().items, ...store.history(),
      })
    }
    if (req.method === 'GET' && path === '/api/activity') {
      const cursor = url.searchParams.get('before')
      const before = cursor === null ? undefined : numericParameter(cursor, Number.MAX_SAFE_INTEGER)
      return json(res, 200, store.activity(url.searchParams.get('filter') ?? 'todas', before))
    }
    if (req.method === 'GET' && path === '/api/history') {
      const before = numericParameter(url.searchParams.get('before'), Number.MAX_SAFE_INTEGER)
      return json(res, 200, store.history({ before }))
    }
    if (req.method === 'GET' && path === '/api/stream') {
      res.writeHead(200, { ...cacheHeaders, 'content-type': 'text/event-stream', 'x-accel-buffering': 'no' })
      res.write('event: change\ndata: {}\n\n')
      streams.add(res)
      const heartbeat = setInterval(() => {
        if (!auth.panel(req)) res.end()
        else res.write(': keepalive\n\n')
      }, 20000)
      res.on('close', () => { clearInterval(heartbeat); streams.delete(res) })
      return
    }
    if (req.method === 'POST' && path === '/api/messages') {
      return json(res, 201, store.panelPost(decode(await body(req))))
    }
    if (req.method === 'POST' && path === '/api/pause') {
      const { paused } = plainObject(decode(await body(req, 2000)))
      if (typeof paused !== 'boolean') throw new Problem(400, 'Indica si la sala queda en pausa.')
      return json(res, 200, { paused: store.setPaused(paused) })
    }
    if (req.method === 'POST' && path === '/api/deliveries/retry') {
      const { id } = plainObject(decode(await body(req, 2000)))
      return json(res, 200, store.retry(identifier(id)))
    }
    const operation = /^\/api\/(muse|duet|dot)\/(invite|disconnect)$/.exec(path)
    if (req.method === 'POST' && operation && store.pairings.has(operation[1])) {
      await body(req, 2000)
      const pairing = store.pairings.get(operation[1])
      if (operation[2] === 'invite') return json(res, 201, pairing.invite())
      return json(res, 200, pairing.disconnect())
    }
    throw new Problem(404, 'Ruta no disponible.')
  }

  async function connector(req, res) {
    const path = endpoint(req).pathname
    traceConnector(path, req, res)
    if (config.demo) samePanelOrigin(req, { panelOrigin: config.mcpOrigin, panelHost: config.mcpHost, demo: true }, connectorPort)
    if (req.method === 'GET' && path === '/healthz') return json(res, 200, { ok: true })
    if (wake.pulse && req.method === 'GET' && path === '/pulse/v1') {
      return json(res, 200, wake.pulse.poll(req.headers['x-agora-cursor']))
    }
    if (path === '/agora.svg' && req.method === 'GET') {
      res.writeHead(200, { ...cacheHeaders, 'content-type': 'image/svg+xml' })
      return res.end(await readFile(new URL('../web/agora.svg', import.meta.url)))
    }
    if (oauth?.routes.has(path)) return oauth.app(req, res)
    if (req.method === 'POST' && path === '/hooks/messages' && ingress) {
      const raw = await body(req)
      let item
      try { item = plainObject(ingress.verify(raw, req.headers)) }
      catch { throw new Problem(401, 'Firma del webhook no válida.') }
      const message = store.post('operador', {
        body: item.body, to: item.to ?? [...agentIds], replyTo: item.reply_to,
        requestId: identifier(req.headers['webhook-id']),
      })
      return json(res, 202, { message_id: message.id, deliveries: message.deliveries })
    }
    const discovery = /^\/\.well-known\/oauth-protected-resource\/mcp\/([a-z]+)$/.exec(path)
    if (req.method === 'GET' && discovery && agentIds.has(discovery[1]) && auth.hasOAuth(discovery[1])) {
      return json(res, 200, auth.oauthInfo(discovery[1]))
    }
    const match = /^\/mcp\/([a-z]+)\/?$/.exec(path)
    if (!match || !agentIds.has(match[1])) throw new Problem(404, 'Ruta no disponible.')
    const id = match[1]
    const principal = await auth.agent(id, req)
    if (!principal) {
      return json(res, 401, { error: 'Autenticación requerida.' }, { 'www-authenticate': auth.challenge(id) })
    }
    if (req.method !== 'POST') {
      return json(res, 405, { error: 'Este endpoint MCP usa POST.' }, { allow: 'POST' })
    }
    const raw = await body(req, 262144)
    let request
    try { request = JSON.parse(raw) } catch {
      return json(res, 200, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON no válido.' } })
    }
    if (principal.linkId && store.pairings.get(id)?.activeLinkId() !== principal.linkId) {
      throw new Problem(401, 'Vinculación revocada.')
    }
    if (id === 'dot' && request?.method === 'events/subscribe') eventCheck('subscribe_received')
    if (id === 'dot' && request?.method === 'events/list') record('MCP Events', id, 'events_list')
    const answer = await mcp.handle(id, request, principal, auth.hasOAuth(id))
    if (id === 'dot' && request?.method === 'events/subscribe' && answer?.error) eventCheck('subscribe_failed')
    if (request?.method === 'tools/call' && ['room_list_inbox', 'room_ack_message', 'room_get_message'].includes(request.params?.name)) {
      record(request.params.name, id, answer?.error || answer?.result?.isError ? 'Error' : 'OK')
    }
    if (answer === null) {
      res.writeHead(202, cacheHeaders)
      return res.end()
    }
    return json(res, 200, answer)
  }

  function serve(fn, strict) {
    const options = { requestTimeout: 25000, headersTimeout: 12000 }
    if (!config.tls) return createServer(options, handler(fn))
    return createHttpsServer({
      ...options, cert: config.tls.cert, key: config.tls.key, minVersion: 'TLSv1.3',
      ecdhCurve: strict ? 'X25519MLKEM768' : 'X25519MLKEM768:X25519:prime256v1',
      honorCipherOrder: true,
    }, handler(fn))
  }
  const handler = fn => (req, res) => {
    void fn(req, res).catch(error => {
      if (res.headersSent) return res.end()
      const status = error instanceof Problem ? error.status : 500
      if (status === 500) dependencies.onError?.('Error interno de la sala.')
      return json(res, status, { error: status === 500 ? 'Error interno de la sala.' : error.message })
    })
  }
  const panelServer = serve(panel, true)
  const connectorServer = serve(connector, config.tls?.connector === 'strict')
  connectorServer.on('tlsClientError', error => {
    if (error.code === 'ERR_SSL_NO_SUITABLE_KEY_SHARE') record('TLS', null, 'Sin grupo de claves compatible')
    else if (error.code === 'ERR_SSL_UNSUPPORTED_PROTOCOL') record('TLS', null, 'Versión incompatible')
    else record('TLS', null, 'Conexión interrumpida')
  })
  let stopping
  function stop() {
    if (stopping) return stopping
    stopping = (async () => {
      for (const res of streams) res.end()
      await Promise.all([panelServer, connectorServer].map(server => new Promise(resolve => {
        server.close(resolve)
        server.closeAllConnections()
      })))
      store.changes.off('change', broadcast)
      await wake.stop()
      store.close()
    })()
    return stopping
  }

  async function start() {
    try {
      panelPort = await listen(panelServer, config.panelHost, config.panelPort)
      connectorPort = await listen(connectorServer, config.mcpHost, config.mcpPort)
      if (store.pairings.size) oauth = makeOAuth(new URL(config.mcpOrigin ?? 'http://127.0.0.1:' + connectorPort), store.pairings)
      if (dependencies.worker !== false) wake.start()
      if (automata.manage && dependencies.whatsappLog) {
        void automata.manage({ action: 'status', line: 'personal' })
          .then(() => dependencies.whatsappLog('local_ready'), () => dependencies.whatsappLog('local_pending'))
      }
      return { panelPort, mcpPort: connectorPort }
    } catch (error) {
      await stop()
      throw error
    }
  }

  return { start, stop, store, wake }
}
