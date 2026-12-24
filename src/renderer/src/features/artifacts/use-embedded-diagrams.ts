// Live resolution and watching of diagram artifacts embedded inside a document or slide deck.
// Keeps every open document and slide up to date when a referenced diagram is edited, renamed,
// deleted or restored, while enforcing same-project and active-account isolation.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  MAX_EMBEDDED_DIAGRAMS,
  diagramRefKey,
  type DiagramRef,
  type EmbeddedDiagramSnapshots,
} from '@shared/diagram-embed'
import { DIAGRAM_FILE, parseDiagram, type Diagram } from '@shared/diagram/format'
import { artifactHost, hostAt, learnArtifactHost } from '@renderer/lib/host'
import { artifactListShown, onArtifactEvent, useArtifactsStore } from '@renderer/stores/artifacts'

interface LoadedDiagram {
  version: number
  diagram: Diagram
}

const CACHE_LIMIT = 80
const diagramCache = new Map<string, Promise<LoadedDiagram | null>>()

function cacheKey(hostId: string | null, id: string, version: number): string {
  return `${hostId ?? ''}\0${id}\0${version}`
}

function fetchDiagram(
  hostId: string | null,
  id: string,
  version: number,
): Promise<LoadedDiagram | null> {
  const key = cacheKey(hostId, id, version)
  let pending = diagramCache.get(key)
  if (!pending) {
    pending = hostAt(hostId, 'artifacts.file', { id, version, path: DIAGRAM_FILE }).then(
      ({ bytes }) => {
        const parsed = parseDiagram(new TextDecoder().decode(bytes))
        return 'diagram' in parsed ? { version, diagram: parsed.diagram } : null
      },
      () => {
        diagramCache.delete(key)
        return null
      },
    )
    diagramCache.set(key, pending)
    if (diagramCache.size > CACHE_LIMIT) {
      diagramCache.delete(diagramCache.keys().next().value!)
    }
  }
  return pending
}

export interface EmbeddedDiagramsState {
  snapshots: EmbeddedDiagramSnapshots
  /** Stable fingerprint changing whenever any referenced diagram's version, title or status changes. */
  versionKey: string
  restore: (id: string) => Promise<void>
  retry: (id: string) => void
}

/**
 * Watches and resolves all diagram references embedded in `hostArtifactId` (which lives in
 * `hostProject`). Automatically refreshes whenever a referenced diagram changes version, is
 * renamed, deleted, restored, or its host reconnects.
 */
