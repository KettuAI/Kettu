import type { Template, TemplateNode } from '@shared/theme-components/template'

const ANY = '*'
const known = new WeakMap<Template, ReadonlySet<string>>()
const pressed = new WeakMap<Template, ReadonlySet<string>>()

function placedIn(template: Template): ReadonlySet<string> {
  const read = known.get(template)
  if (read) return read
  const names = new Set<string>()
  const visit = (nodes: readonly TemplateNode[]): void => {
    for (const node of nodes) {
      if (node.type === 'text') continue
      if (node.tag === 'k-part') {
        const name = node.attributes['name']
        // A name from the data may be any of them.
        names.add(typeof name === 'string' ? name : ANY)
      }
      visit(node.children)
    }
  }
  visit(template.children)
  known.set(template, names)
  return names
}

/** Whether a template has no place for a part, so Kettu adds what nobody can do without. */
export function leavesOut(template: Template, part: string): boolean {
  const names = placedIn(template)
  return !names.has(part) && !names.has(ANY)
}

/** Whether a template has an element for an action, or a place for Kettu's part of that name. */
export function offers(template: Template, action: string): boolean {
  let names = pressed.get(template)
  if (!names) {
    const found = new Set<string>()
    const visit = (nodes: readonly TemplateNode[]): void => {
      for (const node of nodes) {
        if (node.type === 'text') continue
        if (typeof node.action === 'string') found.add(node.action)
        visit(node.children)
      }
    }
    visit(template.children)
    names = found
    pressed.set(template, names)
  }
  return names.has(action) || !leavesOut(template, action)
}
