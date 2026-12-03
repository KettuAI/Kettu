// OSC 133 Shell Integration tracker: marks command prompts with subtle margin dots
// (highlighting failed exit codes) and supports jumping between commands.

import type { IDecoration, IDisposable, IMarker, Terminal } from '@xterm/xterm'

interface CommandEntry {
  marker: IMarker
  decoration: IDecoration | null
  element: HTMLElement | null
  exitCode: number | null
}

const MAX_COMMANDS = 200

export interface ShellIntegration {
  /** Jumps the viewport to the previous or next recorded command prompt. */
  jump(direction: 'prev' | 'next'): boolean
  dispose(): void
}

function applyMarkState(el: HTMLElement, exitCode: number | null): void {
  el.classList.add('kp-term-mark')
  if (exitCode === null) {
    el.dataset.state = 'neutral'
  } else if (exitCode === 0) {
    el.dataset.state = 'ok'
  } else {
    el.dataset.state = 'error'
  }
}

/**
 * Attaches an OSC 133 handler to an xterm.js instance.
 * Completely passive when the shell does not emit OSC 133 markers.
 */
export function attachShellIntegration(term: Terminal): ShellIntegration {
  const entries: CommandEntry[] = []
  let active: CommandEntry | null = null
  const disposables: IDisposable[] = []

  const removeEntry = (entry: CommandEntry): void => {
    const idx = entries.indexOf(entry)
    if (idx !== -1) entries.splice(idx, 1)
    if (active === entry) active = null
    entry.decoration?.dispose()
    entry.decoration = null
    entry.element = null
  }

  const recordPrompt = (): void => {
    const marker = term.registerMarker(0)
    if (!marker) return
    const entry: CommandEntry = { marker, decoration: null, element: null, exitCode: null }
    const decoration = term.registerDecoration({
      marker,
      anchor: 'left',
      x: 0,
      width: 1,
      height: 1,
      layer: 'top',
    })
    if (decoration) {
      entry.decoration = decoration
      decoration.onRender((el) => {
        entry.element = el
        applyMarkState(el, entry.exitCode)
      })
    }
    marker.onDispose(() => removeEntry(entry))
    entries.push(entry)
    active = entry

    while (entries.length > MAX_COMMANDS) {
      const oldest = entries.shift()
      if (!oldest) break
      oldest.decoration?.dispose()
      oldest.marker.dispose()
    }
  }

  const recordFinish = (rawCode: string | undefined): void => {
    if (!active) return
    const parsed = rawCode !== undefined && rawCode !== '' ? Number.parseInt(rawCode, 10) : 0
    active.exitCode = Number.isFinite(parsed) ? parsed : 0
    if (active.element) applyMarkState(active.element, active.exitCode)
    active = null
  }

  // OSC 133: A = prompt start, B = command start, C = output start, D[;exitCode] = command done.
  disposables.push(
    term.parser.registerOscHandler(133, (data) => {
      const [kind, arg] = data.split(';')
      if (kind === 'A') {
        recordPrompt()
      } else if (kind === 'D') {
        recordFinish(arg)
      }
      return false
    }),
  )

  return {
    jump(direction) {
      const lines = entries
        .map((e) => e.marker.line)
        .filter((line) => line >= 0)
        .sort((a, b) => a - b)
      if (lines.length === 0) return false
      const current = term.buffer.active.viewportY
      let target: number | undefined
      if (direction === 'prev') {
        for (let i = lines.length - 1; i >= 0; i--) {
          if (lines[i]! < current) {
            target = lines[i]
            break
          }
        }
      } else {
        for (let i = 0; i < lines.length; i++) {
          if (lines[i]! > current) {
            target = lines[i]
            break
          }
        }
      }
      if (target === undefined) return false
      term.scrollToLine(Math.max(0, target))
      return true
    },

    dispose() {
      for (const d of disposables) d.dispose()
      for (const entry of entries.splice(0)) {
        entry.decoration?.dispose()
        entry.marker.dispose()
      }
      active = null
    },
  }
}