export function useEmbeddedDiagrams(
  hostArtifactId: string,
  hostProject: string | null,
  refs: readonly DiagramRef[],
): EmbeddedDiagramsState {
  const hostId = artifactHost(hostArtifactId)
  const list = useArtifactsStore((s) => s.list)
  const deleted = useArtifactsStore((s) => s.deleted)
  const hidden = useArtifactsStore((s) => s.hidden)
  const hostsRead = useArtifactsStore((s) => s.hostsRead)
  const hostsFailed = useArtifactsStore((s) => s.hostsFailed)

  const cappedRefs = useMemo(() => refs.slice(0, MAX_EMBEDDED_DIAGRAMS), [refs])
  const overflowRefs = useMemo(() => refs.slice(MAX_EMBEDDED_DIAGRAMS), [refs])
  const uniqueIds = useMemo(() => {
    const ids = new Set<string>()
    for (const ref of cappedRefs) ids.add(ref.id)
    return [...ids]
  }, [cappedRefs])
  const idsKey = uniqueIds.join('\0')

  // Keep artifact lists fresh while a document or slide holds embedded diagrams.
  useEffect(() => {
    if (uniqueIds.length === 0) return
    artifactListShown(true)
    return () => artifactListShown(false)
  }, [uniqueIds.length])

  // Record the host of referenced diagrams so opening one routes to the document/slide's own host.
  useEffect(() => {
    if (hostId === null) return
    for (const id of uniqueIds) learnArtifactHost(id, hostId)
  }, [hostId, idsKey, uniqueIds])

  // Live version overrides reported directly by `artifacts.version` before list refresh lands.
  const [liveVersions, setLiveVersions] = useState<Record<string, number>>({})
  const [loaded, setLoaded] = useState<
    Record<string, { version: number; diagram: Diagram | null; failed: boolean }>
  >({})
  const [retryTick, setRetryTick] = useState<Record<string, number>>({})
  const watchedRef = useRef<string[]>([])

  // Watch referenced diagrams on the host so live edits trigger `artifacts.version` immediately.
  useEffect(() => {
    if (uniqueIds.length === 0) return
    const ids = [...uniqueIds]
    watchedRef.current = ids
    for (const id of ids) {
      void hostAt(hostId, 'artifacts.watch', { id }).catch(() => {})
    }
    const stop = onArtifactEvent((event, fromHost) => {
      if (fromHost !== hostId) return
      if (event.type === 'artifacts.version' && ids.includes(event.id)) {
        setLiveVersions((prev) =>
          (prev[event.id] ?? 0) >= event.version ? prev : { ...prev, [event.id]: event.version },
        )
      }
    })
    return () => {
      stop()
      for (const id of ids) {
        void hostAt(hostId, 'artifacts.unwatch', { id }).catch(() => {})
      }
    }
  }, [hostId, idsKey, uniqueIds])

  // Index summaries on the same host as the document/slide.
  const summaryById = useMemo(() => {
    const map = new Map<string, NonNullable<typeof list>[number]>()
    for (const item of list ?? []) {
      if (artifactHost(item.id) === hostId) map.set(item.id, item)
    }
    return map
  }, [list, hostId])

  const deletedById = useMemo(() => {
    const map = new Map<string, NonNullable<typeof deleted>[number]>()
    for (const item of deleted ?? []) {
      if (artifactHost(item.id) === hostId) map.set(item.id, item)
    }
    return map
  }, [deleted, hostId])

  const listsLoaded =
    list !== null && deleted !== null && (hostId === null || hostsRead.includes(hostId))
  const hostOffline = hostId !== null && hostsFailed.includes(hostId)

  // Determine which (id, version) pairs need to be fetched right now.
  const needed = useMemo(() => {
    const out: { id: string; version: number; attempt: number }[] = []
    if (hostProject === null) return out
    for (const id of uniqueIds) {
      if (hidden.has(id)) continue
      const summary = summaryById.get(id)
      if (!summary) continue
      if (summary.project !== hostProject || summary.type !== 'diagram') continue
      const version = Math.max(summary.version, liveVersions[id] ?? 0)
      out.push({ id, version, attempt: retryTick[id] ?? 0 })
    }
    return out
  }, [uniqueIds, hidden, summaryById, hostProject, liveVersions, retryTick])

  const neededKey = needed.map((n) => `${n.id}:${n.version}:${n.attempt}`).join('\0')

  useEffect(() => {
    if (needed.length === 0) return
    let active = true
    for (const { id, version } of needed) {
      void fetchDiagram(hostId, id, version).then((res) => {
        if (!active) return
        setLoaded((prev) => {
          const cur = prev[id]
          if (cur && cur.version > version) return prev
          if (
            cur &&
            cur.version === version &&
            cur.diagram === (res?.diagram ?? null) &&
            cur.failed === (res === null)
          ) {
            return prev
          }
          return {
            ...prev,
            [id]: { version, diagram: res?.diagram ?? null, failed: res === null },
          }
        })
      })
    }
    return () => {
      active = false
    }
  }, [hostId, neededKey, needed])

  const snapshots = useMemo<EmbeddedDiagramSnapshots>(() => {
    const out: EmbeddedDiagramSnapshots = {}
    for (const ref of cappedRefs) {
      const key = diagramRefKey(ref)
      const base = { key, id: ref.id, ...(ref.page ? { pageId: ref.page } : {}) }

      if (hidden.has(ref.id)) {
        out[key] = { ...base, status: 'forbidden' }
        continue
      }

      const active = summaryById.get(ref.id)
      if (active) {
        if (hostProject !== null && active.project !== hostProject) {
          out[key] = { ...base, status: 'other_project' }
          continue
        }
        if (active.type !== 'diagram') {
          out[key] = { ...base, status: 'not_diagram', title: active.title }
          continue
        }
        const expectedVersion = Math.max(active.version, liveVersions[ref.id] ?? 0)
        const entry = loaded[ref.id]
        if (!entry || (!entry.diagram && !entry.failed)) {
          out[key] = { ...base, status: 'loading', title: active.title, version: expectedVersion }
          continue
        }
        if (entry.failed || !entry.diagram) {
          out[key] = {
            ...base,
            status: 'unavailable',
            title: active.title,
            version: expectedVersion,
          }
          continue
        }
        const pages = entry.diagram.pages.map((p) => ({ id: p.id, name: p.name }))
        const page = ref.page
          ? entry.diagram.pages.find((p) => p.id === ref.page)
          : entry.diagram.pages[0]
        if (!page) {
          out[key] = {
            ...base,
            status: 'missing_page',
            title: active.title,
            version: entry.version,
            pages,
          }
          continue
        }
        out[key] = {
          ...base,
          status: 'ready',
          title: active.title,
          version: entry.version,
          page,
          pages,
        }
        continue
      }

      const trashed = deletedById.get(ref.id)
      if (trashed) {
        if (hostProject !== null && trashed.project !== hostProject) {
          out[key] = { ...base, status: 'other_project' }
        } else {
          out[key] = { ...base, status: 'deleted', title: trashed.title }
        }
        continue
      }

      if (hostOffline) {
        out[key] = { ...base, status: 'unavailable' }
      } else if (!listsLoaded) {
        out[key] = { ...base, status: 'loading' }
      } else {
        out[key] = { ...base, status: 'not_found' }
      }
    }
    for (const ref of overflowRefs) {
      const key = diagramRefKey(ref)
      if (out[key]) continue
      out[key] = {
        key,
        id: ref.id,
        ...(ref.page ? { pageId: ref.page } : {}),
        status: 'too_many',
      }
    }
    return out
  }, [
    cappedRefs,
    overflowRefs,
    hidden,
    summaryById,
    deletedById,
    hostProject,
    liveVersions,
    loaded,
    hostOffline,
    listsLoaded,
  ])

  const versionKey = useMemo(() => {
    const entries = Object.values(snapshots)
    if (entries.length === 0) return ''
    return entries
      .map((s) => `${s.key}:${s.status}:${s.version ?? 0}:${s.title ?? ''}:${s.page?.id ?? ''}`)
      .join('|')
  }, [snapshots])

  const restore = useCallback(
    async (diagramId: string) => {
      await hostAt(hostId, 'artifacts.undelete', { id: diagramId })
    },
    [hostId],
  )

  const retry = useCallback(
    (diagramId: string) => {
      const summary = summaryById.get(diagramId)
      if (summary) {
        const v = Math.max(summary.version, liveVersions[diagramId] ?? 0)
        diagramCache.delete(cacheKey(hostId, diagramId, v))
      }
      setLoaded((prev) => {
        if (!prev[diagramId]) return prev
        const next = { ...prev }
        delete next[diagramId]
        return next
      })
      setRetryTick((prev) => ({ ...prev, [diagramId]: (prev[diagramId] ?? 0) + 1 }))
    },
    [hostId, summaryById, liveVersions],
  )

  return { snapshots, versionKey, restore, retry }
}
