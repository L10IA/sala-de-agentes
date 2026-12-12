import { randomBytes, randomUUID } from 'node:crypto'
import { Problem } from './core.js'

const minute = 60000
const day = 24 * 60 * minute
const inviteLifetime = 15 * minute
const linkLifetime = 90 * day
const accessLifetime = 60 * minute

function opaque(prefix) {
  return prefix + '_' + randomBytes(24).toString('base64url')
}

export function makePairingStore(db, vault, now, write, audit, agent) {
  const settingKey = agent + '_oauth_link'
  // Muse discovers and registers its client before the operator visits the
  // panel. Only the exact provider callback validated in oauth.js is eligible.
  const registerBeforeInvite = agent === 'muse'
  db.exec(`
    CREATE TABLE IF NOT EXISTS dot_oauth (
      kind TEXT NOT NULL, fingerprint TEXT NOT NULL, data TEXT NOT NULL, expires_ms INTEGER NOT NULL,
      PRIMARY KEY (kind, fingerprint)
    );
    CREATE INDEX IF NOT EXISTS dot_oauth_expiry ON dot_oauth (kind, expires_ms);
  `)

  // Existing Dot records keep their original fingerprints and authenticated data.
  if (!db.prepare('PRAGMA table_info(dot_oauth)').all().some(column => column.name === 'agent')) {
    db.exec("ALTER TABLE dot_oauth ADD COLUMN agent TEXT NOT NULL DEFAULT 'dot'")
  }
  const key = (kind, value) => vault.fingerprint(agent + '-oauth:' + kind, value)

  function lookup(kind, value) {
    if (typeof value !== 'string' || !value || value.length > 1024) return null
    const digest = key(kind, value)
    const row = db.prepare('SELECT * FROM dot_oauth WHERE kind = ? AND fingerprint = ? AND expires_ms > ?')
      .get(kind, digest, now())
    if (!row) return null
    return { ...vault.open(agent + '-oauth:' + digest, row.data), expiresAt: row.expires_ms }
  }

  function put(kind, value, data, expires) {
    const digest = key(kind, value)
    db.prepare('INSERT INTO dot_oauth (kind, fingerprint, data, expires_ms, agent) VALUES (?, ?, ?, ?, ?)')
      .run(kind, digest, vault.seal(agent + '-oauth:' + digest, data), expires, agent)
  }

  function remove(kind, value) {
    db.prepare('DELETE FROM dot_oauth WHERE kind = ? AND fingerprint = ?').run(kind, key(kind, value))
  }

  function activeInvite() {
    const row = db.prepare("SELECT expires_ms FROM dot_oauth WHERE kind = 'invite' AND agent = ? AND expires_ms > ? LIMIT 1").get(agent, now())
    return row?.expires_ms ?? null
  }

  function link() {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(settingKey)
    if (!row) return null
    const item = JSON.parse(row.value)
    return item.expiresAt > now() ? item : null
  }

  function status() {
    const active = link()
    return { agent, linked: Boolean(active), linkedAt: active?.linkedAt ?? null, inviteExpiresAt: activeInvite() }
  }

  function invite() {
    return write(() => {
      // A new invitation replaces the secret, not an unexpired provider form.
      // Explicit cancellation and successful consent invalidate all such forms.
      db.prepare("DELETE FROM dot_oauth WHERE expires_ms <= ? OR (agent = ? AND kind IN ('invite', 'code'))").run(now(), agent)
      const code = opaque('sala')
      const expiresAt = now() + inviteLifetime
      put('invite', code, {}, expiresAt)
      return { code, expiresAt }
    })
  }

  function registerClient(client) {
    if (!registerBeforeInvite && !activeInvite()) throw new Problem(409, 'Genera primero un código de vinculación en el panel.')
    db.prepare('DELETE FROM dot_oauth WHERE expires_ms <= ?').run(now())
    put('client', client.client_id, client, now() + (registerBeforeInvite ? day : 365 * day))
    return client
  }

  function getClient(id) {
    const record = lookup('client', id)
    if (!record) return undefined
    const { expiresAt: _expiresAt, ...client } = record
    return client
  }

  function startAuthorization(params) {
    if (!registerBeforeInvite && !activeInvite()) throw new Problem(409, 'Genera primero un código de vinculación en el panel.')
    const id = opaque('request')
    put('request', id, params, now() + inviteLifetime)
    return id
  }

  function acceptAuthorization(requestId, inviteCode) {
    return write(() => {
      const request = lookup('request', requestId)
      const inviteRecord = lookup('invite', inviteCode)
      if (!request || !inviteRecord) return null
      const code = opaque('grant')
      remove('invite', inviteCode)
      db.prepare("DELETE FROM dot_oauth WHERE kind = 'request' AND agent = ?").run(agent)
      put('code', code, request, now() + 2 * minute)
      return { code, redirectUri: request.redirectUri, state: request.state }
    })
  }

  function clearLink() {
    db.prepare("DELETE FROM dot_oauth WHERE agent = ? AND kind IN ('access', 'refresh', 'code', 'request', 'invite')").run(agent)
    db.prepare('DELETE FROM settings WHERE key = ?').run(settingKey)
    if (agent !== 'dot') return
    db.prepare("DELETE FROM subscriptions WHERE route = 'dot'").run()
    db.prepare(`
      UPDATE deliveries SET state = 'waiting', detail = 'dot_unsubscribed', notified_ms = NULL,
        due_ms = ?, updated_ms = ?, lease_ms = NULL
      WHERE agent = 'dot' AND ack_ms IS NULL
    `).run(now(), now())
  }

  function issueTokens(clientId, connection, refreshExpiry) {
    const access = opaque('arc_' + agent)
    const refresh = opaque('arc_ref')
    put('access', access, { clientId, linkId: connection.id }, Math.min(refreshExpiry, now() + accessLifetime))
    put('refresh', refresh, { clientId, linkId: connection.id }, refreshExpiry)
    return { access_token: access, refresh_token: refresh, token_type: 'Bearer', scope: 'sala:' + agent,
      expires_in: Math.floor(Math.min(accessLifetime, refreshExpiry - now()) / 1000) }
  }

  function extendClient(clientId) {
    db.prepare("UPDATE dot_oauth SET expires_ms = ? WHERE kind = 'client' AND fingerprint = ?")
      .run(now() + 365 * day, key('client', clientId))
  }

  function exchangeCode(clientId, code, redirectUri) {
    return write(() => {
      const request = lookup('code', code)
      if (!request || request.clientId !== clientId || request.redirectUri !== redirectUri) return null
      clearLink()
      extendClient(clientId)
      const connection = { id: randomUUID(), linkedAt: now(), expiresAt: now() + linkLifetime }
      db.prepare('INSERT INTO settings VALUES (?, ?)').run(settingKey, JSON.stringify(connection))
      const tokens = issueTokens(clientId, connection, connection.expiresAt)
      audit(agent + '_linked', agent, null, null)
      return tokens
    })
  }

  function authenticated(kind, value) {
    const record = lookup(kind, value)
    const connection = link()
    return connection && record?.linkId === connection.id ? record : null
  }

  function exchangeRefresh(clientId, raw) {
    return write(() => {
      const record = authenticated('refresh', raw)
      if (!record || record.clientId !== clientId) return null
      const connection = link()
      connection.expiresAt = now() + linkLifetime
      remove('refresh', raw)
      db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(JSON.stringify(connection), settingKey)
      extendClient(clientId)
      db.prepare("DELETE FROM dot_oauth WHERE expires_ms <= ?").run(now())
      return issueTokens(clientId, connection, connection.expiresAt)
    })
  }

  function disconnect() {
    return write(() => {
      const hadLink = Boolean(link())
      clearLink()
      if (hadLink) audit(agent + '_unlinked', agent, null, null)
      return status()
    })
  }

  function revoke(clientId, token) {
    return write(() => {
      const record = authenticated('access', token) ?? authenticated('refresh', token)
      if (!record || record.clientId !== clientId) return
      clearLink()
      audit(agent + '_unlinked', agent, null, null)
    })
  }

  return {
    agent, status, invite, registerClient, getClient, startAuthorization, acceptAuthorization, exchangeCode, exchangeRefresh, disconnect, revoke,
    hasRequest: id => Boolean(lookup('request', id)),
    readCode: code => lookup('code', code),
    access: token => authenticated('access', token),
    activeLinkId: () => link()?.id,
  }
}
