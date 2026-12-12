import { randomUUID } from 'node:crypto'
import { agentIds, agentLabel, identifier, plainObject, Problem, sameSecret } from './core.js'

const closed = new Set(['done', 'cancelled'])
const words = {
  create: 'Encargo', assign: 'Reasignación', revise: 'Cambios del operador', accept: 'Resultado aceptado',
  cancel: 'Encargo cancelado', entregar: 'Propuesta', aprobar: 'Revisión favorable',
  corregir: 'Cambios solicitados', delegar: 'Delegación', bloqueo: 'Bloqueo',
}
const conflict = message => { throw new Problem(409, message) }
function text(input, max) {
  if (typeof input !== 'string' || !input.trim() || input.length > max) {
    throw new Problem(400, 'Escribe entre 1 y ' + max + ' caracteres.')
  }
  return input.trim()
}
function checkTeam(owner, reviewer) {
  if (!agentIds.has(owner) || (reviewer !== null && (!agentIds.has(reviewer) || reviewer === owner))) {
    throw new Problem(400, 'Usa un responsable y un revisor distintos.')
  }
}

export function makeTasks({ db, vault, write, now, insert, paused, messageById, audit }) {
  // One immutable event and one ordinary room message per transition. No second queue.
  db.exec('CREATE TABLE IF NOT EXISTS task_events (' +
    'seq INTEGER PRIMARY KEY, task_id TEXT NOT NULL, version INTEGER NOT NULL, ' +
    'message_id TEXT NOT NULL UNIQUE REFERENCES messages(id), snapshot TEXT NOT NULL, ' +
    'UNIQUE(task_id, version))')
  const last = db.prepare('SELECT * FROM task_events WHERE task_id=? ORDER BY version DESC LIMIT 1')
  const byTurn = db.prepare('SELECT * FROM task_events WHERE message_id=?')
  const open = row => vault.open('task:' + row.message_id, row.snapshot)
  const taskFor = turn => {
    const row = byTurn.get(turn)
    if (!row) return undefined
    const task = open(row)
    return { ...task, active: !!task.next && last.get(row.task_id).message_id === turn }
  }
  function detail(id) {
    const row = last.get(identifier(id))
    if (!row) throw new Problem(404, 'No se encontró el encargo.')
    const history = db.prepare('SELECT * FROM task_events WHERE task_id=? ORDER BY version').all(id)
    const timeline = history.map(event => {
      const { action, actor, note, at, turn, next, version, support } = open(event)
      return { action, actor, note, at, turn, next, version, support }
    })
    const current = messageById(row.message_id)
    return { ...current.task, timeline, delivery: current.deliveries[0] ?? null }
  }
  function list() {
    return db.prepare('SELECT * FROM task_events WHERE seq IN (SELECT MAX(seq) FROM task_events GROUP BY task_id) ORDER BY seq DESC')
      .all().map(row => {
        const { id, version, objective, owner, reviewer, status, next, at } = open(row)
        return { id, version, title: objective.slice(0, 140), owner, reviewer, status, next, at }
      })
  }

  function operator(prev, input) {
    if (input.action === 'create') {
      const { owner, reviewer = null } = input
      checkTeam(owner, reviewer)
      const objective = text(input.objective, 2000)
      const criteria = text(input.criteria, 1000)
      return { id: randomUUID(), owner, reviewer, objective, criteria, next: owner,
        status: 'work', route: [owner], note: objective, draft: null, correction: false }
    }
    if (!prev || prev.version !== input.version || closed.has(prev.status)) conflict('El encargo cambió. Actualiza la vista.')
    if (input.action === 'cancel') return { ...prev, status: 'cancelled', next: null, note: 'Operador canceló el encargo.' }
    if (input.action === 'accept' && prev.status === 'ready') {
      return { ...prev, status: 'done', next: null, note: 'Operador aceptó el resultado en la sala.' }
    }
    if (input.action === 'assign' || input.action === 'revise') {
      const owner = input.action === 'assign' ? input.owner : prev.owner
      const reviewer = input.action === 'assign' ? input.reviewer ?? null : prev.reviewer
      checkTeam(owner, reviewer)
      return { ...prev, owner, reviewer, next: owner, status: 'work', route: [owner],
        correction: false, note: text(input.note, 1500) }
    }
    conflict('Esta acción no corresponde a la fase actual.')
  }

  function participant(prev, who, raw) {
    if (prev.next !== who) throw new Problem(403, 'El turno corresponde a otra persona.')
    const command = /^\/(entregar|delegar|aprobar|corregir|bloqueo)\s+([\s\S]+)$/i.exec(text(raw, 9000))
    if (!command) throw new Problem(400, 'Indica una acción de encargo y su contenido.')
    const action = command[1].toLowerCase()
    const note = text(command[2], 8000)
    const task = { ...prev, action, note }
    if (action === 'bloqueo') return { ...task, next: null, status: 'blocked' }
    if (prev.status === 'work') {
      if (action === 'entregar') return { ...task, draft: note, next: prev.reviewer, status: prev.reviewer ? 'review' : 'ready' }
      if (action === 'delegar') {
        const match = /^(muse|dot|duet)\s+([\s\S]+)$/i.exec(note)
        if (!match) throw new Problem(400, 'Usa /delegar agente motivo.')
        const target = match[1].toLowerCase()
        checkTeam(target, prev.reviewer)
        if (prev.route.includes(target)) conflict('Esa delegación crearía un ciclo.')
        return { ...task, next: target, owner: target, route: [...prev.route, target], note: text(match[2], 1500) }
      }
    }
    if (prev.status === 'review') {
      if (action === 'aprobar') return { ...task, next: null, status: 'ready' }
      if (action === 'corregir') {
        // A second unresolved disagreement goes to Operador instead of ping-ponging forever.
        return { ...task, status: prev.correction ? 'blocked' : 'work',
          next: prev.correction ? null : prev.owner, correction: true }
      }
    }
    conflict('La acción no corresponde a tu turno.')
  }

  function change(actor, raw, parent = null) {
    const input = plainObject(raw)
    const requestId = identifier(input.requestId)
    const digest = vault.fingerprint('task-request:' + actor, JSON.stringify([parent, input]))
    return write(() => {
      const existing = db.prepare('SELECT id,digest FROM messages WHERE author=? AND request_id=?').get(actor, requestId)
      if (existing) {
        if (!sameSecret(existing.digest, digest)) conflict('La solicitud ya se utilizó con otro contenido.')
        return messageById(existing.id)
      }
      if (paused() && !(actor === 'operador' && input.action === 'cancel')) conflict('La sala está en pausa.')
      let previous, task
      if (actor === 'operador') {
        if (input.action !== 'create') {
          const row = last.get(identifier(input.id))
          if (!row) throw new Problem(404, 'No se encontró el encargo.')
          previous = open(row)
        }
        task = { ...operator(previous, input), action: input.action }
      } else {
        const row = byTurn.get(identifier(parent))
        if (!row || last.get(row.task_id).message_id !== parent) conflict('El turno ya terminó o no existe.')
        previous = open(row)
        task = participant(previous, actor, input.body)
      }
      const at = now(), turn = randomUUID()
      const receipt = actor === 'duet' && db.prepare('SELECT id FROM deliveries WHERE message_id=? AND agent=? AND support_ack_ms IS NOT NULL').get(parent, actor)
      const support = Boolean(receipt && requestId === 'apoyo-' + receipt.id)
      Object.assign(task, { actor, support, at, turn, version: (previous?.version ?? 0) + 1 })
      const heading = (support ? '[Claude Code · apoyo de Duet] ' : '') + words[task.action] +
        (task.next ? ' → ' + agentLabel[task.next] : '')
      const content = task.action === 'create' ? task.objective + '\n\nCriterio de entrega\n' + task.criteria : task.note
      if (previous && !support) {
        const removed = db.prepare("UPDATE deliveries SET state='withdrawn', detail=NULL, updated_ms=? WHERE message_id=? AND ack_ms IS NULL RETURNING id,agent")
          .all(at, previous.turn)
        for (const row of removed) audit('withdrawn', row.agent, row.id, null, at)
      }
      insert(actor, { id: turn, requestId, replyTo: previous?.turn ?? null, to: task.next ? [task.next] : [],
        body: heading + '\n' + content }, digest, at)
      db.prepare('INSERT INTO task_events(task_id,version,message_id,snapshot) VALUES (?,?,?,?)')
        .run(task.id, task.version, turn, vault.seal('task:' + turn, task))
      return messageById(turn)
    })
  }

  function respond(actor, input) {
    const parent = input.replyTo
    const reserved = typeof input.body === 'string' && /^\s*\/(entregar|delegar|aprobar|corregir|bloqueo)\b/i.test(input.body)
    if (typeof parent !== 'string' || !byTurn.get(parent)) {
      if (reserved) throw new Problem(400, 'Se requiere reply_to con un turno de encargo.')
      return null
    }
    return change(actor, { requestId: input.requestId, body: input.body }, parent)
  }

  return { list, detail, taskFor, respond, operate: input => change('operador', input) }
}
