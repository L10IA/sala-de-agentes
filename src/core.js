import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'

export const agents = [
  { id: 'muse', name: 'Muse', platform: 'Meta', route: 'Muse Mail', whatsapp: 'Personal', initials: 'M' },
  { id: 'duet', name: 'Claude Duet', platform: 'Anthropic', route: 'Bandeja MCP', whatsapp: 'Trabajo', initials: 'D' },
  { id: 'dot', name: 'Dot', platform: 'OpenAI', route: 'MCP Events', whatsapp: 'Trabajo', initials: 'O' },
]

export const agentIds = new Set(agents.map(agent => agent.id))
export const agentLabel = Object.fromEntries([...agents.map(agent => [agent.id, agent.name]), ['operador', 'Operador']])
export const eventName = 'room.message.received'
export const demoWebhookSecret = key => 'whsec_' + createHmac('sha256', key).update('loopback-demo-hook').digest('base64')

export class Problem extends Error {
  constructor(status, message, reason) {
    super(message)
    this.status = status
    this.reason = reason
  }
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function sameSecret(value, expected) {
  if (typeof value !== 'string' || typeof expected !== 'string' || !expected) return false
  return timingSafeEqual(Buffer.from(sha256(value), 'hex'), Buffer.from(sha256(expected), 'hex'))
}

export function encryption(key) {
  return {
    fingerprint(scope, value) {
      return createHmac('sha256', key).update(scope).update('\0').update(value).digest('hex')
    },
    seal(scope, clear) {
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      cipher.setAAD(Buffer.from(scope))
      const encrypted = Buffer.concat([cipher.update(JSON.stringify(clear)), cipher.final()])
      return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url')
    },
    open(scope, sealed) {
      const bytes = Buffer.from(sealed, 'base64url')
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
      decipher.setAuthTag(bytes.subarray(12, 28))
      decipher.setAAD(Buffer.from(scope))
      return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString())
    },
  }
}

export function plainObject(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Problem(400, 'Se requiere un objeto JSON.')
  return input
}

export function identifier(value, label = 'Identificador') {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(value)) {
    throw new Problem(400, `${label} no válido.`)
  }
  return value
}

export function optionalInteger(value, fallback, max = 100) {
  if (value === undefined || value === null) return fallback
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Problem(400, 'El tamaño de página no es válido.')
  return value
}

export function parseMessage(input, author, recipients = agentIds) {
  const { body, to, requestId, replyTo } = plainObject(input)
  if (typeof body !== 'string' || !body.trim() || body.length > 12000) {
    throw new Problem(400, 'Escribe un mensaje de entre 1 y 12,000 caracteres.')
  }
  if (!Array.isArray(to) || to.length < 1 || to.length > recipients.size) throw new Problem(400, 'Indica los destinatarios.')
  if (to.some(id => !recipients.has(id) || id === author)) throw new Problem(400, 'Hay un destinatario no disponible.')
  const text = body.trim()
  const destinations = [...new Set(to)].sort()
  const reply = replyTo == null ? null : identifier(replyTo, 'Mensaje original')
  return {
    id: randomUUID(),
    body: text,
    to: destinations,
    requestId: identifier(requestId, 'Identificador de envío'),
    replyTo: reply,
    digest: sha256(JSON.stringify([text, destinations, reply])),
  }
}
