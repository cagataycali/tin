// The docs browser checks never download or run a model: every page they open has the switch set to "mock" (the shared
// stand-in, src/stand-in.ts), and requests for model weights are refused, on any machine.
export function offlineModels(browser, { pick = true } = {}) {
  const make = browser.newContext.bind(browser)
  browser.newContext = async (options) => {
    const ctx = await make(options)
    if (pick) await ctx.addInitScript(() => { try { localStorage.setItem('tin.model', 'mock') } catch {} })
    await ctx.route(/^https:\/\/([\w.-]+\.)?(huggingface\.co|hf\.co)\//, (route) => route.abort())
    return ctx
  }
  return make
}
