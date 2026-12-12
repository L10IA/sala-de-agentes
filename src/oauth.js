import express from 'express'
import { OAuthClientMetadataSchema } from '@modelcontextprotocol/sdk/shared/auth.js'
import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js'
import {
  InvalidClientMetadataError, InvalidGrantError, InvalidRequestError, InvalidScopeError, InvalidTargetError, InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js'

import { agentLabel } from './core.js'
const routes = new Set([
  '/authorize', '/token', '/register', '/revoke',
  '/.well-known/oauth-authorization-server',
])

function isChatGptRedirect(value) {
  try {
    const url = new URL(value)
    return url.href === value && url.origin === 'https://chatgpt.com' &&
      !url.username && !url.password && !url.search && !url.hash &&
      (url.pathname === '/connector_platform_oauth_redirect' || /^\/connector\/oauth\/[A-Za-z0-9_-]{1,160}$/.test(url.pathname))
  } catch { return false }
}

const redirects = {
  muse: 'https://agent.meta.ai/api/hatch/oauth/callback',
  duet: 'https://claude.ai/api/mcp/auth_callback',
}

function platform(value) {
  if (isChatGptRedirect(value)) return 'dot'
  return Object.keys(redirects).find(id => redirects[id] === value)
}

const registrationMethods = new Set(['none', 'client_secret_post'])
const diagnosticFields = new Set(['redirect_uris', 'token_endpoint_auth_method', 'client_uri', 'logo_uri',
  'client_name', 'scope', 'grant_types', 'response_types', 'contacts', 'policy_uri', 'tos_uri', 'jwks_uri'])

// Only report fixed labels. Neither the payload nor the SDK error text is safe to log.
export function registrationInfo(body, status, pairings) {
  const urls = body?.redirect_uris
  const agent = Array.isArray(urls) && typeof urls[0] === 'string' ? platform(urls[0]) ?? null : null
  if (status === 429) return { agent, detail: 'Límite temporal de registros' }
  if (status !== 400) return { agent }
  const parsed = OAuthClientMetadataSchema.safeParse(body)
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0]
    return { agent, detail: diagnosticFields.has(field) ? 'Revisa ' + field : 'Revisa los metadatos del cliente' }
  }
  if (!agent || urls.length > 4 || !urls.every(url => platform(url) === agent)) {
    return { agent, detail: 'Revisa redirect_uris' }
  }
  if (!registrationMethods.has(body.token_endpoint_auth_method)) return { agent, detail: 'Revisa token_endpoint_auth_method' }
  if (!pairings.has(agent)) return { agent, detail: 'Vinculación deshabilitada' }
  if (agent !== 'muse' && !pairings.get(agent).status().inviteExpiresAt) return { agent, detail: 'Falta una invitación vigente' }
  return { agent, detail: 'Registro rechazado' }
}

