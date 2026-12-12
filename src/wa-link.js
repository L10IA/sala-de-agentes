import { randomBytes, createHmac } from 'node:crypto'
import { Problem, plainObject } from './core.js'
import { localFetch, localOrigin } from './wa-socket.js'

const accounts = {
  personal: { label: 'Ágora Personal', agents: ['muse'] },
  trabajo: { label: 'Ágora Trabajo', agents: ['duet', 'dot'] },
}
const readTools = ['get-connection-status', 'list-chats', 'read-messages', 'search-messages']
const unavailable = () => new Problem(503, 'Automata no está disponible. La sala sigue activa.')
const checked = id => {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw unavailable()
  return id
}
function phone(row) {
  const digits = String(row.ownerJid || row.number || '').split(/[:@]/)[0].replace(/^\+/, '')
  return /^\d{7,16}$/.test(digits) ? digits : ''
}

export function makeLinks(config, store, dependencies = {}) {
  if (config.demo || !config.automataSocket || Object.values(config.automata).some(Boolean)) return null
  const fetchApi = dependencies.automataAdminFetch ?? localFetch(config.automataSocket, true)
  const info = store.whatsappSettings() ?? {
    password: randomBytes(36).toString('base64url'), lines: {}, established: false,
  }
  const save = () => store.whatsappSettings(info)
  const log = dependencies.whatsappLog ?? (() => {})
  const credentials = { email: 'sala@agora.invalid', password: info.password }
  let session = ''
  let serial = Promise.resolve()
  const queue = fn => {
    const next = serial.then(fn)
    serial = next.catch(() => {})
    return next
  }
  function digest(n) { return createHmac('sha256', info.password).update(n).digest('hex') }
  async function request(path, method = 'GET', body, retry = true) {
    const headers = { origin: localOrigin, accept: 'application/json' }
    if (body) headers['content-type'] = 'application/json'
    if (session) headers.cookie = session
    const response = await fetchApi(localOrigin + '/api/' + path, {
      method, headers, signal: AbortSignal.timeout(16000), body: body && JSON.stringify(body),
    })
    const cookie = response.headers.getSetCookie().find(line => line.startsWith('automata_session='))
    if (cookie) session = cookie.split(';')[0]
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      if (response.status === 401 && retry && !path.startsWith('auth/')) {
        session = ''
        await login()
        return request(path, method, body, false)
      }
      log('api_' + path.split('/')[0] + '_' + response.status)
      throw new Problem(502, 'Automata rechazó la operación (' + response.status + '). Vuelve a comprobar la cuenta.')
    }
    return response.status === 204 ? {} : response.json()
  }
  async function login() {
    if (session) return
    const policy = await request('auth/signup-policy')
    if (policy.billing !== false || policy.verification !== false) {
      throw new Problem(409, 'Se requiere Automata autoalojado sin facturación ni correo externo.')
    }
    save() // Save before signup so a lost response does not lose the admin credential.
    if (!info.established && policy.selfSignup === 'open') {
      await request('auth/signup', 'POST', { ...credentials, name: 'Sala de Agentes' })
    } else {
      await request('auth/login', 'POST', credentials)
    }
    if (!session) throw unavailable()
    try {
      await request('org', 'PATCH', { recordToolCalls: false, membersCreateConnections: false }, false)
      info.established = true
      save()
    } catch (error) { session = ''; throw error }
  }

  function view(line, remote) {
    const saved = info.lines[line]
    const number = phone(remote)
    const open = remote.state === 'open' && !!number && !remote.stalled && !remote.looping && !remote.flapping && !remote.sessionLost
    const mismatch = !!saved?.bound && !!number && saved.bound !== digest(number)
    return {
      state: mismatch ? 'changed' : open ? 'open' : remote.state === 'connecting' ? 'connecting' : 'offline',
      ending: number.slice(-4), access: saved?.mode ?? null,
      ready: !!saved?.mode && open && !mismatch,
    }
  }
  async function inspect(line) {
    const link = info.lines[line]
    if (!link) return { state: 'new' }
    const data = await request('instances/' + checked(link.id))
    if (data.instance?.id !== link.id || data.instance.kind !== 'whatsapp') throw unavailable()
    return data
  }
  async function ensure(line) {
    if (info.lines[line]) return
    const label = accounts[line].label
    const { instances } = await request('instances')
    const hits = instances.filter(x => x.label === label && x.kind === 'whatsapp')
    if (hits.length > 1) throw new Problem(409, 'Hay varias conexiones con el mismo nombre.')
    const target = hits[0] ?? (await request('instances', 'POST', { label, kind: 'whatsapp', fullHistory: false })).instance
    const id = checked(target?.id)
    if (Object.values(info.lines).some(x => x.id === id)) throw new Problem(409, 'Los números necesitan conexiones distintas.')
    info.lines[line] = { id, grants: {} }
    save()
  }
  function deactivate(line) {
    const link = info.lines[line]
    delete link.mode
    save()
    for (const agent of accounts[line].agents) config.automata[agent] = null
  }
  async function revoke(line) {
    const link = info.lines[line]
    deactivate(line)
    for (const [agent, grant] of Object.entries(link.grants)) {
      await request('tokens/' + checked(grant.id), 'DELETE')
      delete link.grants[agent]
      save()
    }
    log(line + '_off')
  }
  function entry(line, agent) {
    const link = info.lines[line]
    const grant = link.grants[agent]
    return {
      url: new URL('/mcp/' + checked(link.id), localOrigin), token: grant.token,
      socket: config.automataSocket, tools: grant.tools, line,
    }
  }
  function publish(line) {
    const link = info.lines[line]
    if (!link?.bound || !link.mode || !accounts[line].agents.every(id => link.grants[id])) return
    for (const agent of accounts[line].agents) config.automata[agent] = entry(line, agent)
  }
  for (const line of Object.keys(accounts)) publish(line)

  async function authorize(line, input, probe) {
    const link = info.lines[line]
    const remote = await inspect(line)
    const number = phone(remote)
    const other = line === 'personal' ? 'trabajo' : 'personal'
    if (view(line, remote).state !== 'open' || !number || input.ending !== number.slice(-4)) {
      throw new Problem(409, 'Confirma las últimas cuatro cifras del número conectado.')
    }
    if (info.lines[other]?.bound === digest(number) || (info.lines[other] && phone(await inspect(other)) === number)) {
      throw new Problem(409, 'El personal y el de trabajo deben ser dos números distintos.')
    }
    if (!['read', 'text'].includes(input.mode)) throw new Problem(400, 'Selecciona los permisos.')
    if (link.mode) throw new Problem(409, 'Retira los permisos actuales antes de cambiarlos.')
    if (Object.keys(link.grants).length) await revoke(line)
    const tools = input.mode === 'read' ? readTools : [...readTools, 'send-text-message']
    try {
      for (const agent of accounts[line].agents) {
        const { token, record } = await request('instances/' + checked(link.id) + '/tokens', 'POST', {
          label: 'Ágora · ' + agent, expiry: 'never', all_chats: true, all_tools: false, tool_names: tools,
        })
        if (typeof token !== 'string' || token.length < 20 ||
            Object.values(info.lines).some(x => Object.values(x.grants).some(g => g.token === token))) throw unavailable()
        link.grants[agent] = { token, id: checked(record?.id), tools }
        save()
        await probe(entry(line, agent), number)
      }
      link.bound = digest(number)
      if (line === 'personal') link.ownerNumber = number
      link.mode = input.mode
      save()
      publish(line)
      log(line + '_verified_' + input.mode)
    } catch (error) {
      await revoke(line)
      throw error
    }
    return view(line, remote)
  }

  async function handle(input, probe) {
    return queue(async () => {
      try {
        plainObject(input)
        const { line, action } = input
        if (!Object.hasOwn(accounts, line) || typeof line !== 'string') throw new Problem(400, 'Selecciona la línea de WhatsApp.')
        if (action === 'revoke' && info.lines[line]) deactivate(line)
        await login()
        if (action === 'qr') {
          await ensure(line)
          const link = info.lines[line]
          if (link.mode || Object.keys(link.grants).length) throw new Problem(409, 'Retira el acceso antes de volver a vincular.')
          const data = await request('instances/' + checked(link.id) + '/qr')
          if (data.state === 'open') return view(line, await inspect(line))
          const png = data.qr?.base64?.replace(/^data:image\/png;base64,/, '')
          return { state: 'connecting', png: typeof png === 'string' && png.length < 350000 && /^iVBOR[a-zA-Z0-9+/=]+$/.test(png) ? png : null }
        }
        if (action === 'authorize') return await authorize(line, input, probe)
        if (action === 'revoke' && info.lines[line]) await revoke(line)
        else if (action !== 'status') throw new Problem(400, 'Operación de WhatsApp no válida.')
        if (!info.lines[line]) return { state: 'new', ready: false }
        return view(line, await inspect(line))
      } catch (error) {
        if (error instanceof Problem) throw error
        throw unavailable()
      }
    })
  }
  async function verify(agent, original) {
    const line = original.line
    if (!line || !accounts[line]?.agents.includes(agent)) throw unavailable()
    return queue(async () => {
      try {
        await login()
        const remote = await inspect(line)
        const link = info.lines[line]
        if (!link?.mode || config.automata[agent] !== original || !view(line, remote).ready) {
          throw new Problem(409, 'Verifica el número y su estado en Conexiones.')
        }
      } catch (error) {
        if (error instanceof Problem) throw error
        throw unavailable()
      }
    })
  }
  async function ownNumber() {
    const personal = config.automata.muse
    if (!personal?.socket || !info.lines.personal?.ownerNumber) throw new Problem(409, 'Falta confirmar tu WhatsApp personal.')
    await verify('muse', personal)
    return info.lines.personal.ownerNumber
  }
  return { handle, verify, ownNumber }
}
