// The windows that each show one computer's screen, as the parts that only read them see them.

import { create } from 'zustand'
import type { ScreenWindowState } from '@shared/screen-window'
import type { RemoteDesktopAttachOptions } from './remote-desktop-sessions'

interface ScreenWindowsStore {
  windows: readonly ScreenWindowState[]
  /** The screens coming back to the main window, by computer, and how it connects to them. */
  returning: Readonly<Record<string, RemoteDesktopAttachOptions>>
}

export const useScreenWindowsStore = create<ScreenWindowsStore>()(() => ({
  windows: [],
  returning: {},
}))

/** The window that shows the computer's screen, or null. */
export function useScreenWindow(hostId: string | null): ScreenWindowState | null {
  return useScreenWindowsStore((s) => s.windows.find((w) => w.hostId === hostId) ?? null)
}

/** How many windows of their own are connected to a computer. */
export function useScreenWindowCount(): number {
  return useScreenWindowsStore((s) => s.windows.filter((w) => w.taken).length)
}

/** How the main window connects to a screen that comes back to it, or null. */
export function useScreenReturn(hostId: string | null): RemoteDesktopAttachOptions | null {
  return useScreenWindowsStore((s) => (hostId === null ? null : (s.returning[hostId] ?? null)))
}
