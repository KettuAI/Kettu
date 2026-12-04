// Verifies PermissionField rendering across default scope, Full access warning,
// Bot-bound lock state, and allowSubsessions toggle.

import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import i18next from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import enRoutines from '@shared/locales/en/routines.json'

vi.mock(
  '@hugeicons/core-free-icons',
  () =>
    new Proxy(
      {},
      {
        get: (_target, prop) => (prop === '__esModule' ? true : prop === 'then' ? undefined : prop),
        has: (_target, prop) => prop !== 'then',
      },
    ),
)

vi.mock('@renderer/components/affect/app-shell', () => ({
  Icon: () => createElement('span', { 'data-testid': 'icon' }),
  Dropdown: ({
    trigger,
  }: {
    trigger: (args: { open: boolean; toggle: () => void }) => ReactNode
  }) => trigger({ open: false, toggle: () => {} }),
}))

vi.mock('@renderer/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DropdownMenuTrigger: ({
    render,
    children,
  }: {
    render?: React.ReactElement<{ children?: ReactNode }>
    children?: ReactNode
  }) =>
    render
      ? createElement(render.type, render.props, children)
      : createElement('div', null, children),
  DropdownMenuContent: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  DropdownMenuItem: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  DropdownMenuSeparator: () => createElement('hr'),
}))

vi.mock('@renderer/components/affect/settings-general', () => ({ css: '' }))
vi.mock('@renderer/components/affect/settings-preferences', () => ({ css: '' }))
vi.mock('@renderer/components/affect/settings-security', () => ({ css: '' }))
vi.mock('./routines.css', () => ({}))

import { PermissionField } from './permission-field'

const i18n = i18next.createInstance()

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    ns: ['routines'],
    defaultNS: 'routines',
    resources: { en: { routines: enRoutines } },
    interpolation: { escapeValue: false },
  })
})

function renderField(props: Parameters<typeof PermissionField>[0]): string {
  return renderToStaticMarkup(
    createElement(I18nextProvider, { i18n }, createElement(PermissionField, props)),
  )
}

describe('PermissionField (#2885)', () => {
  it('renders session permission mode and allowSubsessions controls, showing the Full access warning only when active and unbound', () => {
    const htmlDefault = renderField({
      scope: { level: 'read', web: false },
      agentId: 'claude-code',
      onChange: () => {},
      permissionMode: null,
      onPermissionMode: () => {},
      allowSubsessions: false,
      onAllowSubsessions: () => {},
      botBound: false,
    })
    expect(htmlDefault).toContain(enRoutines.permission.mode.name)
    expect(htmlDefault).toContain(enRoutines.permission.mode.followScope)
    expect(htmlDefault).toContain(enRoutines.permission.allowSubsessions.name)
    expect(htmlDefault).not.toContain(enRoutines.permission.mode.fullAccessWarning)

    const htmlFull = renderField({
      scope: { level: 'commands', web: false },
      agentId: 'claude-code',
      onChange: () => {},
      permissionMode: 'full-access',
      onPermissionMode: () => {},
      allowSubsessions: true,
      onAllowSubsessions: () => {},
      botBound: false,
    })
    expect(htmlFull).toContain(enRoutines.permission.mode.fullAccessWarning)
    expect(htmlFull).toContain('data-tone="danger"')
    expect(htmlFull).toContain('aria-checked="true"')

    const htmlBotLocked = renderField({
      scope: { level: 'edit', web: false },
      agentId: 'claude-code',
      onChange: () => {},
      permissionMode: 'full-access',
      onPermissionMode: () => {},
      allowSubsessions: true,
      onAllowSubsessions: () => {},
      botBound: true,
    })
    expect(htmlBotLocked).toContain(enRoutines.permission.mode.botLockedLabel)
    expect(htmlBotLocked).toContain(enRoutines.permission.mode.botLockedDescription)
    expect(htmlBotLocked).toContain('disabled=""')
    expect(htmlBotLocked).not.toContain(enRoutines.permission.mode.fullAccessWarning)
  })

  it('renders harness-specific and fallback permission captions for Antigravity, DeepSeek, and other ACP harnesses', () => {
    const base = {
      scope: { level: 'read' as const, web: false },
      onChange: () => {},
      permissionMode: null,
      onPermissionMode: () => {},
      allowSubsessions: false,
      onAllowSubsessions: () => {},
      botBound: false,
    }
    expect(renderField({ ...base, agentId: 'antigravity' })).toContain(
      enRoutines.permission.caption.antigravity,
    )
    expect(renderField({ ...base, agentId: 'antigravity~work' })).toContain(
      enRoutines.permission.caption.antigravity,
    )
    expect(renderField({ ...base, agentId: 'deepseek' })).toContain(
      enRoutines.permission.caption.deepseek,
    )
    expect(renderField({ ...base, agentId: 'gemini' })).toContain(
      enRoutines.permission.caption.other,
    )
    expect(renderField({ ...base, agentId: 'cline' })).toContain(
      enRoutines.permission.caption.other,
    )
  })
})
