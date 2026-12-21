import { useEffect, useState } from 'react'
import { createSettingsApplyController } from '@shared/remote-settings-inputs'
import type { SettingsPatch } from '@shared/settings'
import { errorMessage } from '@renderer/lib/host'
import { useHostScope } from '@renderer/stores/host-scope'

/**
 * Applies a change at once, on the host the section shows; a failure shows next to the control
 * that caused it. Resolves `true` when the update succeeded and `false` when it failed.
 */
export function useApply(): [
  (patch: SettingsPatch) => Promise<boolean>,
  string | null,
  () => void,
] {
  const { useSettingsStore } = useHostScope()
  const [error, setError] = useState<string | null>(null)
  // Wrap the Zustand hook in an object so React never invokes it as a lazy initializer or updater.
  const [prevStore, setPrevStore] = useState(() => ({ store: useSettingsStore }))
  const [controller] = useState(() =>
    createSettingsApplyController({
      formatError: errorMessage,
      onErrorChange: setError,
    }),
  )

  if (prevStore.store !== useSettingsStore) {
    setPrevStore({ store: useSettingsStore })
    setError(null)
  }

  useEffect(() => {
    return () => {
      controller.invalidate()
    }
  }, [controller, useSettingsStore])

  const apply = (patch: SettingsPatch): Promise<boolean> =>
    controller.apply(() => useSettingsStore.getState().update(patch))

  return [apply, error, controller.clearError]
}
