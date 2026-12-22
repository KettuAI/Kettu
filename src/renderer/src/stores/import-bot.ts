// Renderer Zustand store for the Unified Import Bot dialog (#6809).

import { create } from 'zustand'
import type { MigrationPlanPreview } from '@shared/migration-contract'

export interface InitialOfflineBotPackage {
  targetPath: string
  preview: MigrationPlanPreview
}

interface ImportBotStoreState {
  open: boolean
  hostId: string | null
  initialOffline: InitialOfflineBotPackage | null
}

export const useImportBotStore = create<ImportBotStoreState>(() => ({
  open: false,
  hostId: null,
  initialOffline: null,
}))

/** Opens the Unified Import Bot dialog for `hostId` (optionally pre-selecting an offline package). */
export function openImportBotDialog(
  hostId: string | null,
  initialOffline: InitialOfflineBotPackage | null = null,
): void {
  useImportBotStore.setState({
    open: true,
    hostId,
    initialOffline,
  })
}

export function closeImportBotDialog(): void {
  useImportBotStore.setState({
    open: false,
    initialOffline: null,
  })
}
