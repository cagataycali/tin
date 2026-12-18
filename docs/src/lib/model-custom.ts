// The custom choice of the model menu (model-menu.ts): an OpenAI-compatible server, typed by the visitor. No imports:
// the page's script uses it too. Nothing typed reaches the shell or the program unescaped.

/** The choice before the two boxes are filled: a server on this machine. */
export const CUSTOM = { base: 'http://localhost:8000/v1', name: 'model-name' }

export function customChoice(base: string, name: string, keyVar: string, baseVar: string): { model: string; commands: string[] } {
  // a model id: no quotes, braces or spaces (it goes into a Tin string), no | ; ( ) (a fallback chain or a route)
  const id = name.replace(/[^A-Za-z0-9._:\/@+-]/g, '') || CUSTOM.name
  const url = base.replace(/[\s\u0000-\u001f]/g, '') || CUSTOM.base
  return { model: `openai:${id}`, commands: [`export ${baseVar}='${url.replace(/'/g, `'\\''`)}'`, `export ${keyVar}=your-key`] }
}
