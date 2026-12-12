import { createHmac, randomUUID } from 'node:crypto'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { sameSecret } from './core.js'

const cookieName = 'sala_session'
const sessionLifetime = 12 * 60 * 60

export function makeAuth(config, now = Date.now, getOAuth = () => null) {
  const keys = config.oauth ? createRemoteJWKSet(config.oauth.jwks, { timeoutDuration: 5000 }) : null

  function signature(value) {
    return createHmac('sha256', config.sessionKey).update(value).digest('base64url')
  }

  const sessions = new Map()
  function loginCookie() {
    const issued = Math.floor(now() / 1000)
    for (const [id, expiry] of sessions) if (expiry <= issued) sessions.delete(id)
    const id = randomUUID()
    sessions.set(id, issued + sessionLifetime)
    const value = [id, issued + sessionLifetime].join('.')
    return `${cookieName}=${value}.${signature(value)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${sessionLifetime}`
  }

  function logoutCookie(req) {
    sessions.delete(cookieParts(req)?.[0])
    return `${cookieName}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`
  }

  function cookieParts(req) {
    const cookie = req.headers.cookie?.split(';').map(part => part.trim()).find(part => part.startsWith(cookieName + '='))
    return cookie?.slice(cookieName.length + 1).split('.')
  }

  function panel(req) {
    if (config.demo) return true
    const parts = cookieParts(req)
    if (parts?.length !== 3) return false
    const [id, until, mac] = parts
    if (!/^[a-f0-9-]{36}$/.test(id) || !/^\d{10,11}$/.test(until)) return false
    return sessions.get(id) === Number(until) && Number(until) > Math.floor(now() / 1000) && sameSecret(mac, signature(`${id}.${until}`))
  }

  function resourceFor(id) {
    return `${config.mcpOrigin}/mcp/${id}`
  }

  function subjectFor(id) {
    return config.oauth?.subjects?.[id] ?? config.oauth?.subject
  }

  function hasOAuth(id) {
    return Boolean(getOAuth()?.has(id) || subjectFor(id))
  }

  function oauthInfo(id) {
    return {
      resource: resourceFor(id),
      authorization_servers: [getOAuth()?.has(id) ? getOAuth().issuer : config.oauth.issuer],
      scopes_supported: [`sala:${id}`],
      bearer_methods_supported: ['header'],
    }
  }

  async function agent(id, req) {
    const match = /^Bearer ([^\s,]{1,16384})$/i.exec(req.headers.authorization ?? '')
    if (!match) return false
    const token = match[1]
    if (getOAuth()?.has(id)) {
      const record = getOAuth().verify(id, token)
      if (record) return { linkId: record.linkId, dotLinkId: id === 'dot' ? record.linkId : undefined }
      if (!config.demo) return false
    }
    if (sameSecret(token, config.tokens[id])) return true
    const subject = subjectFor(id)
    if (!keys || !subject || token.split('.').length !== 3) return false
    try {
      const { payload } = await jwtVerify(token, keys, {
        issuer: config.oauth.issuer, audience: resourceFor(id), subject,
        requiredClaims: ['aud', 'exp', 'sub'],
      })
      return typeof payload.scope === 'string' && payload.scope.split(/\s+/).includes(`sala:${id}`)
    } catch {
      return false
    }
  }

  function challenge(id) {
    if (!hasOAuth(id)) return 'Bearer realm="Ágora Sala de Agentes"'
    const origin = getOAuth()?.has(id) ? new URL(getOAuth().issuer).origin : config.mcpOrigin
    return `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp/${id}", scope="sala:${id}"`
  }

  return { panel, loginCookie, logoutCookie, agent, challenge, oauthInfo, hasOAuth }
}
