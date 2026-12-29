const TEXT_FIELDS = 'textarea, [contenteditable], .monaco-editor, [role="textbox"], ' +
  'input:not([type="checkbox"], [type="radio"], [type="button"], [type="submit"], [type="range"], [type="color"], [type="file"])';
const MODAL = 'dialog[open], [role="dialog"][aria-modal="true"]';

/** Selects the text view or the table rows the user is in, and nothing anywhere else. */
function selectWithin(target: Element) {
  const selection = window.getSelection();
  const anchor = selection?.anchorNode;
  // A click on plain text leaves the focus on an ancestor, so the caret says more.
  const node = anchor && target.contains(anchor) ? anchor : target;
  const area = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('pre, [data-select-all]');
  const modal = document.querySelector(MODAL);
  if (!area || (modal && !modal.contains(area))) return;
  if (area.dataset.selectAll !== 'rows') {
    selection?.selectAllChildren(area);
    return;
  }
  const rows = area.querySelector<HTMLInputElement>('thead input[type="checkbox"]');
  if (!rows) return;
  // Selected text would win over the selected rows when copying.
  selection?.removeAllRanges();
  if (!rows.checked) rows.click();
}

/** Keeps Cmd/Ctrl+A from selecting the whole interface as if it were a web page. */
export function installSelectAll() {
  window.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey ||
      event.key.toLowerCase() !== 'a' || !(event.target instanceof Element) || event.target.closest(TEXT_FIELDS)) return;
    event.preventDefault();
    selectWithin(event.target);
  });
  // Select All in the macOS Edit menu sends no key. It starts at the body, unlike a drag.
  document.addEventListener('selectstart', (event) => {
    if (event.target !== document.body && event.target !== document.documentElement) return;
    event.preventDefault();
    selectWithin(document.activeElement ?? document.body);
  });
}
