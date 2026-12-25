// Whether another skill here has the same name.

import { useHostScope } from '@renderer/stores/host-scope'
import { catalogSkill } from './model'

/** The skill Kettu keeps under another id with this name, since agents keep only one of the two. */
export function useSameName(
  id: string,
  name: string | undefined,
): { name: string; from: string } | null {
  const scope = useHostScope()
  const other = scope.useSettingsStore((s) =>
    s.settings.marketplace.skills.find((skill) => skill.name === name && skill.id !== id),
  )
  if (!other) return null
  return { name: other.name, from: catalogSkill(scope, other.id)?.publisher ?? other.origin }
}
