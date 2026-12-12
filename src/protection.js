import { readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Decrypter, Encrypter, identityToRecipient } from 'age-encryption'
import { readConfig } from './config.js'

export async function sealSettings(identity, settings) {
  const recipient = await identityToRecipient(identity)
  if (!recipient.startsWith('age1pq1')) throw new Error('La identidad de la sala debe ser híbrida.')
  const encrypter = new Encrypter()
  encrypter.addRecipient(recipient)
  return encrypter.encrypt(JSON.stringify(settings))
}

export async function openSettings(identity, encrypted) {
  if (!identity.startsWith('AGE-SECRET-KEY-PQ-1')) throw new Error('Se requiere la identidad híbrida de age.')
  const decrypter = new Decrypter()
  decrypter.addIdentity(identity)
  const settings = JSON.parse(await decrypter.decrypt(encrypted, 'text'))
  if (settings.SALA_MODE !== 'live') throw new Error('El archivo cifrado debe corresponder a la sala activa.')
  return settings
}

async function privateFile(file) {
  const info = await stat(file)
  // LoadCredential mounts a read-only copy for this unit. Its per-user ACL
  // can set the group read mask even when the owning group has no access.
  const systemdCopy = process.platform === 'linux' && info.uid === 0 &&
    dirname(file) === '/run/credentials/agora-sala.service' &&
    process.env.CREDENTIALS_DIRECTORY === dirname(file)
  const forbidden = systemdCopy ? 0o337 : 0o077
  if (!info.isFile() || (process.platform !== 'win32' && (info.mode & forbidden))) {
    throw new Error('Protege los archivos privados de la sala con permisos 0600 o 0400.')
  }
  return readFile(file)
}

export async function loadConfig(env = process.env) {
  const directory = env.CREDENTIALS_DIRECTORY
  const identityPath = env.SALA_IDENTITY_FILE || (directory && join(directory, 'identity'))
  const vaultPath = env.SALA_VAULT_FILE || (directory && join(directory, 'vault'))
  let settings = env
  if (identityPath || vaultPath) {
    if (!vaultPath || !identityPath) throw new Error('La configuración cifrada requiere su archivo de identidad.')
    const identity = (await privateFile(identityPath)).toString().trim()
    settings = await openSettings(identity, await privateFile(vaultPath))
  }
  const config = readConfig({ ...settings, SALA_AUTOMATA_LOCAL: settings.SALA_AUTOMATA_LOCAL ?? env.SALA_AUTOMATA_LOCAL })
  config.pulse = (settings.SALA_MUSE_PULSE ?? env.SALA_MUSE_PULSE) === '1' && !config.demo
  config.sealed = Boolean(vaultPath)
  const certPath = env.SALA_TLS_CERT_FILE || (directory && join(directory, 'certificate'))
  const keyPath = env.SALA_TLS_KEY_FILE || (directory && join(directory, 'private-key'))
  if (certPath || keyPath) {
    if (!certPath || !keyPath || config.demo) throw new Error('Configura ambos archivos TLS en modo activo.')
    const connector = settings.SALA_TLS_CONNECTOR ?? 'strict'
    if (!['strict', 'prefer'].includes(connector)) throw new Error('Elige strict o prefer para el conector TLS.')
    config.tls = { connector, cert: await readFile(certPath), key: await privateFile(keyPath) }
  }
  if (vaultPath && !config.tls) throw new Error('El despliegue con bóveda requiere TLS directo.')
  return config
}
