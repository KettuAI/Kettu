// What a document's or a sheet's frame typed and has not saved, as its viewer keeps it.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FrameKept, type KeptPlace } from '@shared/artifact-kept'
import type { BookKept } from '@shared/artifact-runtime/workbook-sheet'
import type { DocKept } from '@shared/artifact-runtime/document-sheet'
import { randomId } from '@shared/random-id'
import {
  dropPendingDocument,
  dropPendingSheet,
  dropUnsaved,
  keepPendingDocument,
  keepPendingSheet,
  keepUnsaved,
  unsavedAt,
} from '@renderer/stores/artifact-unsaved'

interface KeptOf {
  document: DocKept
  sheet: BookKept
}

export interface FrameKeeping<K extends { version?: number; autoSave?: boolean }> {
  place: KeptPlace<K>
  frameKept: FrameKept<K>
  /** Names the page the frame has loaded: a change it told of itself is not handed back to it. */
  frame: string
  /** The frame loads its page again, which knows of nothing the one before it held. */
  renewFrame: () => void
}

export function useFrameKept<S extends keyof KeptOf>(id: string, slot: S): FrameKeeping<KeptOf[S]> {
  const [frame, setFrame] = useState(randomId)
  const from = useRef(frame)
  const renewFrame = useCallback(() => {
    from.current = randomId()
    setFrame(from.current)
  }, [])
  const place = useMemo(
    (): KeptPlace<KeptOf[S]> => ({
      holds: () => unsavedAt(id, slot) !== null,
      keep: (kept) =>
        slot === 'sheet'
          ? keepUnsaved(id, { kind: 'sheet', kept: kept as BookKept, from: from.current })
          : keepUnsaved(id, { kind: 'document', kept, from: from.current }),
      keepLeft: (kept) =>
        slot === 'sheet' ? keepPendingSheet(id, kept as BookKept) : keepPendingDocument(id, kept),
      dropLeft: () => (slot === 'sheet' ? dropPendingSheet(id) : dropPendingDocument(id)),
      drop: () => dropUnsaved(id, slot),
    }),
    [id, slot],
  )
  // A new one with each artifact, so that what one held never goes to another.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const frameKept = useMemo(() => new FrameKept<KeptOf[S]>(), [id])

  // The window itself goes, which runs no cleanup.
  useEffect(() => {
    const leave = (): void => frameKept.leave(place)
    window.addEventListener('pagehide', leave)
    return () => window.removeEventListener('pagehide', leave)
  }, [frameKept, place])

  return { place, frameKept, frame, renewFrame }
}
