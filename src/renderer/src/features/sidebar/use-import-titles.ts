import { useCallback, useEffect, useRef, useState } from 'react'
import {
  MAX_IMPORT_TITLES,
  type DiscoveredImportSession,
  type ImportableTitle,
} from '@shared/session-import'
import { hostAt } from '@renderer/lib/host'

interface TitleReads {
  stopped: boolean
  reading: boolean
  asked: Set<string>
  sessions: readonly DiscoveredImportSession[]
}

async function readTitles(
  reads: TitleReads,
  hostId: string | null,
  onTitles: (titles: readonly ImportableTitle[]) => void,
): Promise<void> {
  if (reads.reading) return
  reads.reading = true
  while (!reads.stopped) {
    const dedupeKeys = reads.sessions
      .filter((s) => s.titlePending && !reads.asked.has(s.dedupeKey))
      .slice(0, MAX_IMPORT_TITLES)
      .map((s) => s.dedupeKey)
    if (dedupeKeys.length === 0) break
    for (const key of dedupeKeys) reads.asked.add(key)
    try {
      const { titles } = await hostAt(hostId, 'sessions.importableTitles', { dedupeKeys })
      if (!reads.stopped && titles.length > 0) onTitles(titles)
    } catch {
      // The rows keep their date and project; the next listing asks again.
      for (const key of dedupeKeys) reads.asked.delete(key)
      break
    }
  }
  reads.reading = false
}

/**
 * Reads the titles `sessions` were listed without, a few at a time until the dialog closes, and
 * returns what puts one on its session. Nothing else of a session changes, nor does the order.
 */
export function useImportTitles({
  openToken,
  hostId,
  sessions,
}: {
  /** What tells one opening of the dialog from another; null while it is closed. */
  openToken: string | null
  hostId: string | null
  sessions: readonly DiscoveredImportSession[]
}): (session: DiscoveredImportSession) => DiscoveredImportSession {
  const [found, setFound] = useState<{
    openToken: string | null
    titles: ReadonlyMap<string, ImportableTitle>
  }>({ openToken: null, titles: new Map() })
  const readsRef = useRef<TitleReads | null>(null)

  useEffect(() => {
    if (openToken === null) return
    const reads: TitleReads = { stopped: false, reading: false, asked: new Set(), sessions: [] }
    readsRef.current = reads
    return () => {
      reads.stopped = true
      readsRef.current = null
    }
  }, [openToken])

  useEffect(() => {
    const reads = readsRef.current
    if (!reads) return
    reads.sessions = sessions
    void readTitles(reads, hostId, (titles) =>
      setFound((prev) => ({
        openToken,
        titles: new Map([
          ...(prev.openToken === openToken ? prev.titles : []),
          ...titles.map((item) => [item.dedupeKey, item] as const),
        ]),
      })),
    )
  }, [openToken, hostId, sessions])

  return useCallback(
    (session) => {
      const read =
        session.titlePending && found.openToken === openToken
          ? found.titles.get(session.dedupeKey)
          : undefined
      return read
        ? { ...session, title: read.title, firstPrompt: read.firstPrompt, titlePending: undefined }
        : session
    },
    [found, openToken],
  )
}
