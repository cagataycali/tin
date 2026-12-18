-- Tin for Neovim (0.11+): tree-sitter highlighting from editors/tree-sitter-tin and the `tin lsp` language server.
-- Add this folder to the runtimepath (lazy.nvim: { dir = '<repo>/editors/nvim' }) and run ./build.sh once, which compiles
-- the parser into parser/tin.so next to this file; queries/tin/ holds the generated highlight, locals and injection queries.
if vim.g.loaded_tin then return end
vim.g.loaded_tin = true

vim.api.nvim_create_autocmd('FileType', {
  pattern = 'tin',
  callback = function(ev)
    vim.bo[ev.buf].commentstring = '// %s'
    if pcall(vim.treesitter.start, ev.buf, 'tin') then return end
    vim.notify_once('tin: no tree-sitter parser yet, run editors/nvim/build.sh', vim.log.levels.WARN)
  end,
})

-- `tin lsp`: problems with fixes, hover, definition, references, rename, completion, outline, formatting, semantic tokens
if vim.lsp.config then
  vim.lsp.config('tin', {
    cmd = { vim.g.tin_cmd or 'tin', 'lsp' },
    filetypes = { 'tin' },
    root_markers = { 'tin.toml', '.git' },
  })
  if vim.g.tin_lsp ~= false then vim.lsp.enable('tin') end
end
