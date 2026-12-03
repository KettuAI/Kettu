// How a canvas names its pages where two numbers would otherwise meet: a page whose name starts
// with its own number ("2 Session") is not numbered again.

/** Whether a page's name starts with a number of its own, such as "2 Session" or "10. Menus". */
export function isNumberedName(name: string): boolean {
  return /^\d+(?:[.):-]?\s|[.)]?$)/.test(name.trim())
}

/** What the page chip says after the name: the page count, or this page's place among them. */
export type PageChipCount =
  { kind: 'total'; count: number } | { kind: 'place'; at: number; count: number }

export function pageChipCount(name: string, index: number, count: number): PageChipCount {
  return isNumberedName(name) ? { kind: 'total', count } : { kind: 'place', at: index + 1, count }
}

/** A page's row in the Pages card: its name, after its number unless the name holds one. */
export function pageRowLabel(name: string, index: number): { number: number | null; name: string } {
  return { number: isNumberedName(name) ? null : index + 1, name }
}