function codesPage(agent, request, error = '') {
  const name = agentLabel[agent]
  const instructions = request
    ? 'En el panel privado, abre Conexiones y elige ' + name + '. Si hace falta, pulsa «Generar código». Pulsa «Copiar código» y pégalo aquí. El formulario dura 15 minutos.'
    : 'Cierra esta ventana. Abre Conexiones en el panel, genera un código para ' + name + ' y vuelve a pulsar Conectar desde el proveedor.'
  // The only interpolated credential here is a server-generated opaque request reference.
  return `<!doctype html>
<html lang="es-MX"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="dark"><title>Vincular ${name} · Ágora Sala de Agentes</title>
<style>
  body { background: #24201c; color: #f1e6d4; font: 16px "Segoe UI", sans-serif; margin: 0; min-height: 100dvh; display: grid; place-items: center; }
  main { box-sizing: border-box; width: min(490px, calc(100% - 32px)); padding: 28px; border: 1px solid #5c5145; background: #2b2621; border-radius: 10px; }
  h1 { font-size: 23px; }
  p { color: #ccc2b2; line-height: 1.5; }
  label { display: block; margin-bottom: 7px; }
  input, button { font: inherit; padding: 11px; border-radius: 6px; }
  input { box-sizing: border-box; width: 100%; background: #1b1815; color: #f1e6d4; border: 1px solid #8d8274; }
  button { margin-top: 14px; background: #eab467; color: #211a13; border: 0; }
  .error { color: #ec7d8e; }
</style></head>
<body><main><img src="/agora.svg" alt="ÁGORA" width="36" height="36"><h1>Vincular ${name}</h1>
${error ? '<p class="error" role="alert">' + error + '</p>' : ''}
<p>${instructions}</p>
${request ? `<form method="post" action="/oauth/vincular-${agent}">
<input type="hidden" name="request" value="${request}">
<label for="code">Código de un solo uso</label>
<input type="password" id="code" name="code" required autocomplete="one-time-code" autocapitalize="none" spellcheck="false" maxlength="64" placeholder="sala_…">
<button type="submit">Autorizar ${name}</button></form>` : ''}
</main></body></html>`
}

