import { request } from 'node:http'
import { Readable } from 'node:stream'
import { Problem } from './core.js'

export const localOrigin = 'http://localhost:3000'

// Adapt the MCP SDK's fetch to a Unix socket. No DNS, redirects or TCP fallback.
export function localFetch(socketPath, allowPanel = false) {
  return async (input, options = {}) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.origin !== localOrigin || url.username || url.password || url.search || url.hash ||
      !(allowPanel ? url.pathname.startsWith('/api/') : /^\/mcp\/[a-zA-Z0-9_-]+$/.test(url.pathname))) {
      throw new Problem(403, 'Ruta de Automata no permitida.')
    }
    const headers = new Headers(options.headers)
    headers.set('host', url.host)
    headers.set('accept-encoding', 'identity')
    const method = options.method || 'GET'
    return new Promise((resolve, reject) => {
      const req = request({
        socketPath, path: url.pathname, method, agent: false,
        headers: Object.fromEntries(headers), signal: options.signal,
      }, res => {
        const status = res.statusCode
        if (status >= 300 && status < 400) {
          res.destroy()
          return reject(new Problem(502, 'Redirección de Automata rechazada.'))
        }
        const out = new Headers()
        for (let i = 0; i < res.rawHeaders.length; i += 2) out.append(res.rawHeaders[i], res.rawHeaders[i+1])
        const empty = [204, 205, 304].includes(status) || method === 'HEAD'
        if (empty) res.resume()
        resolve(new Response(empty ? null : Readable.toWeb(res), { status, headers: out }))
      })
      req.once('error', reject)
      req.setTimeout(18000, () => req.destroy(new Error('Automata tardó demasiado.')))
      req.end(options.body ?? undefined)
    })
  }
}
