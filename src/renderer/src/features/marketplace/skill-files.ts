// The files of a skill, and what they say of it.

import { useEffect, useState } from 'react'
import { isProgramFile } from '@shared/market-inspect'
import type { SkillFilesResult } from '@shared/marketplace'
import { useHostScope } from '@renderer/stores/host-scope'

/** Whether a skill brings something an agent can run, next to its words. */
export function bringsScripts(files: SkillFilesResult | null): boolean {
  return files?.files.some((file) => isProgramFile(file.path)) ?? false
}

/**
 * The files of a skill: of one that is here, of one of Kettu's own, or of one of the catalog, which
 * the host reads now, so installing it has no more to wait for. Null until they came.
 */
export function useSkillFiles(
  id: string,
  kind: 'installed' | 'builtin' | 'catalog' | null,
  /** Read again when it changes, such as the version that is here. */
  version: string | null = null,
): SkillFilesResult | null {
  const { request, hostId } = useHostScope()
  const key = `${hostId ?? ''}|${kind}|${id}|${version ?? ''}`
  const [state, setState] = useState<{ key: string; files: SkillFilesResult } | null>(null)
  useEffect(() => {
    if (!kind) return
    let live = true
    request('market.skillFiles', { id, ...(kind === 'catalog' ? {} : { kind }) })
      .then((files) => {
        if (live && typeof files?.skillMd === 'string') setState({ key, files })
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [request, id, kind, key])
  return state?.key === key ? state.files : null
}
