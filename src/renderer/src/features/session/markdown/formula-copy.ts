/** Ancestors a partial selection keeps in the rich text, as the browser's own copy does. */
const CONTEXT = 'ul,ol,table,thead,tbody,tfoot,tr,strong,b,em,i,s,del,a,code,pre'
/** What must not load a second time while the selection's copy is in the page. */
const LOADS = 'iframe,webview,object,embed,video,audio,script'

const elementOf = (node: Node): Element | null =>
  node instanceof Element ? node : node.parentElement

const formulaAt = (node: Node): Element | null => elementOf(node)?.closest('[data-tex]') ?? null

// KaTeX pads its drawing with zero-width spaces.
const hasText = (range: Range): boolean => /[^\s\u200b]/.test(range.toString())

/** The selection with each formula it starts or ends in taken whole, or left out if only touched. */
function wholeFormulas(selected: Range): Range {
  const range = selected.cloneRange()
  const first = formulaAt(range.startContainer)
  const last = formulaAt(range.endContainer)
  if (first && first === last) {
    range.selectNode(first)
    return range
  }
  if (first) {
    const part = selected.cloneRange()
    part.setEndAfter(first)
    if (hasText(part)) range.setStartBefore(first)
    else range.setStartAfter(first)
  }
  if (last) {
    const part = selected.cloneRange()
    part.setStartBefore(last)
    if (hasText(part)) range.setEndAfter(last)
    else range.setEndBefore(last)
  }
  return range
}

/** The formula's source between dollar signs, as text a rich editor keeps the lines of. */
function sourceOf(formula: Element): HTMLElement {
  const tex = formula.getAttribute('data-tex') ?? ''
  const block = formula.hasAttribute('data-math-block')
  // Markdown reads the text after an opening `$$` as the formula only if it closes on that line.
  const edge = block && tex.includes('\n') ? '\n' : ''
  const text = block ? `$$${edge}${tex}${edge}$$` : `$${tex}$`
  const element = formula.ownerDocument.createElement(block ? 'div' : 'span')
  element.style.whiteSpace = 'pre-wrap'
  text.split('\n').forEach((line, i) => {
    if (i > 0) element.append(formula.ownerDocument.createElement('br'))
    element.append(line)
  })
  return element
}

/** Drops what the browser's own copy leaves out: hidden elements and unselectable text. */
function dropUncopied(stage: HTMLElement): void {
  const skipped: HTMLElement[] = []
  const hidden: Element[] = []
  const unselectable: Element[] = []
  // Every style is read before the first removal, so the page computes them once.
  for (const element of stage.querySelectorAll<HTMLElement>('*')) {
    const style = getComputedStyle(element)
    if (style.contentVisibility === 'auto') skipped.push(element)
    if (style.display === 'none') hidden.push(element)
    else if ((style.userSelect || style.webkitUserSelect) === 'none') unselectable.push(element)
  }
  // Off screen these skip their layout, which would leave them without text.
  for (const element of skipped) element.style.contentVisibility = 'visible'
  for (const element of hidden) element.remove()
  // Innermost first: an unselectable element stays only around something selectable.
  for (const element of unselectable.reverse()) {
    for (const child of [...element.childNodes]) if (child instanceof Text) child.remove()
    if (element.childNodes.length === 0) element.remove()
  }
}

/**
 * Copies a selection that holds formulas with each as its LaTeX source, `$...$` in a line and
 * `$$...$$` on its own, in both the plain and the rich text. Any other selection is left to the
 * browser.
 */
export function copyFormulas(event: ClipboardEvent): void {
  if (event.defaultPrevented || !event.clipboardData) return
  const target = event.target
  if (target instanceof Element && target.closest('input,textarea,[contenteditable]')) return
  const selection = document.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return

  const range = wholeFormulas(selection.getRangeAt(0))
  const content = range.cloneContents()
  const formulas = content.querySelectorAll('[data-tex]')
  if (formulas.length === 0) return
  for (const formula of formulas) formula.replaceWith(sourceOf(formula))
  for (const element of content.querySelectorAll(LOADS)) element.remove()

  const common = elementOf(range.commonAncestorContainer)
  let copied: Node = content
  for (
    let around = common;
    around && !around.matches('td,th,li,.markdown');
    around = around.parentElement
  ) {
    if (!around.matches(CONTEXT)) continue
    const wrapper = around.cloneNode(false)
    wrapper.appendChild(copied)
    copied = wrapper
  }

  // Laid out off screen for a moment, since only rendered text has its line breaks and cell tabs.
  const stage = document.createElement('div')
  stage.className = common?.closest('.markdown')?.className ?? ''
  stage.style.position = 'fixed'
  stage.style.left = '-99999px'
  const selectable = common ? getComputedStyle(common) : null
  stage.style.userSelect = selectable?.userSelect || selectable?.webkitUserSelect || 'text'
  stage.append(copied)
  document.body.append(stage)
  try {
    dropUncopied(stage)
    event.clipboardData.setData('text/plain', stage.innerText.replaceAll('\u00a0', ' '))
    event.clipboardData.setData('text/html', stage.innerHTML)
    event.preventDefault()
  } finally {
    stage.remove()
  }
}
