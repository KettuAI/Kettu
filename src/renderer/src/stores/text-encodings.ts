import { create } from 'zustand'
import type { TextEncoding } from '@shared/text-encoding'
import { invalidateFilePreviewCache } from '@renderer/features/files/file-hover-cache'
import { host } from '@renderer/lib/host'

/** Counts the encodings chosen here, so what was read before one is read again. */
export const useEncodingChoices = create<{ count: number }>(() => ({ count: 0 }))

export interface EncodingTarget {
  projectPath: string
  path: string
  /** `path` is relative to the repository's root, as a diff names it. */
  repository?: boolean
  sessionId?: string
}

/** Shows a file in `encoding` on every device, or in the one recognized with null. */
export async function chooseEncoding(
  target: EncodingTarget,
  encoding: TextEncoding | null,
): Promise<void> {
  await host('files.setEncoding', { ...target, encoding })
  invalidateFilePreviewCache({ projectPath: target.projectPath })
  useEncodingChoices.setState((s) => ({ count: s.count + 1 }))
}
