// Keep the command or source selectable if the browser blocks clipboard access.
if (navigator.clipboard?.writeText) for (const button of document.querySelectorAll('.copy')) {
  const status = button.querySelector('[role=status]')
  let timer
  button.hidden = false
  button.onclick = async () => {
    const code = button.closest('.sample').querySelector('pre code')
    try {
      await navigator.clipboard.writeText(code.textContent)
      status.textContent = 'Copied'
    } catch {
      const range = document.createRange()
      range.selectNodeContents(code)
      getSelection().removeAllRanges()
      getSelection().addRange(range)
      status.textContent = 'Selected'
    }
    clearTimeout(timer)
    timer = setTimeout(() => { status.textContent = '' }, 2200)
  }
}
