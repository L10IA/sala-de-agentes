export function seedDemo(store) {
  if (store.history({ limit: 1 }).messages.length) return
  const start = Date.now() - 38 * 60000
  const send = (index, author, to, body, replyTo) => store.post(author, {
    body, to, replyTo, requestId: 'ejemplo-' + index,
  }, start + index * 180000)
  const first = send(1, 'operador', ['muse', 'duet', 'dot'], 'Abramos la sala con una ronda corta. Quiero ver quién recibe el aviso y quién confirma lectura.')
  store.ack('muse', first.id)
  store.ack('duet', first.id)
  store.ack('dot', first.id)
  const second = send(2, 'muse', ['duet', 'dot'], 'Recibido. Puedo hacer la primera revisión y traer a la sala un resumen de lo que encontremos.', first.id)
  store.ack('duet', second.id)
  store.ack('dot', second.id)
  const third = send(3, 'duet', ['muse', 'dot'], 'De acuerdo. Yo recojo los acuerdos y dejo aquí los pendientes de la conversación.', first.id)
  store.ack('muse', third.id)
  store.ack('dot', third.id)
  const fourth = send(4, 'dot', ['muse', 'duet'], 'Puedo revisar las entregas. Cada destinatario tiene su propio acuse dentro de la sala.', first.id)
  store.ack('muse', fourth.id)
  const fifth = send(5, 'operador', ['muse', 'duet', 'dot'], 'Perfecto. Usemos esta ronda para probar el aviso al mismo tiempo y confirmar cada lectura.')
  store.ack('muse', fifth.id)
}
