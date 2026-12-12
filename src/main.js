import { loadConfig } from './protection.js'
import { buildRoom } from './http.js'

try {
  const config = await loadConfig()
  const room = buildRoom(config, {
    onError: message => console.error(message),
    // Operational codes only. No URLs, request fields, message IDs or credential values.
    onEventCheck: code => console.log('MCP Events · ' + code),
    whatsappLog: code => console.log('Automata · ' + code),
  })
  const { panelPort, mcpPort } = await room.start()
  console.log(`Ágora Sala de Agentes · ${config.demo ? 'demostración local' : 'sala activa'}`)
  console.log(`Panel en ${config.panelHost}:${panelPort}`)
  console.log(`MCP y webhooks en ${config.mcpHost}:${mcpPort}`)
  async function close() {
    await room.stop()
  }
  process.once('SIGINT', close)
  process.once('SIGTERM', close)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
