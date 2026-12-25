// How a main window comes up, apart from Electron: it stays hidden until its page has drawn, then
// shows once, already as it was when it was closed.

import type { StartMode } from './login-item'

/** How long a page may take to draw before asking for its window again shows it anyway. */
export const STUCK_PAGE_MS = 10_000

export type OpeningStep = 'place' | 'show' | 'maximize' | 'fullScreen' | 'minimize' | 'focus'

export interface OpeningLook {
  maximized: boolean
  fullScreen?: boolean
  minimized: boolean
  /** Whether the user asked for the window, which then takes the focus. */
  focus: boolean
}

/** What to do to a hidden window, in order, for it to come up as it was. */
export function openingSteps(platform: NodeJS.Platform, look: OpeningLook): OpeningStep[] {
  const fullScreen = look.fullScreen === true && !look.minimized
  const maximize: OpeningStep[] = !fullScreen && look.maximized ? ['maximize'] : []
  const enterFullScreen: OpeningStep[] = fullScreen ? ['fullScreen'] : []
  return [
    'place',
    // macOS binds a window to its display only once it shows, so it is placed again and zoomed
    // or entered into full screen after. Elsewhere maximizing a hidden window shows it at its
    // full size, so that comes first: showing it before would flash the small window.
    ...(platform === 'darwin'
      ? (['show', 'place', ...maximize, ...enterFullScreen] as const)
      : ([...maximize, 'show', ...enterFullScreen] as const)),
    ...(look.minimized ? (['minimize'] as const) : look.focus ? (['focus'] as const) : []),
  ]
}

/** Decides when a new window shows for the first time, whoever asks for it and however often. */
export class WindowOpening {
  private over = false
  private drawn = false
  private asked = false
  private wantedAt: number | null

  constructor(
    private start: StartMode,
    private readonly open: (look: Omit<OpeningLook, 'maximized' | 'fullScreen'>) => void,
    private readonly now: () => number = Date.now,
  ) {
    this.wantedAt = start === 'hidden' ? null : now()
  }

  /** The page has drawn: a window someone waits for shows. */
  pageDrawn(): void {
    this.drawn = true
    if (this.start !== 'hidden') this.finish()
  }

  /**
   * The user asks for the window. True while this shows it, now or once its page has drawn; false
   * once it has been up, when it shows like any other window.
   */
  request(): boolean {
    if (this.over) return false
    this.start = 'window'
    this.asked = true
    this.wantedAt ??= this.now()
    if (this.drawn || this.now() - this.wantedAt >= STUCK_PAGE_MS) this.finish()
    return true
  }

  /** Shows the window now if it has not been up, as `request` does for one that drew. */
  showNow(): void {
    this.drawn = true
    this.request()
  }

  /** The window came up by itself. True when it still has to take its place. */
  shown(): boolean {
    if (this.over) return false
    this.over = true
    return true
  }

  private finish(): void {
    if (this.over) return
    this.over = true
    this.open({ minimized: this.start === 'minimized', focus: this.asked })
  }
}
