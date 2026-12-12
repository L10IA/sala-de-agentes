import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { demoWebhookSecret } from '../src/core.js'
import { signedRequest } from '../src/wake.js'

const message = process.argv.slice(2).join(' ').trim() || 'Prueba local del webhook para los tres agentes.'
if (process.env.SALA_MODE === 'live') throw new Error('Este comando solo se usa en la demo local.')
const key = await readFile(join(process.env.SALA_DATA_DIR || 'data/demo', 'demo.key'))
const request = signedRequest(demoWebhookSecret(key), randomUUID(), { body: message })
const port = Number(process.env.SALA_MCP_PORT || 8788)
const result = await fetch('http://127.0.0.1:' + port + '/hooks/messages', { method: 'POST', redirect: 'error', ...request })
const output = await result.json()
console.log(JSON.stringify(output, null, 2))
if (!result.ok) process.exitCode = 1
