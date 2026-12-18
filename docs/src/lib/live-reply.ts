// What a run is doing, as it happens: the model's reply grows piece by piece (the provider's own deltas, through the
// runtime's events), a tool call and its result show where they happen. It is a trace beside the program's own output,
// which stays exactly what print() wrote. Screen readers are not flooded: a growing line is hidden from them and put
// back once, whole, when that turn is over.

/** RuntimeOptions.events (src/runtime.ts AgentEvent). */
export type AgentEvent =
  | { type: 'text'; agent: string; text: string }
  | { type: 'tool'; agent: string; name: string; input: unknown }
  | { type: 'tool_result'; agent: string; name: string; output: string; ok: boolean }

export interface LiveReply {
  event(e: AgentEvent): void
  /** The run is over (or stopped): the last line is complete. */
  end(): void
}

/** `host` gets one row per reply, tool call and result; `who` names the speaker ("tin:2b", "mock"). */
export function liveReply(host: Element, who: () => string, rowAdded?: () => void): LiveReply {
  const open = new Map<string, { row: HTMLElement; text: Text }>()
  const add = (kind: string, label: string, body: string) => {
    const row = Object.assign(document.createElement('div'), { className: `live-row is-${kind}` })
    const text = document.createTextNode(body)
    const span = document.createElement('span')
    span.append(text)
    row.append(Object.assign(document.createElement('b'), { textContent: label }), span)
    host.append(row)
    return { row, text }
  }
  /** A finished line is read out once: it goes back in as a new, whole node. */
  const seal = (agent: string) => {
    const o = open.get(agent)
    if (!o) return
    open.delete(agent)
    o.row.removeAttribute('aria-hidden')
    o.row.classList.remove('is-writing')
    o.row.replaceWith(o.row.cloneNode(true))
  }
  return {
    event(e) {
      if (e.type === 'text') {
        if (!e.text) return
        let o = open.get(e.agent)
        if (!o) {
          o = add('reply', `${who()} says`, '')
          o.row.setAttribute('aria-hidden', 'true')
          o.row.classList.add('is-writing')
          open.set(e.agent, o)
        }
        o.text.appendData(e.text)
      } else {
        seal(e.agent)
        if (e.type === 'tool') add('call', `${who()} calls`, `${e.name}(${JSON.stringify(e.input)})`)
        else add(e.ok ? 'result' : 'bad', e.ok ? 'tool result' : 'tool error', e.output)
      }
      rowAdded?.()
    },
    end() { for (const agent of [...open.keys()]) seal(agent) },
  }
}
