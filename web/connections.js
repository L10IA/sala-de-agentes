const $ = id => document.getElementById(id)
const formats = {
  chat: ['Chat Completions', 'https://api.openai.com/v1/chat/completions', 'Para OpenAI y otros proveedores compatibles con Chat Completions.'],
  messages: ['Messages', 'https://api.anthropic.com/v1/messages', 'Para Anthropic y otras API compatibles con Messages. La clave viaja en la cabecera x-api-key.'],
  json: ['JSON', 'https://api.example.com/agente', 'Enviamos un POST con message y request_id. Tu API debe devolver un objeto JSON con reply de tipo texto.'],
}

export function setupExternal({ api, current, refresh, showToast, writeTo, node, button, badge }) {
  const dialog = $('api-dialog')
  const form = $('api-form')
  const key = $('api-secret')
  const submit = $('api-submit')
  const endpoint = $('api-url')
  const protocol = $('api-protocol')
  const back = $('api-back')
  let pending = false

  function format() {
    const json = protocol.value === 'json'
    const demo = current().demo
    $('api-model-field').hidden = json
    $('api-model').required = !json
    $('api-key-field').hidden = demo
    key.required = !demo && !json
    $('api-key-label').textContent = json ? 'Clave Bearer (opcional)' : 'Clave de API'
    endpoint.placeholder = formats[protocol.value][1]
    $('api-example').textContent = formats[protocol.value][2]
    key.value = ''
  }

  function review(active) {
    $('api-fields').hidden = active
    $('api-review').hidden = !active
    $('api-error').hidden = true
    const demo = current().demo
    $('api-tip').textContent = active ? 'Paso 2 de 2 · Verifica el destino' : demo ?
      'Paso 1 de 2 · Simulación local sin claves ni solicitudes externas. Puedes usar los datos de ejemplo.' :
      'Paso 1 de 2 · Copia los datos desde la consola del proveedor.'
    back.textContent = active ? 'Editar datos' : 'Cancelar'
    submit.textContent = active ? (demo ? 'Simular conexión' : 'Probar y conectar') : 'Revisar conexión →'
    dialog.scrollTop = 0
  }
  function showError(message) {
    $('api-error').textContent = message
    $('api-error').hidden = false
    $('api-error').scrollIntoView({ block: 'nearest' })
  }
  $('api-add').onclick = () => {
    if (!current() || pending) return
    form.reset()
    format()
    review(false)
    if (current().demo) {
      $('api-name').value = 'Analista'
      endpoint.value = 'https://api.example.com/chat'
      $('api-model').value = 'ejemplo'
    }
    dialog.showModal()
  }
  protocol.onchange = () => {
    format()
    if (!current().demo) endpoint.value = ''
  }
  endpoint.oninput = () => { key.value = '' }
  dialog.onclose = () => form.reset()
  dialog.oncancel = event => { if (pending) event.preventDefault() }
  $('api-close').onclick = () => dialog.close()
  back.onclick = () => {
    if ($('api-review').hidden) return dialog.close()
    review(false)
    $('api-name').focus()
  }
  form.onsubmit = async event => {
    event.preventDefault()
    if (pending) return
    const name = $('api-name').value.trim()
    const model = $('api-model').value.trim()
    let url
    try {
      url = new URL(endpoint.value)
      if (url.protocol !== 'https:' || url.port || /[?#@\\\s]/.test(endpoint.value)) throw Error()
    } catch {
      endpoint.focus()
      return showError('Revisa la URL. Usa un dominio HTTPS sin claves, parámetros ni puertos especiales.')
    }
    if ($('api-review').hidden) {
      review(true)
      $('api-host').textContent = [name, formats[protocol.value][0], protocol.value === 'json' ? '' : model].filter(Boolean).join(' · ') + '\n' + url.hostname
      $('api-disclosure').textContent = current().demo ?
        'Solo se simularán la prueba y las respuestas en este dispositivo.' :
        'Al confirmar enviaremos ' + (key.value ? 'tu clave y ' : '') + 'un mensaje de prueba a este dominio. El proveedor podría cobrar la prueba y cada consulta. Verifica que reconoces el dominio.'
      back.focus()
      return
    }
    pending = submit.disabled = back.disabled = $('api-close').disabled = true
    submit.textContent = 'Comprobando…'
    $('api-error').hidden = true
    try {
      const entry = await api('/api/external', { action: 'connect', name, protocol: protocol.value,
        url: url.href, model, secret: key.value, consent: true })
      dialog.close()
      await refresh()
      if (current()) showToast(entry.name + (current().demo ? ' agregado en la demo.' : ' respondió a la prueba. Ya puedes escribirle.'))
    } catch (e) {
      if (!current()) return
      review(false)
      showError(e.message)
    } finally {
      pending = submit.disabled = back.disabled = $('api-close').disabled = false
    }
  }
  async function remove(entry) {
    if (!confirm('¿Desconectar a ' + entry.name + '? Se eliminará la configuración y se cancelarán las entregas pendientes. El historial se conserva. Revoca también la clave en tu proveedor.')) return
    try {
      await api('/api/external', { action: 'remove', id: entry.id })
      await refresh()
      showToast('Agente desconectado.')
    } catch (e) { showToast(e.message) }
  }
  return () => {
    const cards = $('external-cards')
    cards.replaceChildren()
    for (const entry of current().external) {
      const row = node('article', 'agent-connection')
      const identity = node('div', 'connector-identity')
      const label = node('div')
      label.append(node('h2', null, entry.name), badge(current().demo ? 'Simulado' : 'API vinculada', 'positive'))
      identity.append(node('span', 'avatar api-avatar', 'API'), label)
      const detail = node('div', 'connector-detail')
      detail.append(node('strong', null, [entry.host, entry.model, formats[entry.protocol][0]].filter(Boolean).join(' · ')),
        node('p', null, 'Recibe tus mensajes directos. Si inicias una ronda, también recibe las respuestas del equipo.'))
      const actions = node('div', 'agent-actions')
      actions.append(button('button outline', 'Escribir', () => writeTo(entry.id)), button('text-button', 'Desconectar', () => void remove(entry)))
      row.append(identity, detail, actions)
      cards.append(row)
    }
  }
}
