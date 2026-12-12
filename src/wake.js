import { randomBytes, randomUUID } from 'node:crypto'
import { makeApiWorker, publicPost } from './external.js'
import nodemailer from 'nodemailer'
import { Webhook } from 'standardwebhooks'
import { makePulse } from './pulse.js'
import { agentIds, eventName, identifier, plainObject, Problem, sameSecret, sha256 } from './core.js'

const day = 24 * 60 * 60 * 1000
const minute = 60 * 1000
const validKey = /^whsec_[A-Za-z0-9+/=_-]+$/
const jsonHeaders = { 'content-type': 'application/json' }

function callbackUrl(value, origins, allowOpenAIHosts = false) {
  let url
  try { url = new URL(value) } catch { throw new Problem(400, 'URL de callback no válida.', 'invalid_url') }
  // Only the default provider policy can accept hosted OpenAI callbacks.
  // An operator-supplied list always means exact origins, without extensions.
  const hosted = allowOpenAIHosts && !url.port &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+openai\.com$/.test(url.hostname)
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || !(origins.has(url.origin) || hosted)) {
    throw new Problem(400, 'El origen del callback no está autorizado.', 'invalid_url')
  }
  return url
}

async function postDot(url, item, origins, allowOpenAIHosts) {
  const target = callbackUrl(url, origins, allowOpenAIHosts)
  return publicPost(target, item)
}

export function signedRequest(secret, id, payload, now = Date.now(), headers = {}) {
  const body = JSON.stringify(payload)
  return {
    body,
    headers: {
      ...jsonHeaders,
      'webhook-id': id,
      'webhook-timestamp': String(Math.floor(now / 1000)),
      'webhook-signature': new Webhook(secret).sign(id, new Date(now), body),
      ...headers,
    },
  }
}

function mailTransport(config) {
  if (!config) return null
  return nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.port === 465,
    requireTLS: true,
    ...(config.user ? { auth: { user: config.user, pass: config.password } } : {}),
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 10000,
    disableFileAccess: true,
    disableUrlAccess: true,
  })
}

function httpResult(response, channel) {
  if (response.status >= 200 && response.status < 300) return { state: 'notified', detail: channel }
  const transient = response.status >= 500 || [408, 425, 429].includes(response.status)
  return { state: transient ? 'transient' : 'failed', detail: `${channel}_http_${response.status}` }
}

const eventShape = {
  name: eventName,
  description: 'Llegó un mensaje destinado a Dot en Ágora Sala de Agentes. El evento incluye su identificador.',
  delivery: ['webhook'],
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  payloadSchema: {
    type: 'object',
    properties: { message_id: { type: 'string' }, delivery_id: { type: 'string' }, room: { type: 'string' } },
    required: ['message_id', 'delivery_id', 'room'],
    additionalProperties: false,
  },
}

