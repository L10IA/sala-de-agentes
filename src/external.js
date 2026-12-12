import { randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { request } from 'node:https'
import { isIP } from 'node:net'
import ipaddr from 'ipaddr.js'
import { agentLabel, Problem } from './core.js'

const invalid = () => new Problem(400, 'Usa la URL HTTPS completa de un dominio público, sin claves, parámetros ni puertos especiales.', 'invalid_url')
const networkError = () => new Problem(502, 'No se pudo confirmar la respuesta. Revisa el dominio y el certificado antes de reintentar.', 'api_network')
const error = (message, reason) => new Problem(422, message, reason)
const formats = new Set(['chat', 'json', 'messages'])

function target(value) {
  if (typeof value !== 'string' || value.length > 1024 || !/^https:\/\/[^@?#\\\s]+$/i.test(value)) throw invalid()
  let url
  try { url = new URL(value) } catch { throw invalid() }
  const host = url.hostname
  if (url.port || isIP(host) || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host) ||
      /\.(?:internal|localhost|local|lan|home|onion|arpa)$/.test(host)) throw invalid()
  return url
}

function globalAddress(address) {
  try {
    const ip = ipaddr.parse(address)
    if (ip.range() !== 'unicast') return false
    if (ip.kind() === 'ipv6') return ip.match(ipaddr.parse('2000::'), 3) && !ip.match(ipaddr.parse('3fff::'), 20)
    return !ip.match(ipaddr.parse('168.63.129.16'), 32)
  } catch { return false }
}

// Use a fresh connection to exactly one checked address. TLS still verifies the original hostname.
function pinned(url, options, address, signal, maxBytes) {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: 'POST', agent: false, signal, headers: options.headers, minVersion: 'TLSv1.2',
      rejectUnauthorized: true, servername: url.hostname,
      lookup(_host, opts, done) {
        if (opts.all) done(null, [address])
        else done(null, address.address, address.family)
      },
    }, res => {
      let total = 0
      const chunks = []
      res.on('error', reject)
      res.on('data', chunk => {
        total += chunk.length
        if (total > maxBytes) {
          reject(networkError())
          res.destroy()
        } else chunks.push(chunk)
      })
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString() }))
    })
    req.on('error', reject)
    req.end(options.body)
  })
}

export async function publicPost(url, options, { resolve = lookup, send = pinned, timeout = 9000, maxBytes = 8192, cancel } = {}) {
  const deadline = AbortSignal.timeout(timeout)
  const signal = cancel ? AbortSignal.any([cancel, deadline]) : deadline
  signal.throwIfAborted()
  const addresses = await Promise.race([
    resolve(url.hostname, { all: true, verbatim: true }),
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(networkError()), { once: true })),
  ])
  if (!addresses.length || !addresses.every(({ address }) => globalAddress(address))) throw invalid()
  signal.throwIfAborted()
  return send(url, options, addresses.find(entry => entry.family === 4) ?? addresses[0], signal, maxBytes)
}

function validate(input, demo) {
  const { name, protocol, model = '', secret = '', url, consent } = input
  if (consent !== true) throw new Problem(400, 'Confirma el destino y la prueba antes de continuar.')
  if (typeof name !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,31}$/u.test(name) || name !== name.trim()) {
    throw new Problem(400, 'Usa un nombre de hasta 32 caracteres con letras, números o espacios.')
  }
  if (!formats.has(protocol)) throw new Problem(400, 'Elige el formato de tu proveedor.')
  if (typeof model !== 'string' || (protocol !== 'json' && !/^[\w.:/-]{1,128}$/.test(model))) {
    throw new Problem(400, 'Escribe el identificador del modelo tal como aparece en tu proveedor.')
  }
  if (typeof secret !== 'string' || (secret && !/^[\x21-\x7e]{1,2048}$/.test(secret)) || (demo && secret)) {
    throw new Problem(400, demo ? 'La demo no admite claves.' : 'Pega solo la clave, sin espacios ni el prefijo Bearer.')
  }
  if (!demo && !secret && protocol !== 'json') throw new Problem(400, 'Falta la clave de API del proveedor.')
  return { name, protocol, model: protocol === 'json' ? '' : model, secret, url: target(url).href }
}

