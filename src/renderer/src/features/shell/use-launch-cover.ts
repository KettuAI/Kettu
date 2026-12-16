import { useProjectsStore } from '@renderer/stores/projects'
import { useViewStore } from '@renderer/stores/view'

/** Whether LaunchCover is currently active over the shell. */
export function useLaunchCoverShown(): boolean {
  const launching = useViewStore((s) => s.main.kind === 'launch')
  const failed = useProjectsStore((s) => s.error !== null)
  return launching && !failed
}
