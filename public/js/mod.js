/* eslint-env browser */
const form = document.getElementById('bulk-actions')
const toggle = document.getElementById('toggle-all')
const count = document.getElementById('selection-count')
const processSelected = document.getElementById('process-selected')
const deleteSelected = document.getElementById('delete-selected')
const boxes = Array.from(document.querySelectorAll('.package-select:enabled'))

function updateSelection () {
  const selected = boxes.filter(box => box.checked)
  const retryable = selected.filter(box => box.dataset.retryable === 'true')
  toggle.disabled = !boxes.length
  toggle.textContent = boxes.length && selected.length === boxes.length ? 'Deselect All' : 'Select All'
  count.textContent = selected.length + ' of ' + boxes.length + ' selected'
  if (retryable.length !== selected.length) count.textContent += ' (' + retryable.length + ' can be processed)'
  processSelected.disabled = !retryable.length
  if (deleteSelected) deleteSelected.disabled = !selected.length
  return { selected, retryable }
}

toggle.addEventListener('click', () => {
  const select = boxes.some(box => !box.checked)
  boxes.forEach(box => { box.checked = select })
  updateSelection()
})
boxes.forEach(box => box.addEventListener('change', updateSelection))
window.addEventListener('pageshow', updateSelection)
form.addEventListener('submit', event => {
  const { selected, retryable } = updateSelection()
  const deleting = deleteSelected && event.submitter === deleteSelected
  const targets = deleting ? selected : retryable
  const packages = targets.length + ' selected package' + (targets.length === 1 ? '' : 's')
  const message = deleting
    ? 'Delete ' + packages + ' from the registry? This cannot be undone.'
    : 'Process ' + packages + '?'
  if (!targets.length || !event.submitter || !window.confirm(message)) {
    event.preventDefault()
    return
  }
  // A single field avoids the URL-encoded form parameter limit on large lists.
  form.elements.ids.value = targets.map(box => box.value).join(',')
})
updateSelection()
