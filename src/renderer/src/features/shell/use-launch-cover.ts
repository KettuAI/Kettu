import { useLaunchLists } from '@renderer/stores/launch-lists'
import { useProjectsStore } from '@renderer/stores/projects'
import { useViewStore } from '@renderer/stores/view'

/** Whether launch has yet to choose what the window shows. */
export function useLaunching(): boolean {
  const launching = useViewStore((s) => s.main.kind === 'launch')
  const failed = useProjectsStore((s) => s.error !== null)
  return launching && !failed
}

/** Whether LaunchCover is currently active over the shell. */
export function useLaunchCoverShown(): boolean {
  const launching = useLaunching()
  const kept = useLaunchLists((s) => s.covered)
  const failed = useProjectsStore((s) => s.error !== null)
  return launching || (kept && !failed)
}
