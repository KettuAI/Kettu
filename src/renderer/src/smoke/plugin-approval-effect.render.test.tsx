import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  NewSessionModeEffect,
  SessionModeEffect,
} from '@renderer/features/permissions/mode-effects'
import { applyLanguage } from '@renderer/lib/i18n'
import { usePluginSurfacesStore } from '@renderer/stores/plugin-surfaces'
import { useSessionsStore } from '@renderer/stores/sessions'
import { seedStores } from './fixtures'

const turn = (approve: boolean) =>
  act(() =>
    usePluginSurfacesStore.setState({
      byHost: {
        '': {
          plugins: [],
          settings: [],
          installed: ['rules'],
          names: {},
          slots: {},
          approve,
          loaded: true,
        },
      },
    }),
  )

const newSession = () =>
  render(
    <NewSessionModeEffect hostId={null} agentId="pi" mode="default" config={[]} workflow={false} />,
  )

function session(origin: 'user' | 'bot_main') {
  useSessionsStore.setState((s) => ({
    byId: { ...s.byId, one: { id: 'one', origin, permission: {} } as never },
  }))
  return render(
    <SessionModeEffect
      hostId={null}
      sessionId="one"
      agentId="pi"
      mode="default"
      current="default"
      config={[]}
      bot={origin === 'bot_main'}
      ceiling="full"
    />,
  )
}

describe("The permission explanation beside a plugin's rules", () => {
  beforeEach(async () => {
    await applyLanguage('en')
    seedStores()
  })
  afterEach(cleanup)

  it('names them only while the user lets them approve', async () => {
    turn(false)
    const { container } = newSession()
    expect(container.textContent).toContain('Runs commands after you approve.')
    turn(true)
    for (const does of ['Changes files', 'Runs commands', 'Uses the network']) {
      expect(container.textContent).toContain(`${does} after you or a plugin’s rules approve.`)
    }
    expect(container.textContent).not.toContain('after you approve')
    await act(() => applyLanguage('zh-CN'))
    expect(container.textContent).toContain('你或插件的规则批准后才运行命令。')
    turn(false)
    expect(container.textContent).toContain('你同意后才运行命令。')
  })

  it("names them in the user's own sessions, not in a Bot's", () => {
    turn(true)
    expect(session('user').container.textContent).toContain('after you or a plugin’s rules approve')
    cleanup()
    expect(session('bot_main').container.textContent).toContain('Runs commands after you approve.')
  })
})
