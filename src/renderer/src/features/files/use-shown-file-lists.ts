import { useEffect } from 'react'
import { showFileList } from '@renderer/stores/files'

/** Keeps the lists of these folders current, as the caller shows them. */
export function useShownFileLists(folders: readonly string[]): void {
  const key = folders.join('\0')
  useEffect(() => {
    if (!key) return
    const stops = key.split('\0').map((folder) => showFileList(folder))
    return () => {
      for (const stop of stops) stop()
    }
  }, [key])
}
