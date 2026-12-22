import type { GroupDef } from './model'

// The sections of the Settings page as data, so search and the match counts read the same rows
// the page draws.

export function group(id: string, label: string, extra?: Omit<GroupDef, 'id' | 'label'>): GroupDef {
  return { id, label, ...extra }
}
