import { randomBytes } from 'node:crypto'

const values = {
  SALA_DATA_KEY: randomBytes(32).toString('hex'),
  SALA_ADMIN_PASSWORD: randomBytes(24).toString('base64url'),
  SALA_TOKEN_MUSE: randomBytes(32).toString('base64url'),
  SALA_TOKEN_DUET: randomBytes(32).toString('base64url'),
  SALA_TOKEN_DOT: randomBytes(32).toString('base64url'),
  SALA_INGRESS_WEBHOOK_SECRET: 'whsec_' + randomBytes(32).toString('base64'),
}
for (const [name, value] of Object.entries(values)) console.log(name + '=' + value)
