// The offline stand-in for the Tin model: `tin`, `tin:<size>` and an agent with no model: line answer with the mock.
// The docs build, the checks of the snippets the docs show (npm test) and the docs pages' "mock" choice all use this one
// resolver, so none of them downloads a model or starts a local server. `onUse` is told when the mock answered, so the
// page can label the output as mock output. Browser-safe: no Node built-ins.

import { mockChat, type ModelResolver } from './models.ts'

/** True for the names that mean the Tin model: '' (no model: line), `tin`, `tin:0.8b` … */
export const isTinModel = (name: string): boolean => name === '' || /^tin(:[\w.]+)?$/i.test(name)

/** Tin model names answer with the mock; any other name goes to `others`. */
export function standInModels(onUse?: () => void, others?: ModelResolver): ModelResolver {
  return (wanted) => {
    if (!isTinModel(wanted)) return others?.(wanted)
    return {
      chat: (request) => {
        onUse?.()
        return mockChat(request)
      },
      model: 'mock',
    }
  }
}
