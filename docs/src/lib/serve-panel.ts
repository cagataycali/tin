// The playground's request box for a server program: its endpoints, a path, a body, Send.

import type { Endpoint } from './play-host.ts'

export function servePanel(send: (r: Endpoint) => void) {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
  const box = $('serve'), pick = $<HTMLSelectElement>('s-endpoint'), path = $<HTMLInputElement>('s-path'), body = $<HTMLInputElement>('s-body')
  let list: Endpoint[] = []
  const fill = () => {
    const e = list[pick.selectedIndex]
    if (!e) return
    path.value = e.path
    body.value = e.body
  }
  const go = () => {
    const e = list[pick.selectedIndex]
    if (e) send({ method: e.method, path: path.value, body: e.method === 'GET' ? '' : body.value })
  }
  pick.addEventListener('change', fill)
  $('s-send').addEventListener('click', go)
  for (const field of [path, body]) field.addEventListener('keydown', (k) => { if (k.key === 'Enter' && !k.metaKey && !k.ctrlKey) go() })
  return {
    show(endpoints: Endpoint[]) {
      list = endpoints
      pick.replaceChildren(...list.map((e) => new Option(`${e.method} ${e.path}`)))
      fill()
      box.hidden = false
    },
    hide() { box.hidden = true },
  }
}
