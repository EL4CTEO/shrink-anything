// Clipboard access can be unavailable for local files. Both the dialog and
// finding details leave a visible, selectable field when automatic copy fails.
export const clipboard = String.raw`
function copyField(label, value) {
  const field = el('textarea','clipboard')
  field.setAttribute('aria-label', label)
  field.readOnly = true
  field.spellcheck = false
  field.value = value
  field.rows = Math.min(5, Math.ceil(value.length / 52))
  return field
}
function copyButton(label, value, caption, field) {
  const button = el('button','copy',caption)
  button.setAttribute('aria-label', label)
  button.title = label
  const message = text => {
    if (field) $('feedback').textContent = text
    else notice(text)
  }
  button.onclick = async () => {
    try {
      await navigator.clipboard.writeText(value)
      if (button.isConnected) message('Copied to clipboard')
    } catch {
      if (!button.isConnected) return
      const manual = field || copyField(label, value)
      if (!field) {
        detail.querySelector('.clipboard')?.remove()
        button.parentElement.after(manual)
      }
      manual.focus()
      manual.select()
      message('Text selected. Press Ctrl+C or ⌘C to copy.')
    }
  }
  return button
}
`