async function invoke(entry, text, id, dependencies, cancel) {
  const { url, protocol, model, secret } = entry
  const headers = { 'content-type': 'application/json', accept: 'application/json' }
  let payload = { message: text, request_id: id }
  if (protocol !== 'json') payload = { model, messages: [{ role: 'user', content: text }] }
  const freeRoute = protocol === 'chat' && url === 'https://openrouter.ai/api/v1/chat/completions' &&
    (model.endsWith(':free') || model === 'openrouter/free')
  if (freeRoute) {
    payload.provider = { data_collection: 'deny', max_price: { prompt: 0, completion: 0, request: 0 } }
    payload.max_tokens = 4096
    if (model === 'meta/muse-ember-1.1:free') payload.reasoning = { effort: 'low', exclude: true }
  }
  if (protocol === 'messages') {
    headers['anthropic-version'] = '2023-06-01'
    headers['x-api-key'] = secret
    payload.max_tokens = 2048
  } else if (secret) headers.authorization = 'Bearer ' + secret
  let response
  try {
    response = await publicPost(target(url), { headers, body: JSON.stringify(payload) }, {
      resolve: dependencies.resolveApi, send: dependencies.sendApi, timeout: 35000, maxBytes: 131072, cancel,
    })
  } catch (e) { throw e instanceof Problem ? e : networkError() }
  const { status } = response
  if ([401, 403].includes(status)) throw error('El proveedor rechazó la clave. Comprueba los permisos y el modelo.', 'api_auth')
  if (status === 429) throw error('El proveedor alcanzó su límite. Revisa tu saldo o espera antes de reintentar.', 'api_limit')
  if (status < 200 || status >= 300) throw error('El proveedor rechazó la consulta. Revisa la URL completa y el modelo. No seguimos redirecciones.', 'api_status')
  let data
  try { data = JSON.parse(response.text) } catch { /* Report only a fixed, safe message. */ }
  const reply = protocol === 'chat' ? data?.choices?.[0]?.message?.content :
    protocol === 'messages' ? (Array.isArray(data?.content) && data.content.find(block => block?.type === 'text')?.text) : data?.reply
  if (typeof reply !== 'string' || !reply.trim() || reply.length > 12000 || (secret && reply.includes(secret))) {
    throw error('La respuesta no es válida. Verifica el formato y pide una respuesta de hasta 12 000 caracteres.', 'api_format')
  }
  return { text: reply.trim(), zeroCost: freeRoute && data?.usage?.cost === 0 }
}

export function makeApiWorker(config, store, dependencies) {
  const running = new Map()
  let connecting = false
  async function connect(input, authorized) {
    if (connecting) throw new Problem(409, 'Hay una prueba en curso. Espera a que termine.')
    const entry = validate(input, config.demo)
    store.external.checkName(entry.name)
    connecting = true
    try {
      if (!config.demo) await invoke(entry, 'Prueba de conexión. Responde únicamente OK, sin ejecutar acciones.', randomUUID(), dependencies)
      if (!authorized()) throw new Problem(401, 'Tu sesión terminó. Vuelve a iniciar sesión.')
      return store.external.add(entry)
    } finally { connecting = false }
  }
  async function deliver(job) {
    const abort = new AbortController()
    running.set(job.agent, abort)
    try {
      const entry = store.external.get(job.agent)
      if (!entry) return { state: 'withdrawn', detail: 'api_removed' }
      const text = store.rounds.prompt(job)
      const result = config.demo ? { text: 'Prueba local completada. Tu mensaje se quedó en la demostración.' } :
        await invoke(entry, text, job.id, dependencies, abort.signal)
      return { state: 'read', detail: config.demo ? 'demo' : result.zeroCost ? 'api_free' : 'api_response', reply: result.text }
    } catch (e) {
      return { state: 'failed', detail: e instanceof Problem ? (e.reason ?? 'api_network') : 'api_network' }
    } finally { running.delete(job.agent) }
  }
  return { connect, deliver, cancel: id => running.get(id)?.abort() }
}

export function makeExternalStore({ db, vault, write, audit, now }) {
  db.exec('CREATE TABLE IF NOT EXISTS external_agents (id TEXT PRIMARY KEY, settings TEXT NOT NULL)')
  function get(id) {
    const row = db.prepare('SELECT settings FROM external_agents WHERE id = ?').get(id)
    return row ? vault.open('external:' + id, row.settings) : null
  }
  function ids() { return db.prepare('SELECT id FROM external_agents').all().map(row => row.id) }
  function view(id, entry) {
    return { id, name: entry.name, protocol: entry.protocol, host: new URL(entry.url).hostname, model: entry.model }
  }
  function list() { return ids().map(id => view(id, get(id))) }
  function checkName(name) {
    const reserved = [...Object.values(agentLabel), ...Object.keys(agentLabel), 'Todos', 'Sistema', 'Admin', 'Equipo', ...list().map(item => item.name)]
    if (reserved.some(value => name.localeCompare(value, 'es', { sensitivity: 'base' }) === 0)) {
      throw new Problem(409, 'Ese nombre ya se usa. Elige otro para distinguir al agente.')
    }
  }
  function add(entry) {
    return write(() => {
      checkName(entry.name)
      const id = 'api-' + randomUUID()
      db.prepare('INSERT INTO external_agents VALUES (?, ?)').run(id, vault.seal('external:' + id, entry))
      audit('api_added', id, null, null)
      return view(id, entry)
    })
  }
  function remove(id) {
    return write(() => {
      if (!db.prepare('DELETE FROM external_agents WHERE id = ?').run(id).changes) throw new Problem(404, 'El agente ya no está conectado.')
      const rows = db.prepare("UPDATE deliveries SET state = 'withdrawn', detail = 'api_removed', updated_ms = ?, lease_ms = NULL WHERE agent = ? AND ack_ms IS NULL RETURNING id").all(now(), id)
      for (const row of rows) audit('withdrawn', id, row.id, 'api_removed')
      audit('api_removed', id, null, null)
      return { removed: true }
    })
  }
  return { get, list, ids, checkName, add, remove }
}
