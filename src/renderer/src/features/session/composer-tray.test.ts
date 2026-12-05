import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = path.resolve(import.meta.dirname, '../../..')
const read = (rel: string): string => readFileSync(path.join(ROOT, rel), 'utf8')

function ruleBodyOf(css: string, selector: string): string | null {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|[}\\s])${escaped}\\s*\\{([^}]*)\\}`).exec(withoutComments)
  return match ? match[1] : null
}

function zIndexOf(body: string | null): number | null {
  if (!body) return null
  const z = /\bz-index\s*:\s*(-?\d+)/.exec(body)
  return z ? Number(z[1]) : null
}

describe('composer tray stacking contracts', () => {
  it('contains .ks-tray in a stacking context below .ui-ccc__write so composer popovers stay above queued rows', () => {
    const trayCss = read('src/styles/composer-tray.css')
    const composerTsx = read('src/components/affect/chat-composer.tsx')

    const trayBody = ruleBodyOf(trayCss, '.ks-tray')
    const writeBody = ruleBodyOf(composerTsx, '.ui-ccc__write')

    expect(trayBody).toMatch(/\bposition\s*:\s*(?:relative|absolute|fixed|sticky)\b/)
    const trayZ = zIndexOf(trayBody)
    const writeZ = zIndexOf(writeBody)

    expect(trayZ).not.toBeNull()
    expect(writeZ).not.toBeNull()
    expect(trayZ!).toBeLessThan(writeZ!)
  })

  it('keeps SessionLiveDock background visibility independent of active turn running state (#3986)', () => {
    const sessionViewTsx = read('src/features/session/session-view.tsx')
    expect(sessionViewTsx).toContain('showBackground={!showFloatingBoard}')
    expect(sessionViewTsx).not.toContain('showBackground={!running && !showFloatingBoard}')
  })

  it('keeps host and project visible in the composer foot tray even when the floating board is open', () => {
    const composerTsx = read('src/features/session/composer/composer.tsx')
    const sessionViewTsx = read('src/features/session/session-view.tsx')
    expect(composerTsx).toContain(
      '<SessionPlace sessionId={sessionId} projectPath={session.projectPath} />',
    )
    expect(composerTsx).not.toContain('hideTrayPlace')
    expect(composerTsx).not.toContain('floatingBoardVisible')
    expect(sessionViewTsx).not.toContain('floatingBoardVisible')
  })
})
