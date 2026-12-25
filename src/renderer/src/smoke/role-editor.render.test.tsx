import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { EditableKettuRole, SaveKettuRoleParams } from '@shared/agent-host'
import { useRolesSection } from '@renderer/features/settings/roles/roles-section'
import type { HostRequest } from '@renderer/lib/host'
import { applyLanguage } from '@renderer/lib/i18n'
import { HostScopeContext, useHostScope } from '@renderer/stores/host-scope'
import { hasDirtyUnsavedGuard } from '@renderer/stores/unsaved-guard'
import { openSettingsItem, useViewStore } from '@renderer/stores/view'
import { mountGuard, seedStores, settle } from './fixtures'

const role = (slug: string, title: string): EditableKettuRole => ({
  ref: `user:${slug}`,
  slug,
  title,
  description: '',
  body: 'Read the change.',
  suggests: {},
  needs: { skills: [], mcp: [] },
  origin: { kind: 'user' },
  file: `/roles/${slug}.md`,
})

let guard: ReturnType<typeof mountGuard>
let roles: EditableKettuRole[]
let finishSave: (() => void) | null

const request = (async (method: string, params: SaveKettuRoleParams) => {
  if (method === 'roles.listEditable') return { roles, rolesDir: null }
  if (method !== 'roles.save') return new Promise(() => {})
  await new Promise<void>((resolve) => (finishSave = resolve))
  roles = [role(params.slug, params.title)]
  return { role: roles[0] }
}) as unknown as HostRequest

function Host({ children }: PropsWithChildren) {
  return <HostScopeContext value={{ ...useHostScope(), request }}>{children}</HostScopeContext>
}

function Page() {
  const section = useRolesSection()
  const item = useViewStore((s) => s.settings.item)
  return item === null ? null : section.itemPage!(item.replace(/^roles:/, ''))
}

async function open(item: string) {
  act(() => openSettingsItem('roles', item))
  const view = render(
    <Host>
      <Page />
    </Host>,
    guard.rootOptions,
  )
  await settle()
  return view
}

const field = (name: RegExp) => screen.getByRole<HTMLInputElement>('textbox', { name })
const type = (name: RegExp, value: string) =>
  act(() => void fireEvent.change(field(name), { target: { value } }))

/** Renames the open role, types on while it saves, and lets the save end. */
async function rename() {
  type(/^Slug/, 'critic')
  act(() => void fireEvent.click(screen.getByRole('button', { name: 'Save role' })))
  type(/^Name/, 'Critic at work')
  await act(async () => finishSave!())
  await settle()
}

beforeEach(() => {
  applyLanguage('en')
  seedStores()
  roles = [role('reviewer', 'Reviewer')]
  finishSave = null
  guard = mountGuard()
})

afterEach(() => {
  cleanup()
  guard.restore()
})

describe('The role editor', () => {
  it('keeps the slug of a new role with its title, empty included (#9478)', async () => {
    await open('new')
    type(/^Name/, 'Code reviewer')
    expect(field(/^Slug/).value).toBe('code-reviewer')
    type(/^Name/, '')
    expect(field(/^Slug/).value).toBe('')
    expect(hasDirtyUnsavedGuard('settings')).toBe(false)

    type(/^Slug/, 'mine')
    type(/^Name/, 'Code reviewer')
    type(/^Name/, '')
    expect(field(/^Slug/).value).toBe('mine')
  })

  it('goes on editing a role renamed while more was typed (#9480)', async () => {
    await open('edit:reviewer')
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Edit role')
    await rename()
    expect(field(/^Name/).value).toBe('Critic at work')
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Edit role')
    expect(screen.queryByRole('button', { name: 'Delete role' })).not.toBeNull()
  })

  it('finds the renamed role when Settings opens again (#9480)', async () => {
    const view = await open('edit:reviewer')
    await rename()
    view.unmount()
    const { settings } = useViewStore.getState()
    expect(settings.item).toMatch(/edit:critic$/)
  })

  it('auto-generates valid slugs for dot-prefixed names, explains bad manual starts, and middle-truncates long paths', async () => {
    const view = await open('new')

    type(/^Name/, '.NET reviewer')
    expect(field(/^Slug/).value).toBe('net-reviewer')
    expect(field(/^Slug/).getAttribute('aria-invalid')).toBeNull()

    type(/^Name/, '../Evil Role!@#')
    expect(field(/^Slug/).value).toBe('evil-role')
    expect(field(/^Slug/).getAttribute('aria-invalid')).toBeNull()

    // Long name generates a 64-char slug and renders middle-truncated path previews with full hover title.
    type(/^Name/, 'a'.repeat(80))
    const longSlug = 'a'.repeat(64)
    expect(field(/^Slug/).value).toBe(longSlug)
    const hintPath = view.container.querySelector('.kro-field__hint .k-mid-path')
    expect(hintPath?.getAttribute('title')).toBe(`marketplace/roles/${longSlug}.md`)
    expect(hintPath?.querySelector('.k-mid-path__tail')?.textContent).toMatch(/\.md$/)
    const headerPath = view.container.querySelector('.k-head-actions .k-mid-path')
    expect(headerPath?.getAttribute('title')).toBe(`${longSlug}.md`)
    expect(headerPath?.querySelector('.k-mid-path__tail')?.textContent).toMatch(/\.md$/)

    // Manually typing an invalid starting character shows a start-specific error in English.
    type(/^Slug/, '.net-reviewer')
    expect(field(/^Slug/).getAttribute('aria-invalid')).toBe('true')
    expect(view.container.querySelector('.kro-field__error')?.textContent).toMatch(
      /start with a letter or digit/i,
    )

    // Same error in Simplified Chinese.
    act(() => applyLanguage('zh-CN'))
    await settle()
    expect(view.container.querySelector('.kro-field__error')?.textContent).toContain(
      '以字母或数字开头',
    )
  })
})
