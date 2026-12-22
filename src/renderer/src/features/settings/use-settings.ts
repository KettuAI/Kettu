import { useHostScope } from '@renderer/stores/host-scope'

/** The settings of the host the section shows, this computer's own keys among them. */
export const useSettings = () => useHostScope().useSettingsStore((s) => s.settings)
