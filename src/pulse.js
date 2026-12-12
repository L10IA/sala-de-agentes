import { createPrivateKey, createPublicKey, hkdfSync, sign } from 'node:crypto'
import { encryption, sameSecret, sha256, Problem } from './core.js'

// Muse's hook has no connector credentials. Every response is the same size
// and both states are signed. Only the agent gets the wake verification key.
// The encrypted checkpoint is advisory: reading/replaying it never consumes work.
export function makePulse(config, store, now) {
  if (!config.pulse || !config.dataKey || config.museWebhook || config.muse) return null
  // Public protocol identifier. Keep stable across upgrades for existing hook signatures.
  const protocolSalt = 'agora-pulse-v1'
  const derive = label => Buffer.from(hkdfSync('sha256', config.dataKey, protocolSalt, label, 32))
  const codec = encryption(derive('checkpoint'))
  let binding, active, idle, publicKey
  function keys() {
    const current = store.pairings.get('muse')?.activeLinkId() ?? (config.pairing.has('muse') ? '' : 'static')
    if (current !== binding) {
      // RFC 8410 PKCS#8 Ed25519 prefix, followed by a 32-byte seed.
      const key = label => createPrivateKey({ format: 'der', type: 'pkcs8',
        key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), derive(label + ':' + current)]) })
      active = key('wake')
      idle = key('idle')
      publicKey = createPublicKey(active).export({ type: 'spki', format: 'der' }).toString('base64')
      binding = current
    }
    return Boolean(current)
  }
  function info() {
    if (!keys()) return null
    return { url: config.mcpOrigin + '/pulse/v1', public_key_spki_base64: publicKey, algorithm: 'Ed25519' }
  }
  let budget = 60, last = now()
  function poll(previous) {
    const at = now()
    budget = Math.min(60, budget + Math.max(0, at - last) / 100)
    last = at
    if (budget < 1) throw new Problem(429, 'Espera antes de volver a consultar.')
    --budget
    const linked = keys()
    const pending = store.pulseDelivery()
    const enabled = linked && pending && !store.paused()
    const generation = pending ? Math.min(config.reminders, Math.floor(Math.max(0, at - pending.updated_ms) /
      Math.max(60000, config.ackTimeout))) : 0
    const marker = sha256(JSON.stringify([binding, pending?.id, pending?.attempts, generation]))
    let prior
    if (typeof previous === 'string' && /^[A-Za-z0-9_-]{126}$/.test(previous)) {
      try { prior = codec.open('pulse-v1', previous) } catch { /* Invalid checkpoint means first poll. */ }
    }
    const cursor = codec.seal('pulse-v1', marker)
    const payload = 'v1.' + Math.floor(at / 1000) + '.' + cursor
    const signature = sign(null, Buffer.from(payload), enabled && !sameSecret(prior, marker) ? active : idle)
    return { payload, signature: signature.toString('base64') }
  }
  return { info, poll }
}
