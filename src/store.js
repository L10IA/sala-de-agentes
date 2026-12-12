import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { agents, demoWebhookSecret, encryption, parseMessage, Problem, sameSecret } from './core.js'
import { makePairingStore } from './pairing.js'
import { makeTasks } from './tasks.js'
import { makeExternalStore } from './external.js'
import { makeRounds } from './rounds.js'

function databaseKey(dataDir, configuredKey) {
  if (configuredKey) return configuredKey
  const path = join(dataDir, 'demo.key')
  if (!existsSync(path)) {
    try { writeFileSync(path, randomBytes(32), { mode: 0o600, flag: 'wx' }) }
    catch (error) { if (error.code !== 'EEXIST') throw error }
  }
  return readFileSync(path)
}

export function openStore(config, now = Date.now) {
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') chmodSync(config.dataDir, 0o700)
  const db = new DatabaseSync(join(config.dataDir, 'sala.sqlite'))
  const key = databaseKey(config.dataDir, config.demo ? null : config.dataKey)
  const vault = encryption(key)
  const changes = new EventEmitter()
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS messages (
      seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, author TEXT NOT NULL,
      body TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL,
      created_ms INTEGER NOT NULL, reply_to TEXT REFERENCES messages(id),
      UNIQUE (author, request_id)
    );
    CREATE TABLE IF NOT EXISTS deliveries (
      id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES messages(id),
      agent TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', detail TEXT,
      attempts INTEGER NOT NULL DEFAULT 0, due_ms INTEGER NOT NULL, lease_ms INTEGER,
      updated_ms INTEGER NOT NULL, ack_ms INTEGER, notified_ms INTEGER,
      UNIQUE (message_id, agent)
    );
    CREATE INDEX IF NOT EXISTS delivery_due ON deliveries (state, due_ms);
    CREATE INDEX IF NOT EXISTS delivery_agent ON deliveries (agent, ack_ms);
    CREATE TABLE IF NOT EXISTS audit (
      seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, agent TEXT,
      delivery_id TEXT REFERENCES deliveries(id), detail TEXT, created_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS audit_delivery ON audit (delivery_id, seq);
    CREATE TABLE IF NOT EXISTS subscriptions (
      id TEXT PRIMARY KEY, route TEXT NOT NULL, target TEXT NOT NULL, expires_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS whatsapp_requests (
      agent TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL,
      result TEXT, created_ms INTEGER NOT NULL, PRIMARY KEY (agent, request_id)
    );
  `)
  // Upgrade existing rooms without changing delivery IDs, read receipts or encrypted messages.
  const columns = new Set(db.prepare('PRAGMA table_info(deliveries)').all().map(column => column.name))
  if (!columns.has('round')) db.exec('ALTER TABLE deliveries ADD COLUMN round INTEGER NOT NULL DEFAULT 0')
  if (!columns.has('failures')) db.exec('ALTER TABLE deliveries ADD COLUMN failures INTEGER NOT NULL DEFAULT 0')
  if (!columns.has('notice_id')) db.exec('ALTER TABLE deliveries ADD COLUMN notice_id TEXT')
  for (const name of ['support_start_ms', 'support_sent_ms', 'support_open_ms', 'support_ack_ms']) {
    if (!columns.has(name)) db.exec('ALTER TABLE deliveries ADD COLUMN ' + name + ' INTEGER')
  }
  db.exec('CREATE INDEX IF NOT EXISTS delivery_ack_deadline ON deliveries (state, ack_ms, notified_ms)')
  const envName = config.demo ? 'demo' : 'live'
  const identity = db.prepare("SELECT value FROM settings WHERE key = 'environment'").get()
  if (identity && identity.value !== envName) {
    db.close()
    throw new Error('La sala de prueba y la sala activa necesitan directorios de datos distintos.')
  }
  db.prepare("INSERT OR IGNORE INTO settings VALUES ('environment', ?)").run(envName)
  const keyCheck = db.prepare("SELECT value FROM settings WHERE key = 'keycheck'").get()
  if (keyCheck) vault.open('keycheck', keyCheck.value)
  else db.prepare("INSERT INTO settings VALUES ('keycheck', ?)").run(vault.seal('keycheck', 'sala'))

  function write(fn) {
    db.exec('BEGIN IMMEDIATE')
    let result
    try {
      result = fn()
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    changes.emit('change')
    return result
  }

  function audit(kind, agent, delivery, detail, at = now()) {
    db.prepare('INSERT INTO audit(kind, agent, delivery_id, detail, created_ms) VALUES (?, ?, ?, ?, ?)')
      .run(kind, agent, delivery, detail, at)
  }

  const pairings = new Map()
  for (const id of agents.map(agent => agent.id)) {
    if (id === 'dot' ? config.dotPairing : config.pairing.has(id)) {
      pairings.set(id, makePairingStore(db, vault, now, write, audit, id))
    }
  }
  const dotPairing = pairings.get('dot')

  function viewDelivery(row) {
    return {
      id: row.id,
      messageId: row.message_id,
      agent: row.agent,
      state: row.ack_ms === null ? row.state : 'read',
      detail: row.detail,
      attempts: row.attempts,
      noticeId: row.notice_id ?? row.id,
      round: row.round,
      failures: row.failures,
      updatedAt: row.updated_ms,
      notifiedAt: row.notified_ms,
      readAt: row.ack_ms,
      ...(row.support_start_ms == null ? {} : { support: {
        sentAt: row.support_sent_ms, openedAt: row.support_open_ms, readAt: row.support_ack_ms,
      } }),
    }
  }

  const tasks = makeTasks({ db, vault, write, now, insert, paused, messageById, audit })

  function viewMessage(row) {
    return {
      id: row.id, seq: row.seq, author: row.author, createdAt: row.created_ms, replyTo: row.reply_to,
      body: vault.open(`message:${row.id}`, row.body),
      task: tasks.taskFor(row.id), round: rounds.info(row.id),
      deliveries: db.prepare('SELECT * FROM deliveries WHERE message_id = ? ORDER BY agent').all(row.id).map(viewDelivery),
    }
  }

  const external = makeExternalStore({ db, vault, write, audit, now })
  const rounds = makeRounds({ db, now, external, messageById })

  function panelPost(payload) {
    const target = payload?.to?.[0]
    if (typeof target === 'string' && target.startsWith('api-') && external.get(target)) {
      return post('operador', payload, now(), new Set([target]), payload.teamRound === true)
    }
    if (payload?.teamRound) throw new Problem(400, 'Selecciona una sola API para iniciar la ronda.')
    return post('operador', payload)
  }

  function post(author, payload, at = now(), recipients, teamRound = false) {
    const round = rounds.target(author, payload)
    const input = round
      ? parseMessage({ ...payload, to: [round.agent], replyTo: round.question }, author, new Set([round.agent]))
      : parseMessage(payload, author, recipients)
    if (teamRound) input.digest = 'team-round:' + input.digest
    const fingerprint = vault.fingerprint('room:' + author, input.digest)
    return write(() => {
      const old = db.prepare('SELECT * FROM messages WHERE author = ? AND request_id = ?').get(author, input.requestId)
      if (old) {
        if (!sameSecret(fingerprint, old.digest) && !sameSecret(input.digest, old.digest)) throw new Problem(409, 'El identificador ya pertenece a otro mensaje.')
        return viewMessage(old)
      }
      if (input.replyTo && !db.prepare('SELECT 1 FROM messages WHERE id = ?').get(input.replyTo)) {
        throw new Problem(404, 'No se encontró el mensaje original.')
      }
      insert(author, input, fingerprint, at)
      if (teamRound) rounds.start(input.id, input.to[0])
      if (round) {
        if (paused()) throw new Problem(409, 'La sala está en pausa.')
        rounds.answer(round, author, input.id)
      }
      return viewMessage(db.prepare('SELECT * FROM messages WHERE id = ?').get(input.id))
    })
  }

  function insert(author, input, fingerprint, at) {
    db.prepare('INSERT INTO messages(id, author, body, request_id, digest, created_ms, reply_to) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(input.id, author, vault.seal(`message:${input.id}`, input.body), input.requestId, fingerprint, at, input.replyTo)
    for (const id of input.to) {
      const delivery = randomUUID()
      db.prepare('INSERT INTO deliveries(id, message_id, agent, due_ms, updated_ms) VALUES (?, ?, ?, ?, ?)')
        .run(delivery, input.id, id, at, at)
      audit('queued', id, delivery, null, at)
    }
  }

  function history({ before = Number.MAX_SAFE_INTEGER, limit = 50 } = {}) {
    const rows = db.prepare('SELECT * FROM messages WHERE seq < ? ORDER BY seq DESC LIMIT ?').all(before, limit + 1)
    const more = rows.length > limit
    const messages = rows.slice(0, limit).reverse().map(viewMessage)
    return { messages, nextBefore: more ? messages[0].seq : null }
  }

  function messageById(id) {
    const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(id)
    if (!row) throw new Problem(404, 'No se encontró ese mensaje.')
    return viewMessage(row)
  }

  function inbox(id, limit = 25) {
    return db.prepare(`
      SELECT d.id AS delivery, d.state, m.*
      FROM deliveries d JOIN messages m ON m.id = d.message_id
      WHERE d.agent = ? AND d.ack_ms IS NULL AND d.state <> 'withdrawn' ORDER BY m.seq LIMIT ?
    `).all(id, limit).map(row => ({
      deliveryId: row.delivery, id: row.id, author: row.author, createdAt: row.created_ms, replyTo: row.reply_to,
      task: tasks.taskFor(row.id), round: rounds.info(row.id),
      body: vault.open(`message:${row.id}`, row.body),
    }))
  }

  function ack(id, messageId) {
    return write(() => {
      const row = db.prepare('SELECT * FROM deliveries WHERE agent = ? AND message_id = ?').get(id, messageId)
      if (!row) throw new Problem(404, 'Ese mensaje no está en tu bandeja.')
      if (row.ack_ms !== null || row.state === 'withdrawn') return viewDelivery(row)
      const at = now()
      const updated = db.prepare('UPDATE deliveries SET ack_ms = ?, updated_ms = ?, detail = NULL WHERE id = ? RETURNING *')
        .get(at, at, row.id)
      audit('read', id, row.id, null, at)
      return viewDelivery(updated)
    })
  }

  // A reference only works alongside Duet's OAuth grant. It never carries
  // text or authenticates a caller. Bind it to this delivery and connection.
  function supportRef(id) {
    const link = pairings.get('duet')?.activeLinkId() ?? 'unpaired'
    const digest = vault.fingerprint('support:v1:' + link, id)
    return 'cc1.' + id + '.' + Buffer.from(digest, 'hex').toString('base64url')
  }

  function reserveSupport(job) {
    if (paused() || job.agent !== 'duet' || !config.support) return null
    if (pairings.has('duet') && !pairings.get('duet').activeLinkId()) return null
    const row = db.prepare(`UPDATE deliveries SET support_start_ms = ?
      WHERE id = ? AND agent = 'duet' AND ack_ms IS NULL AND support_start_ms IS NULL
        AND state = 'sending' AND attempts = ? RETURNING id`).get(now(), job.id, job.attempts)
    return row && supportRef(row.id)
  }

  function supportResult(id, sent, rejected = false) {
    if (sent) db.prepare('UPDATE deliveries SET support_sent_ms = ? WHERE id = ?').run(now(), id)
    else if (rejected) db.prepare(`UPDATE deliveries SET support_start_ms = NULL
      WHERE id = ? AND support_sent_ms IS NULL AND support_open_ms IS NULL`).run(id)
  }

  function supportRead(agent, ref, acknowledge) {
    const id = ref.split('.')[1]
    if (!config.support || agent !== 'duet' || !id || !sameSecret(ref, supportRef(id))) throw new Problem(403, 'Referencia de apoyo no válida.')
    if (paused()) throw new Problem(409, 'La sala está en pausa.')
    return write(() => {
      const row = db.prepare("SELECT * FROM deliveries WHERE agent = 'duet' AND id = ? AND support_start_ms IS NOT NULL").get(id)
      if (!row || row.state === 'withdrawn') throw new Problem(404, 'No hay entrega para el apoyo.')
      if (row.support_ack_ms != null) return { support: true, state: 'read', readAt: row.support_ack_ms }
      if (now() - row.support_start_ms > 60 * 60000) throw new Problem(410, 'La referencia de apoyo venció.')
      if (!acknowledge) {
        const message = messageById(row.message_id)
        db.prepare('UPDATE deliveries SET support_open_ms = COALESCE(support_open_ms, ?) WHERE id = ?').run(now(), id)
        return { support: true, author: message.author, body: message.body, createdAt: message.createdAt,
          ...(message.task ? { task: message.task } : {}), ...(message.round ? { round: message.round } : {}) }
      }
      if (!row.support_open_ms) throw new Problem(409, 'Primero lee la entrega de apoyo.')
      const at = now()
      db.prepare('UPDATE deliveries SET support_ack_ms = ? WHERE id = ?').run(at, id)
      audit('support_read', 'duet', id, 'claude_code', at)
      return { support: true, state: 'read', readAt: at }
    })
  }

  function pulseDelivery() {
    return db.prepare(`
      SELECT d.id, d.attempts, d.updated_ms FROM deliveries d JOIN messages m ON m.id = d.message_id
      WHERE d.agent = 'muse' AND d.ack_ms IS NULL AND d.state = 'waiting' AND d.detail = 'muse_pulse'
      ORDER BY d.updated_ms DESC, m.seq DESC LIMIT 1
    `).get()
  }

  function paused() {
    return db.prepare("SELECT value FROM settings WHERE key = 'paused'").get()?.value === '1'
  }

  function setPaused(value) {
    if (paused() === value) return value
    return write(() => {
      db.prepare("INSERT INTO settings VALUES ('paused', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
        .run(value ? '1' : '0')
      audit(value ? 'paused' : 'resumed', null, null, null)
      return value
    })
  }

  function checkReceipts() {
    if (paused()) return
    const at = now()
    const overdue = db.prepare(`
      SELECT id, agent, round FROM deliveries
      WHERE state = 'notified' AND ack_ms IS NULL AND notified_ms <= ?
      ORDER BY notified_ms LIMIT 100
    `).all(at - config.ackTimeout)
    if (!overdue.length) return
    write(() => {
      const update = db.prepare(`
        UPDATE deliveries SET state = ?, detail = ?, due_ms = ?, updated_ms = ?, failures = 0,
          round = round + ?, notice_id = COALESCE(?, notice_id)
        WHERE id = ? AND state = 'notified' AND ack_ms IS NULL
      `)
      for (const row of overdue) {
        const resend = row.round < config.reminders
        const detail = resend ? 'reminder' : 'missing_ack'
        const result = update.run(resend ? 'pending' : 'overdue', detail, at, at, Number(resend),
          resend ? randomUUID() : null, row.id)
        if (result.changes) audit(resend ? 'retrying' : 'overdue', row.agent, row.id, detail, at)
      }
    })
  }

  function claim(agent) {
    const at = now()
    if (paused()) return null
    // A provider might have billed a request before an interruption. Never replay it automatically.
    if (agent.startsWith('api-')) {
      const stale = db.prepare("SELECT id, attempts FROM deliveries WHERE agent = ? AND state = 'sending' AND lease_ms <= ?").all(agent, at)
      for (const job of stale) finish(job, { state: 'failed', detail: 'api_uncertain' })
    }
    const row = db.prepare(`
      UPDATE deliveries SET state = 'sending', attempts = attempts + 1, lease_ms = ?, updated_ms = ?
      WHERE id = (
        SELECT d.id FROM deliveries d JOIN messages m ON m.id = d.message_id
        WHERE d.agent = ? AND d.ack_ms IS NULL AND (
          (d.state = 'pending' AND d.due_ms <= ?) OR (d.state = 'sending' AND d.lease_ms <= ?)
        ) AND NOT EXISTS (
          SELECT 1 FROM settings WHERE key = 'paused' AND value = '1'
        ) ORDER BY d.due_ms, m.seq, d.agent LIMIT 1
      ) RETURNING *
    `).get(at + 45000, at, agent, at, at)
    if (!row) return null
    const message = db.prepare('SELECT created_ms FROM messages WHERE id = ?').get(row.message_id)
    changes.emit('change')
    return { ...viewDelivery(row), createdAt: message.created_ms }
  }

  function finish(job, outcome) {
    return write(() => {
      const at = now()
      if (outcome.reply && job.agent.startsWith('api-')) {
        const result = db.prepare(`UPDATE deliveries SET state = 'read', detail = ?, ack_ms = ?, notified_ms = ?,
          updated_ms = ?, lease_ms = NULL WHERE id = ? AND agent = ? AND attempts = ? AND state = 'sending'
          AND ack_ms IS NULL`).run(outcome.detail, at, at, at, job.id, job.agent, job.attempts)
        if (!result.changes) return false
        // Only a panel-authorized root can fan out. All other replies are terminal.
        const id = randomUUID()
        const to = rounds.question(job, id, at)
        insert(job.agent, { id, body: outcome.reply, to, requestId: job.id, replyTo: job.messageId },
          vault.fingerprint('api:' + job.agent, job.id), at)
        audit('read', job.agent, job.id, outcome.detail, at)
        return true
      }
      const row = db.prepare(`
        UPDATE deliveries SET state = ?, detail = ?, due_ms = ?, updated_ms = ?, lease_ms = NULL,
          failures = CASE WHEN ? = 'pending' THEN failures + 1 ELSE 0 END,
          notified_ms = CASE WHEN ? = 'notified' THEN ? ELSE notified_ms END
        WHERE id = ? AND attempts = ? AND state = 'sending' AND ack_ms IS NULL RETURNING *
      `).get(outcome.state, outcome.detail ?? null, outcome.due ?? at, at, outcome.state, outcome.state, at, job.id, job.attempts)
      if (row) audit(outcome.state === 'pending' ? 'retrying' : outcome.state, row.agent, row.id, outcome.detail ?? null, at)
      return Boolean(row)
    })
  }

  function retry(id) {
    return write(() => {
      const at = now()
      const row = db.prepare(`
        UPDATE deliveries SET state = 'pending', updated_ms = ?, due_ms = ?, detail = NULL, failures = 0,
          notice_id = CASE WHEN state IN ('notified', 'overdue') THEN ? ELSE notice_id END,
          round = CASE WHEN state IN ('notified', 'overdue') THEN round + 1 ELSE round END
        WHERE id = ? AND ack_ms IS NULL AND state IN ('failed', 'waiting', 'notified', 'overdue') RETURNING *
      `).get(at, at, randomUUID(), id)
      if (!row) throw new Problem(409, 'Esta entrega no admite un reintento ahora.')
      audit('queued', row.agent, id, 'manual', at)
      return viewDelivery(row)
    })
  }

  function wakeWaiting(agent, detail) {
    return db.prepare(`
      UPDATE deliveries SET state = 'pending', detail = NULL, due_ms = ?, updated_ms = ?
      WHERE agent = ? AND state = 'waiting' AND detail = ? AND ack_ms IS NULL
    `).run(now(), now(), agent, detail).changes
  }

  function activity(filter = 'todas', before = Number.MAX_SAFE_INTEGER, limit = 35) {
    // Historical events and unresolved deliveries have different pagination cursors.
    const checks = {
      leidas: "ack_ms IS NOT NULL",
      pendientes: "ack_ms IS NULL AND state NOT IN ('failed', 'withdrawn')",
      errores: "ack_ms IS NULL AND state <> 'withdrawn' AND (state IN ('failed', 'overdue') OR failures > 0)",
    }
    let rows
    if (filter === 'todas') {
      rows = db.prepare(`
        SELECT a.*, d.message_id, d.state, d.ack_ms FROM audit a
        LEFT JOIN deliveries d ON d.id = a.delivery_id WHERE a.seq < ? ORDER BY a.seq DESC LIMIT ?
      `).all(before, limit + 1)
    } else {
      if (!Object.hasOwn(checks, filter)) throw new Problem(400, 'Filtro de entregas desconocido.')
      const extra = filter === 'errores' ? "OR (a.kind = 'whatsapp_review' AND a.delivery_id IS NULL)" : ''
      rows = db.prepare(`
        SELECT a.seq, a.agent, a.delivery_id, d.message_id, d.state, d.ack_ms,
          COALESCE(d.updated_ms, a.created_ms) AS created_ms,
          CASE WHEN d.ack_ms IS NOT NULL THEN 'read' WHEN d.failures > 0 AND d.state = 'pending' THEN 'retrying'
            ELSE COALESCE(d.state, a.kind) END AS kind, COALESCE(d.detail, a.detail) AS detail
        FROM audit a LEFT JOIN deliveries d ON d.id = a.delivery_id
        WHERE a.seq < ? AND ((a.delivery_id IS NOT NULL AND (${checks[filter]})
          AND a.seq = (SELECT MAX(seq) FROM audit WHERE delivery_id = a.delivery_id)) ${extra})
        ORDER BY a.seq DESC LIMIT ?
      `).all(before, limit + 1)
    }
    const items = rows.slice(0, limit).map(row => ({
      key: row.seq, kind: row.kind, agent: row.agent, detail: row.detail, createdAt: row.created_ms,
      messageId: row.message_id, deliveryId: row.delivery_id,
      currentState: row.ack_ms != null ? 'read' : row.state,
    }))
    return { items, nextBefore: rows.length > limit ? items.at(-1).key : null }
  }

  function counts() {
    return Object.fromEntries(agents.map(({ id }) => {
      const summary = db.prepare(`
        SELECT COUNT(*) AS pending, COUNT(*) FILTER (WHERE state = 'failed' OR failures > 0) AS failed,
          COUNT(*) FILTER (WHERE state = 'overdue') AS overdue
        FROM deliveries WHERE agent = ? AND ack_ms IS NULL AND state <> 'withdrawn'
      `).get(id)
      const last = db.prepare('SELECT MAX(ack_ms) AS lastRead, MAX(notified_ms) AS lastNotice FROM deliveries WHERE agent = ?').get(id)
      return [id, { ...summary, ...last }]
    }))
  }

  function totals() {
    return db.prepare(`
      SELECT COUNT(*) AS queued, COUNT(notified_ms) AS notified, COUNT(ack_ms) AS read FROM deliveries
    `).get()
  }

  function subscriptions(route) {
    const entries = db.prepare('SELECT * FROM subscriptions WHERE route = ? AND expires_ms > ? ORDER BY expires_ms DESC')
      .all(route, now()).map(row => ({ id: row.id, route, expiresAt: row.expires_ms, ...vault.open(`subscription:${row.id}`, row.target) }))
    if (route !== 'dot' || !config.dotPairing || config.demo) return entries
    const active = dotPairing.activeLinkId()
    return active ? entries.filter(entry => entry.dotLinkId === active) : []
  }

  function saveSubscription(entry) {
    return write(() => {
      if ((entry.dotLinkId || (config.dotPairing && !config.demo && entry.route === 'dot')) &&
          (!entry.dotLinkId || entry.dotLinkId !== dotPairing.activeLinkId())) {
        throw new Problem(401, 'La conexión de Dot cambió durante la solicitud.')
      }
      db.prepare(`
        INSERT INTO subscriptions(id, route, target, expires_ms) VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET target = excluded.target, expires_ms = excluded.expires_ms
      `).run(entry.id, entry.route, vault.seal(`subscription:${entry.id}`, { url: entry.url, secret: entry.secret, dotLinkId: entry.dotLinkId }), entry.expiresAt)
      db.prepare('DELETE FROM subscriptions WHERE route = ? AND id <> ?').run(entry.route, entry.id)
      wakeWaiting('dot', 'dot_unsubscribed')
    })
  }

  function removeSubscription(route, id) {
    return write(() => db.prepare('DELETE FROM subscriptions WHERE route = ? AND id = ?').run(route, id).changes > 0)
  }

  function whatsappSettings(value) {
    const key = 'automata:v1'
    if (value !== undefined) {
      const sealed = vault.seal(key, value)
      db.prepare('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, sealed)
    }
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key)
    return row ? vault.open(key, row.value) : null
  }

  function requestWhatsApp(agent, id, digest, target) {
    const fingerprint = vault.fingerprint('whatsapp:' + agent, digest)
    return write(() => {
      if (paused()) throw new Problem(409, 'El envío de WhatsApp está en pausa.')
      const old = db.prepare('SELECT * FROM whatsapp_requests WHERE agent = ? AND request_id = ?').get(agent, id)
      if (old) {
        if (!sameSecret(fingerprint, old.digest)) throw new Problem(409, 'Ese identificador ya tiene otro destino o contenido.')
        return old.state === 'started' ? 'review' : old.state
      }
      const draft = vault.seal(`approval:${agent}:${id}`, { ...target, nonce: randomUUID() })
      db.prepare("INSERT INTO whatsapp_requests VALUES (?, ?, ?, 'pending', ?, ?)").run(agent, id, fingerprint, draft, now())
      audit('whatsapp_pending', agent, null, null)
      return 'pending'
    })
  }

  function pendingWhatsApp() {
    return db.prepare("SELECT * FROM whatsapp_requests WHERE state = 'pending' ORDER BY created_ms").all().map(row => {
      const { number, text, nonce } = vault.open(`approval:${row.agent}:${row.request_id}`, row.result)
      return { number, text, nonce, agent: row.agent, id: row.request_id, createdAt: row.created_ms }
    })
  }

  // Claim exactly the draft reviewed by the operator before crossing the network.
  function decideWhatsApp({ agent, id, nonce }, approve, credential) {
    return write(() => {
      const row = db.prepare("SELECT * FROM whatsapp_requests WHERE agent = ? AND request_id = ? AND state = 'pending'").get(agent, id)
      if (!row) throw new Problem(409, 'La solicitud ya no está pendiente.')
      const draft = vault.open(`approval:${agent}:${id}`, row.result)
      if (!sameSecret(nonce, draft.nonce)) throw new Problem(403, 'Vuelve a revisar la solicitud.')
      if (approve && paused()) throw new Problem(409, 'El envío de WhatsApp está en pausa.')
      if (approve && !sameSecret(credential, draft.credential)) throw new Problem(409, 'El acceso cambió. Rechaza la solicitud anterior.')
      db.prepare('UPDATE whatsapp_requests SET state = ?, result = NULL WHERE agent = ? AND request_id = ?')
        .run(approve ? 'started' : 'rejected', agent, id)
      audit(approve ? 'whatsapp_started' : 'whatsapp_rejected', agent, null, null)
      return { number: draft.number, text: draft.text }
    })
  }

  function startWhatsApp(agent, id, digest) {
    const fingerprint = vault.fingerprint('whatsapp:' + agent, digest)
    return write(() => {
      if (paused()) throw new Problem(409, 'El envío de WhatsApp está en pausa.')
      const old = db.prepare('SELECT * FROM whatsapp_requests WHERE agent = ? AND request_id = ?').get(agent, id)
      if (old) {
        if (!sameSecret(fingerprint, old.digest) && !sameSecret(digest, old.digest)) throw new Problem(409, 'El identificador está asignado a otro envío.')
        if (old.state === 'done') return { done: true, result: vault.open(`whatsapp:${agent}:${id}`, old.result) }
        throw new Problem(409, 'Verifica ese envío en WhatsApp antes de intentarlo de nuevo.')
      }
      db.prepare("INSERT INTO whatsapp_requests VALUES (?, ?, ?, 'started', NULL, ?)").run(agent, id, fingerprint, now())
      audit('whatsapp_started', agent, null, null)
      return { done: false }
    })
  }

  function finishWhatsApp(agent, id, result, ok) {
    write(() => {
      db.prepare('UPDATE whatsapp_requests SET state = ?, result = ? WHERE agent = ? AND request_id = ?')
        .run(ok ? 'done' : 'review', ok ? vault.seal(`whatsapp:${agent}:${id}`, result) : null, agent, id)
      audit(ok ? 'whatsapp_sent' : 'whatsapp_review', agent, null, null)
    })
  }

  return {
    changes, post, panelPost, external, rounds, history, messageById, inbox, ack, paused, setPaused, claim, finish, retry, checkReceipts, activity, counts, totals, wakeWaiting, tasks,
    subscriptions, saveSubscription, removeSubscription, startWhatsApp, finishWhatsApp, pairings, pulseDelivery,
    reserveSupport, supportResult, supportRead, whatsappSettings, requestWhatsApp, pendingWhatsApp, decideWhatsApp,
    demoSecret: config.demo ? demoWebhookSecret(key) : null,
    close: () => db.close(),
  }
}