export function makeWake(config, store, dependencies = {}) {
  const now = dependencies.now ?? Date.now
  const pulse = makePulse(config, store, now)
  const external = makeApiWorker(config, store, dependencies)
  const verification = new Map()
  const trace = dependencies.onEventCheck ?? (() => {})
  const sendDot = dependencies.postDot ?? postDot
  const sendHttp = dependencies.fetch ?? fetch
  const mailer = dependencies.mailer ?? mailTransport(config.muse)

  function listEvents(id) {
    return { events: id === 'dot' ? [eventShape] : [] }
  }

  async function subscribe(id, input, principal) {
    if (id !== 'dot') throw new Problem(403, 'La suscripción de la sala corresponde a Dot.')
    const { name, arguments: args = {}, delivery, ttlMs } = plainObject(input)
    if (name !== eventName || Object.keys(plainObject(args ?? {})).length || delivery?.mode !== 'webhook') {
      trace('event_shape')
      throw new Problem(400, 'Suscripción de eventos inválida.')
    }
    if (ttlMs != null && (!Number.isSafeInteger(ttlMs) || ttlMs <= 0)) {
      trace('event_ttl')
      throw new Problem(400, 'Vigencia inválida.')
    }
    const secret = delivery.secret
    const keyLength = typeof secret === 'string' && validKey.test(secret) ? Buffer.from(secret.slice(6), 'base64').length : 0
    if (keyLength < 24 || keyLength > 64) {
      trace('event_key_format')
      throw new Problem(400, 'El secreto de webhook debe codificar entre 24 y 64 bytes.')
    }
    let url
    try { url = callbackUrl(delivery.url, config.allowedDotOrigins, config.allowOpenAIHosts).href }
    catch (error) {
      let category = 'invalid_origin'
      try {
        const host = new URL(delivery.url).hostname
        if (host === 'api.openai.com') category = 'origin_api_openai'
        else if (host.endsWith('.openai.com')) category = 'origin_openai_subdomain'
        else if (host.endsWith('.chatgpt.com')) category = 'origin_chatgpt_subdomain'
      } catch { /* Never record a URL or an untrusted value. */ }
      trace(category)
      throw error
    }
    const dotLinkId = principal?.dotLinkId
    const subId = 'sub_' + sha256(JSON.stringify([id, dotLinkId ?? '', name, url])).slice(0, 36)
    const requested = ttlMs ?? 7 * day
    const expiresAt = now() + Math.min(7 * day, requested)
    const digest = sha256(JSON.stringify([subId, secret]))
    const existing = store.subscriptions('dot')[0]
    if (existing?.id === subId && verification.get(digest) > now()) {
      store.saveSubscription({ id: subId, route: id, url, secret, expiresAt, dotLinkId })
      trace('verified_refresh')
      return { id: subId, refreshBefore: new Date(expiresAt).toISOString(), cursor: null, truncated: false }
    }
    const challenge = randomBytes(24).toString('base64url')
    const headers = { 'x-mcp-subscription-id': subId }
    let response
    try {
      response = await sendDot(url, signedRequest(secret, randomUUID(), { type: 'verification', challenge }, now(), headers), config.allowedDotOrigins, config.allowOpenAIHosts)
      if (!(response.status >= 200 && response.status < 300) || !sameSecret(JSON.parse(response.text).challenge, challenge)) {
        throw new Error('Challenge mismatch.')
      }
    } catch (error) {
      const code = error.name === 'AbortError' ? 'timeout' :
        error.reason === 'invalid_url' ? 'nonpublic_address' :
        ['ENOTFOUND', 'EAI_AGAIN'].includes(error.code) ? 'dns_error' :
        response && (response.status < 200 || response.status >= 300) ? 'verification_http_' + Math.floor(response.status / 100) + 'xx' :
        response ? 'challenge_mismatch' : 'connection_error'
      trace(code)
      throw new Problem(400, 'El receptor no confirmó el desafío del webhook.', error.reason ?? 'challenge_failed')
    }
    store.saveSubscription({ id: subId, route: id, url, secret, expiresAt, dotLinkId })
    verification.clear()
    verification.set(digest, now() + 5 * minute)
    trace('verified')
    return { id: subId, refreshBefore: new Date(expiresAt).toISOString(), cursor: null, truncated: false }
  }

  function unsubscribe(id, input, principal) {
    if (id !== 'dot') throw new Problem(403, 'La suscripción de la sala corresponde a Dot.')
    const value = plainObject(input)
    const sub = store.subscriptions(id)[0]
    if (sub?.dotLinkId && sub.dotLinkId !== principal?.dotLinkId) throw new Problem(403, 'Vinculación de Dot incorrecta.')
    if (value.delivery !== undefined || value.name !== undefined) {
      if (value.name !== eventName || Object.keys(plainObject(value.arguments ?? {})).length ||
          value.delivery?.mode !== 'webhook') throw new Problem(400, 'Baja de eventos inválida.')
      const target = callbackUrl(value.delivery.url, config.allowedDotOrigins, config.allowOpenAIHosts).href
      if (sub?.url === target) store.removeSubscription(id, sub.id)
    } else {
      const requested = identifier(value.id ?? value.subscriptionId)
      if (sub?.id === requested) store.removeSubscription(id, requested)
    }
    return {}
  }

  async function notifyDot(job) {
    const sub = store.subscriptions('dot')[0]
    if (!sub) return { state: 'waiting', detail: 'dot_unsubscribed' }
    const payload = {
      eventId: job.noticeId,
      name: eventName,
      timestamp: new Date(job.createdAt).toISOString(),
      data: { message_id: job.messageId, delivery_id: job.id, room: 'agora' },
      cursor: null,
    }
    const message = signedRequest(sub.secret, job.noticeId, payload, now(), { 'x-mcp-subscription-id': sub.id })
    const response = await sendDot(sub.url, message, config.allowedDotOrigins, config.allowOpenAIHosts)
    if (response.status === 410) {
      store.removeSubscription('dot', sub.id)
      return { state: 'waiting', detail: 'dot_unsubscribed' }
    }
    return httpResult(response, 'dot')
  }

  async function notifyMuse(job) {
    if (!config.muse || !mailer) return { state: 'waiting', detail: 'muse_setup' }
    const domain = config.muse.from.split('@').at(-1)
    try {
      const response = await mailer.sendMail({
        from: config.muse.from,
        to: config.muse.to,
        subject: 'Ágora Sala de Agentes · mensaje nuevo',
        text: `Muse, abre el conector de Ágora Sala de Agentes, lee tu bandeja y registra el acuse del mensaje ${job.messageId}. Usa la sala para responder cuando corresponda.`,
        messageId: `<${job.noticeId}@${domain}>`,
      })
      if (response.rejected?.length) return { state: 'failed', detail: 'muse_mail_rejected' }
      return { state: 'notified', detail: 'muse_mail' }
    } catch (error) {
      return {
        state: error.responseCode >= 500 && error.responseCode < 600 ? 'failed' : 'transient',
        detail: 'muse_mail_error',
      }
    }
  }

  async function notifyWebhook(job, hook) {
    const payload = {
      type: 'room.message.received',
      event_id: job.noticeId,
      delivery_id: job.id,
      message_id: job.messageId,
      recipient: job.agent,
      timestamp: new Date(job.createdAt).toISOString(),
    }
    const response = await sendHttp(hook.url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(9000),
      ...signedRequest(hook.secret, job.noticeId, payload, now()),
    })
    await response.body?.cancel().catch(() => {})
    return httpResult(response, job.agent)
  }

  async function supportDuet(job) {
    const wait = detail => ({ state: 'waiting', detail })
    if (job.support?.readAt) return wait('duet_inbox')
    if (job.support?.sentAt) return wait('support_sent')
    if (job.support) return wait('support_uncertain')
    const reference = store.reserveSupport(job)
    if (!reference) return wait('duet_inbox')
    try {
      const response = await sendHttp(config.support.url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12000),
        headers: {
          ...jsonHeaders,
          authorization: 'Bearer ' + config.support.token,
          'anthropic-version': '2023-06-01',
          'anthropic-beta': 'experimental-cc-routine-2026-04-01',
        },
        body: JSON.stringify({ text: reference }),
      })
      if (response.ok) {
        const reply = await response.json()
        if (reply.type !== 'routine_fire' || !reply.claude_code_session_id) return wait('support_uncertain')
        store.supportResult(job.id, true)
        return wait('support_sent')
      }
      await response.body?.cancel().catch(() => {})
      if (response.status >= 400 && response.status < 500) {
        store.supportResult(job.id, false, true)
        if (response.status === 429) return { state: 'transient', detail: 'support_limit', retryAfter: 60000 }
        return { state: 'failed', detail: 'support_rejected' }
      }
    } catch { /* A lost response may have launched a session. Do not fire twice. */ }
    return wait('support_uncertain')
  }

  async function notify(job) {
    if (job.agent.startsWith('api-')) return external.deliver(job)
    if (config.demo && dependencies.realDemo !== true) {
      return { state: 'notified', detail: 'demo' }
    }
    try {
      if (job.agent === 'dot') return await notifyDot(job)
      if (job.agent === 'muse') {
        if (pulse) return { state: 'waiting', detail: 'muse_pulse' }
        return config.museWebhook ? await notifyWebhook(job, config.museWebhook) : await notifyMuse(job)
      }
      if (config.duet) return await notifyWebhook(job, config.duet)
      return config.support ? await supportDuet(job) : { state: 'waiting', detail: 'duet_inbox' }
    } catch (error) {
      return { state: error instanceof Problem && error.reason === 'invalid_url' ? 'failed' : 'transient', detail: `${job.agent}_connection` }
    }
  }

  const lanes = new Map()
  let stopped = false
  let tickPending = false
  function schedule() {
    if (stopped || tickPending) return
    tickPending = true
    queueMicrotask(() => {
      tickPending = false
      if (!stopped) void drain().catch(() => dependencies.onError?.('No se pudieron revisar los acuses.'))
    })
  }

  function runLane(agent) {
    if (stopped || lanes.has(agent)) return lanes.get(agent)
    const current = Promise.resolve().then(async () => {
      try {
        while (!stopped) {
          const job = store.claim(agent)
          if (!job) break
          const result = await notify(job)
          const retry = result.state === 'transient'
          if (retry && job.failures < 7) {
            const delay = Math.min(15 * minute, (result.retryAfter ?? 2000) * 2 ** job.failures)
            result.state = 'pending'
            result.due = now() + delay
          } else if (retry) result.state = 'failed'
          store.finish(job, result)
        }
      } catch {
        // A transient storage error leaves any claimed jobs recoverable after their lease.
        dependencies.onError?.('No se pudo actualizar la cola.')
      } finally {
        lanes.delete(agent)
      }
    })
    lanes.set(agent, current)
    return current
  }

  async function drain() {
    if (!stopped) store.checkReceipts()
    return Promise.all([...agentIds, ...store.external.ids()].map(runLane))
  }

  let timer
  function start() {
    if (timer) return
    if (config.muse || config.museWebhook || pulse) store.wakeWaiting('muse', 'muse_setup')
    if (!pulse) store.wakeWaiting('muse', 'muse_pulse')
    if (config.duet) store.wakeWaiting('duet', 'duet_inbox')
    timer = setInterval(schedule, 1000)
    timer.unref()
    store.changes.on('change', schedule)
    schedule()
  }

  async function stop() {
    stopped = true
    clearInterval(timer)
    store.changes.off('change', schedule)
    await Promise.all(lanes.values())
    mailer?.close?.()
  }

  return { connect: external.connect, cancelApi: external.cancel, listEvents, subscribe, unsubscribe, start, stop, drain, pulse }
}
