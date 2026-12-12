import { resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { agents } from './core.js'

const loopback = new Set(['127.0.0.1', '::1', '[::1]', 'localhost'])
const requireValue = (value, key) => {
  if (!value) throw new Error(`Configura ${key}.`)
  return value
}

function parseUrl(value, label, protocols = ['https:']) {
  if (!value) return null
  let result
  try { result = new URL(value) } catch { throw new Error(`${label} debe ser una URL absoluta.`) }
  if (!protocols.includes(result.protocol) || result.username || result.password || result.hash) {
    throw new Error(`${label} tiene un esquema o componentes no válidos.`)
  }
  return result
}

function origin(value, label, protocols) {
  const url = parseUrl(value, label, protocols)
  if (url && (url.pathname !== '/' || url.search)) throw new Error(`${label} debe contener solo el origen.`)
  return url?.origin ?? null
}

function port(value, fallback) {
  if (value == null || value === '') return fallback
  const number = Number(value)
  if (!/^\d+$/.test(value) || number < 0 || number > 65535) throw new Error('Puerto fuera de rango.')
  return number
}

function paired(a, b, label) {
  if (Boolean(a) !== Boolean(b)) throw new Error(`Completa los dos valores de ${label}.`)
}

function strong(value, name) {
  if (value && value.length < 32) throw new Error(`${name} necesita al menos 32 caracteres.`)
  return value || null
}

function signingKey(value, name) {
  if (!value) return null
  if (!/^whsec_[A-Za-z0-9+/=_-]+$/.test(value)) throw new Error(`${name} necesita el prefijo whsec_ y contenido base64.`)
  const key = Buffer.from(value.slice(6), 'base64')
  if (key.length < 24 || key.length > 64) throw new Error(`${name} debe codificar entre 24 y 64 bytes.`)
  return value
}

function countSetting(value, fallback, max, label) {
  if (value == null || value === '') return fallback
  if (!/^\d+$/.test(value) || Number(value) > max) throw new Error(`Valor inválido para ${label}.`)
  return Number(value)
}

export function readConfig(env = process.env) {
  const mode = env.SALA_MODE ?? 'demo'
  if (!['demo', 'live'].includes(mode)) throw new Error('SALA_MODE debe ser demo o live.')
  const demo = mode === 'demo'
  const enableDotPairing = env.SALA_DOT_PAIRING ?? (demo ? '1' : '0')
  if (!['0', '1'].includes(enableDotPairing)) throw new Error('SALA_DOT_PAIRING debe ser 0 o 1.')
  const dotPairing = enableDotPairing === '1'
  const pairing = new Set()
  for (const id of ['duet', 'muse']) {
    const flag = env['SALA_PAIRING_' + id.toUpperCase()] ?? (demo ? '1' : '0')
    if (!['0', '1'].includes(flag)) throw new Error('El selector de vinculación debe ser 0 o 1.')
    if (flag === '1') pairing.add(id)
  }
  const ackTimeout = countSetting(env.SALA_ACK_MINUTES, 5, 10080, 'SALA_ACK_MINUTES') * 60000
  if (!ackTimeout) throw new Error('Configura al menos un minuto de espera del acuse.')
  const reminders = countSetting(env.SALA_ACK_REMINDERS, demo ? 0 : 1, 10, 'SALA_ACK_REMINDERS')
  const panelHost = env.SALA_PANEL_HOST ?? '127.0.0.1'
  const mcpHost = env.SALA_MCP_HOST ?? '127.0.0.1'
  const panelPort = port(env.SALA_PANEL_PORT, 8787)
  const mcpPort = port(env.SALA_MCP_PORT, 8788)
  if (panelPort && panelPort === mcpPort) throw new Error('El panel y MCP necesitan puertos distintos.')
  if (demo && (!loopback.has(panelHost) || !loopback.has(mcpHost))) throw new Error('La demostración solo escucha en loopback.')
  const configuredKey = env.SALA_DATA_KEY
  if ((!demo || configuredKey) && !/^[0-9a-f]{64}$/i.test(configuredKey ?? '')) {
    throw new Error('SALA_DATA_KEY debe contener 64 caracteres hexadecimales.')
  }
  const adminPassword = demo ? null : strong(requireValue(env.SALA_ADMIN_PASSWORD, 'SALA_ADMIN_PASSWORD'), 'SALA_ADMIN_PASSWORD')
  const panelOrigin = origin(demo ? env.SALA_PANEL_ORIGIN : requireValue(env.SALA_PANEL_ORIGIN, 'SALA_PANEL_ORIGIN'),
    'SALA_PANEL_ORIGIN', demo ? ['http:', 'https:'] : ['https:'])
  const mcpOrigin = origin(demo ? env.SALA_MCP_ORIGIN : requireValue(env.SALA_MCP_ORIGIN, 'SALA_MCP_ORIGIN'),
    'SALA_MCP_ORIGIN', demo ? ['http:', 'https:'] : ['https:'])
  if (!demo && panelOrigin === mcpOrigin) throw new Error('El panel privado y MCP requieren orígenes distintos.')

  const tokens = Object.fromEntries(agents.map(({ id }) => {
    const label = `SALA_TOKEN_${id.toUpperCase()}`
    return [id, demo ? randomBytes(32).toString('base64url') : strong(env[label], label)]
  }))
  const used = Object.values(tokens).filter(Boolean)
  if (new Set(used).size !== used.length || used.includes(adminPassword)) {
    throw new Error('Cada identidad necesita una credencial independiente.')
  }

  const issuer = parseUrl(env.SALA_OAUTH_ISSUER, 'SALA_OAUTH_ISSUER')
  const jwks = parseUrl(env.SALA_OAUTH_JWKS_URL, 'SALA_OAUTH_JWKS_URL')
  const subjects = Object.fromEntries(agents.map(({ id }) => [id, env[`SALA_OAUTH_SUBJECT_${id.toUpperCase()}`] || env.SALA_OAUTH_OWNER_SUBJECT || null]))
  const hasSubject = Object.values(subjects).some(Boolean)
  if ([issuer, jwks, hasSubject].some(Boolean) && ![issuer, jwks, hasSubject].every(Boolean)) {
    throw new Error('OAuth externo requiere issuer, JWKS y al menos un subject autorizado.')
  }
  if (!demo && !issuer && used.length === 0 && !dotPairing && pairing.size === 0) throw new Error('Configura al menos una credencial MCP u OAuth.')
  const oauth = issuer ? {
    issuer: issuer.href.replace(/\/$/, '') + (env.SALA_OAUTH_ISSUER.endsWith('/') ? '/' : ''),
    jwks, subjects,
  } : null

  const configuredSmtp = env.SALA_SMTP_HOST
  const muse = env.SALA_MUSE_MAIL_TO
    ? {
        host: requireValue(configuredSmtp, 'SALA_SMTP_HOST'),
        port: port(env.SALA_SMTP_PORT, 465),
        user: env.SALA_SMTP_USER,
        password: env.SALA_SMTP_PASSWORD,
        from: requireValue(env.SALA_SMTP_FROM, 'SALA_SMTP_FROM'),
        to: env.SALA_MUSE_MAIL_TO,
      }
    : null
  if (muse) {
    paired(muse.user, muse.password, 'autenticación SMTP')
    if (![muse.from, muse.to].every(address => /^[^\s@,<>;]+@[^\s@,<>;]+\.[^\s@,<>;]+$/.test(address))) {
      throw new Error('Las direcciones de correo necesitan un solo destinatario o remitente válido.')
    }
  }

  function outboundWebhook(agent) {
    const name = 'SALA_' + agent.toUpperCase() + '_WEBHOOK'
    const url = parseUrl(env[name + '_URL'], name + '_URL')
    const secret = signingKey(env[name + '_SECRET'], name + '_SECRET')
    paired(url, secret, 'webhook autorizado de ' + agent)
    return url ? { url, secret } : null
  }

  const allowedDotOrigins = new Set((env.SALA_DOT_CALLBACK_ORIGINS ?? 'https://chatgpt.com,https://chat.openai.com')
    .split(',').filter(entry => entry.trim()).map(entry => origin(entry.trim(), 'SALA_DOT_CALLBACK_ORIGINS')))
  const fire = env.SALA_CC_FIRE_URL
  const tokenCC = env.SALA_CC_TOKEN
  paired(fire, tokenCC, 'apoyo de Claude Code')
  if (fire && (!/^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/trig_[A-Za-z0-9_-]{8,128}\/fire$/.test(fire) ||
      !/^[a-zA-Z0-9._~-]{32,512}$/.test(tokenCC))) throw new Error('Revisa la URL de activación y el token exclusivo de la tarea de Claude Code.')

  const automata = Object.fromEntries(agents.map(({ id, whatsapp }) => {
    const kind = whatsapp === 'Personal' ? 'PERSONAL' : 'TRABAJO'
    const url = parseUrl(env[`SALA_AUTOMATA_${kind}_URL`], `SALA_AUTOMATA_${kind}_URL`, ['https:', 'http:'])
    const token = env[`SALA_AUTOMATA_TOKEN_${id.toUpperCase()}`]
    if (token && !url) throw new Error(`Falta la URL de Automata para ${id}.`)
    if (url?.protocol === 'http:' && !loopback.has(url.hostname)) {
      throw new Error('Automata requiere HTTPS fuera del servidor local.')
    }
    if (url && (url.search || !/^\/mcp\/[a-zA-Z0-9._-]+\/?$/.test(url.pathname))) {
      throw new Error('Usa la URL de conexión /mcp/<connection-id> de Automata y el token en su variable.')
    }
    return [id, token && url ? { url, token } : null]
  }))
  const whatsappTokens = Object.values(automata).filter(Boolean).map(item => item.token)
  if (new Set(whatsappTokens).size !== whatsappTokens.length) throw new Error('Usa tokens de Automata distintos por agente.')
  if (automata.muse && [automata.duet, automata.dot].some(entry => entry?.url.href === automata.muse.url.href)) {
    throw new Error('WhatsApp personal y de trabajo requieren conexiones distintas.')
  }

  return {
    pairing, ackTimeout, reminders,
    demo, panelHost, mcpHost, panelPort, mcpPort, panelOrigin, mcpOrigin, adminPassword, tokens, oauth, dotPairing,
    dataDir: resolve(env.SALA_DATA_DIR || (demo ? 'data/demo' : 'data/live')),
    dataKey: configuredKey ? Buffer.from(configuredKey, 'hex') : null,
    sessionKey: randomBytes(32),
    allowedDotOrigins,
    support: fire ? { url: fire, token: tokenCC } : null,
    allowOpenAIHosts: env.SALA_DOT_CALLBACK_ORIGINS === undefined,
    muse,
    museWebhook: outboundWebhook('muse'),
    duet: outboundWebhook('duet'),
    ingressSecret: demo ? null : signingKey(env.SALA_INGRESS_WEBHOOK_SECRET, 'SALA_INGRESS_WEBHOOK_SECRET'),
    allowOwnerNotes: (env.SALA_OWNER_NOTES ?? '0') === '1',
    automata,
    automataSocket: !demo && env.SALA_AUTOMATA_LOCAL === '1' ? '/run/agora-automata/automata.sock' : null,
  }
}