export function makeOAuth(issuer, pairings) {
  const agents = [...pairings.keys()]
  const resourceFor = agent => new URL('/mcp/' + agent, issuer)
  const scopeFor = agent => 'sala:' + agent
  const paths = new Set([...routes, ...agents.map(id => '/oauth/vincular-' + id)])
  function storeFor(client) {
    const pairing = pairings.get(platform(client.redirect_uris?.[0]))
    if (!pairing) throw new InvalidClientMetadataError('Plataforma sin vinculación habilitada.')
    return pairing
  }
  const app = express()
  app.disable('x-powered-by')

  function requireResource(agent, value) {
    if (value && value.href !== resourceFor(agent).href) throw new InvalidTargetError('El recurso debe ser la bandeja MCP del agente.')
  }

  function requireScope(agent, scopes = []) {
    if (scopes.some(value => value !== scopeFor(agent))) throw new InvalidScopeError('Este conector tiene un solo alcance.')
  }

  const provider = {
    clientsStore: {
      getClient(id) {
        for (const pairing of pairings.values()) {
          const client = pairing.getClient(id)
          if (client) return client
        }
      },
      registerClient(client) {
        const pairing = storeFor(client)
        if (!client.redirect_uris.length || client.redirect_uris.length > 4 || client.redirect_uris.some(url => platform(url) !== pairing.agent) ||
            !registrationMethods.has(client.token_endpoint_auth_method)) {
          throw new InvalidClientMetadataError('Usa el registro automático desde el conector del agente.')
        }
        try {
          return pairing.registerClient({
            client_id: client.client_id,
            client_id_issued_at: client.client_id_issued_at,
            client_secret: client.client_secret,
            client_secret_expires_at: client.client_secret_expires_at,
            token_endpoint_auth_method: client.token_endpoint_auth_method,
            redirect_uris: client.redirect_uris,
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            scope: scopeFor(pairing.agent),
          })
        } catch (error) {
          if (error.status !== 409) throw error
          throw new InvalidClientMetadataError(error.message)
        }
      },
    },
    async authorize(client, params, res) {
      const pairing = storeFor(client)
      requireResource(pairing.agent, params.resource)
      requireScope(pairing.agent, params.scopes)
      if (platform(params.redirectUri) !== pairing.agent || !/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge)) {
        throw new InvalidRequestError('Se requiere un callback válido y PKCE S256.')
      }
      let request
      try {
        request = pairing.startAuthorization({
          clientId: client.client_id,
          redirectUri: params.redirectUri,
          codeChallenge: params.codeChallenge,
          state: params.state,
        })
      } catch (error) {
        if (error.status !== 409) throw error
        throw new InvalidGrantError(error.message)
      }
      res.type('html').send(codesPage(pairing.agent, request))
    },
    async challengeForAuthorizationCode(client, code) {
      const record = storeFor(client).readCode(code)
      if (record?.clientId !== client.client_id) throw new InvalidGrantError('Código inválido o vencido.')
      return record.codeChallenge
    },
    async exchangeAuthorizationCode(client, code, _verifier, redirectUri, target) {
      const pairing = storeFor(client)
      requireResource(pairing.agent, target)
      const result = pairing.exchangeCode(client.client_id, code, redirectUri)
      if (!result) throw new InvalidGrantError('Código inválido, usado o vencido.')
      return result
    },
    async exchangeRefreshToken(client, refresh, scopes, target) {
      const pairing = storeFor(client)
      requireResource(pairing.agent, target)
      requireScope(pairing.agent, scopes)
      const result = pairing.exchangeRefresh(client.client_id, refresh)
      if (!result) throw new InvalidGrantError('Vuelve a vincular el agente desde el panel.')
      return result
    },
    async verifyAccessToken(token) {
      for (const pairing of pairings.values()) {
        const record = pairing.access(token)
        if (record) return { token, clientId: record.clientId, scopes: [scopeFor(pairing.agent)],
          expiresAt: Math.floor(record.expiresAt / 1000), resource: resourceFor(pairing.agent), extra: { linkId: record.linkId } }
      }
      throw new InvalidTokenError('Vuelve a vincular el agente desde el panel.')
    },
    async revokeToken(client, item) {
      storeFor(client).revoke(client.client_id, item.token)
    },
  }

  app.use((_req, res, next) => {
    res.set({
      'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self' https://chatgpt.com https://agent.meta.ai https://claude.ai; base-uri 'none'; frame-ancestors 'none'",
    })
    next()
  })

  app.post('/oauth/:action', express.urlencoded({ extended: false, limit: '2kb' }), (req, res) => {
    if (req.headers.origin && req.headers.origin !== issuer.origin) {
      res.sendStatus(403)
      return
    }
    const agent = req.params.action.slice('vincular-'.length)
    const pairing = pairings.get(agent)
    if (!pairing) return res.sendStatus(404)
    const request = req.body?.request
    const code = req.body?.code
    if (typeof request !== 'string' || !/^request_[A-Za-z0-9_-]{32}$/.test(request)) {
      res.status(400).type('text').send('Solicitud de vinculación inválida.')
      return
    }
    if (!pairing.hasRequest(request)) {
      return res.status(400).type('html').send(codesPage(agent, null, 'Este formulario venció, se anuló o ya se utilizó.'))
    }
    if (typeof code !== 'string' || !/^sala_[A-Za-z0-9_-]{32}$/.test(code.trim())) {
      return res.status(400).type('html').send(codesPage(agent, request,
        'Se necesita el código completo que empieza por sala_. Usa «Copiar código» en vez de «Copiar MCP».'))
    }
    const grant = pairing.acceptAuthorization(request, code.trim())
    if (!grant) return res.status(400).type('html').send(codesPage(agent, request,
      'El código no coincide con la invitación vigente de ' + agentLabel[agent] + '. Copia el más reciente o genera otro y vuelve a intentarlo aquí.'))
    const redirect = new URL(grant.redirectUri)
    redirect.searchParams.set('code', grant.code)
    if (grant.state !== undefined) redirect.searchParams.set('state', grant.state)
    res.redirect(303, redirect.href)
  })

  app.use(mcpAuthRouter({
    provider, issuerUrl: issuer, resourceServerUrl: resourceFor(agents[0]),
    scopesSupported: agents.map(scopeFor), resourceName: 'ÁGORA Sala de Agentes',
    clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
  }))
  app.use((_req, res) => res.status(404).json({ error: 'Ruta no disponible.' }))

  return {
    app, routes: paths, issuer: issuer.href, has: id => pairings.has(id),
    verify: (id, token) => pairings.get(id)?.access(token),
  }
}
