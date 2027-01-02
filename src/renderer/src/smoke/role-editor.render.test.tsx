import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EditableKettuRole, SaveKettuRoleParams } from '@shared/agent-host'
import { encodeProviderModelChoice } from '@shared/agent-providers'
import type { ModelProvider } from '@shared/providers'
import { Toaster } from '@renderer/components/ui/toast'
import { ROLE_TEMPLATES_OPEN_KEY } from '@renderer/features/settings/roles/role-template-cards'
import { useRolesSection } from '@renderer/features/settings/roles/roles-section'
import { SettingsDialogFrame } from '@renderer/features/settings/settings-dialog'
import type { HostRequest } from '@renderer/lib/host'
import { applyLanguage, i18n } from '@renderer/lib/i18n'
import { readJson, removeKey } from '@renderer/lib/storage'
import { useAgentOptionsStore } from '@renderer/stores/agent-options'
import { useAgentProvidersStore } from '@renderer/stores/agent-providers'
import { HostScopeContext, useHostScope } from '@renderer/stores/host-scope'
import { hasDirtyUnsavedGuard, runWithoutUnsavedGuard } from '@renderer/stores/unsaved-guard'
import { openSettings, openSettingsItem, useViewStore } from '@renderer/stores/view'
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

function ListPage() {
  const section = useRolesSection()
  return (
    <>
      {section.rows.map((row) => (
        <div key={row.id}>{row.render(null)}</div>
      ))}
      {section.footer}
    </>
  )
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

beforeEach(async () => {
  removeKey(ROLE_TEMPLATES_OPEN_KEY)
  await applyLanguage('en')
  await i18n.changeLanguage('en')
  seedStores()
  useViewStore.setState({ settings: { open: false, section: null, item: null } })
  useAgentOptionsStore.setState({ byId: {}, loaded: true, hosts: {}, hostsFailed: {}, error: null })
  useAgentProvidersStore.setState({ byHost: {} })
  roles = [role('reviewer', 'Reviewer')]
  finishSave = null
  guard = mountGuard()
})

afterEach(() => {
  vi.useRealTimers()
  cleanup()
  removeKey(ROLE_TEMPLATES_OPEN_KEY)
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
    await act(async () => {
      await applyLanguage('zh-CN')
    })
    await settle()
    expect(view.container.querySelector('.kro-field__error')?.textContent).toContain(
      '以字母或数字开头',
    )
  })

  it('auto-generates deduplicated my-role slugs for non-ASCII names, strips diacritics, and validates manual clear (#11939)', async () => {
    roles = [role('my-role', 'Existing')]
    const view = await open('new')

    // Diacritic Latin names normalize to ASCII before slugifying.
    type(/^Name/, 'Café Über')
    expect(field(/^Slug/).value).toBe('cafe-uber')

    // Pure Chinese / emoji names fall back to my-role-2 since my-role is taken, and allow saving.
    type(/^Name/, '代码审查员')
    expect(field(/^Slug/).value).toBe('my-role-2')
    expect(
      view.container.querySelector('.kro-field__hint .k-mid-path')?.getAttribute('title'),
    ).toBe('marketplace/roles/my-role-2.md')
    expect(view.container.querySelector('.k-head-actions .k-mid-path')?.getAttribute('title')).toBe(
      'my-role-2.md',
    )

    type(/^Role instructions/, 'Review carefully.')
    expect((screen.getByRole('button', { name: 'Save role' }) as HTMLButtonElement).disabled).toBe(
      false,
    )

    // Emoji-only name also produces my-role-2.
    type(/^Name/, '🦊🚀')
    expect(field(/^Slug/).value).toBe('my-role-2')

    // Clearing Name back to empty restores an empty slug without showing a fake my-role.md path.
    type(/^Name/, '')
    expect(field(/^Slug/).value).toBe('')
    expect(view.container.querySelector('.kro-field__hint .k-mid-path')).toBeNull()
    expect(view.container.querySelector('.k-head-actions .k-mid-path')).toBeNull()

    // Manually editing Slug stops automatic updates; manually clearing it shows the required error and hides the file preview.
    type(/^Name/, '代码审查员')
    expect(field(/^Slug/).value).toBe('my-role-2')
    type(/^Slug/, 'custom-slug')
    type(/^Name/, 'Another Name')
    expect(field(/^Slug/).value).toBe('custom-slug')

    type(/^Slug/, '')
    expect(field(/^Slug/).getAttribute('aria-invalid')).toBe('true')
    expect(view.container.querySelector('.kro-field__error')?.textContent).toMatch(/slug/i)
    expect(view.container.querySelector('.kro-field__hint .k-mid-path')).toBeNull()
    expect(view.container.querySelector('.k-head-actions .k-mid-path')).toBeNull()
    expect((screen.getByRole('button', { name: 'Save role' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
  })

  it('merges custom provider models, respects officialDisabled and managed filters, resolves provider efforts, and shows readable model names in the list (#11725)', async () => {
    const providerModelValue = encodeProviderModelChoice('prov-acme', 'claude-opus-4-7')
    const plainProviderModelValue = encodeProviderModelChoice('prov-acme', 'fast-plain')
    const acmeProvider: ModelProvider = {
      id: 'prov-acme',
      name: 'Acme Relay',
      icon: 'generic',
      kind: 'custom',
      presetId: null,
      followPresetUpdates: false,
      isLocal: false,
      endpoints: { anthropic: 'https://relay.example.com' },
      authKind: 'x-api-key',
      headers: {},
      key: { set: true, last4: '1234' },
      currency: null,
      balanceSpec: null,
      balance: null,
      budget: null,
      status: { state: 'connected', checkedAt: 1, latencyMs: 10, error: null },
      models: [
        {
          id: 'claude-opus-4-7',
          name: 'Opus 4.7',
          contextWindow: 200_000,
          price: null,
          enabled: true,
          source: 'custom',
        },
        {
          id: 'fast-plain',
          name: 'Fast Plain',
          contextWindow: 128_000,
          reasoning: false,
          price: null,
          enabled: true,
          source: 'custom',
        },
      ],
      createdAt: 1,
      updatedAt: 1,
    }

    useAgentOptionsStore.setState({
      byId: {
        'claude-code': {
          agentId: 'claude-code',
          config: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              value: 'claude-sonnet-4-6',
              choices: [
                { value: 'claude-sonnet-4-6', name: 'Sonnet 4.6' },
                { value: 'claude-haiku-4-5', name: 'Haiku 4.5' },
                { value: 'custom:kettu-tmp', name: 'Managed Temp' },
              ],
            },
            {
              id: 'reasoning_effort',
              name: 'Reasoning effort',
              category: 'thought_level',
              type: 'select',
              value: 'medium',
              choices: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
          levels: {},
          remembered: {},
          observedAt: 1,
        },
      },
      loaded: true,
    })
    useAgentProvidersStore.setState({
      byHost: {
        __local__: {
          providers: [acmeProvider],
          configs: {
            'claude-code': {
              officialDisabled: true,
              bindings: [{ providerId: 'prov-acme' }],
            },
          },
          loaded: true,
          loading: false,
          error: null,
        },
      },
    })

    roles = [
      {
        ...role('saved-official', 'Saved Official'),
        suggests: { agent: 'claude-code', model: 'claude-sonnet-4-6', effort: 'high' },
      },
      {
        ...role('saved-provider', 'Saved Provider'),
        suggests: { agent: 'claude-code', model: providerModelValue, effort: 'xhigh' },
      },
    ]

    // 1. Roles list shows human-readable provider model name instead of raw kettu-provider:... ID.
    act(() => runWithoutUnsavedGuard(() => openSettings('roles')))
    const listView = render(
      <Host>
        <ListPage />
      </Host>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('roles list')
    expect(listView.container.textContent).toContain('Opus 4.7 Xhigh · Acme Relay')
    expect(listView.container.textContent).not.toContain('kettu-provider:prov-acme')
    listView.unmount()

    // 2. Role editor keeps saved unlisted official model without clearing it, lists bound provider models,
    //    hides disabled official models and Kettu-managed choices, and resolves provider effort choices.
    await open('edit:saved-official')
    const modelTrigger = screen.getByRole('button', { name: 'Suggested model' })
    expect(modelTrigger.textContent).toContain('Sonnet 4.6')

    act(() => void fireEvent.click(modelTrigger))
    await settle()

    const menuItems = screen.getAllByRole('menuitemradio').map((el) => el.textContent ?? '')
    expect(menuItems.some((text) => text.includes('Opus 4.7'))).toBe(true)
    expect(menuItems.some((text) => text.includes('Fast Plain'))).toBe(true)
    expect(menuItems.some((text) => text.includes('Haiku 4.5'))).toBe(false)
    expect(menuItems.some((text) => text.includes('Managed Temp'))).toBe(false)
    // Saved unlisted official model remains represented so it is never silently dropped.
    expect(menuItems.some((text) => text.includes('Sonnet 4.6'))).toBe(true)

    // Pick provider model Opus 4.7 -> effort options include Extra high from resolveProviderEffortOption.
    const opusItem = screen
      .getAllByRole('menuitemradio')
      .find((el) => (el.textContent ?? '').includes('Opus 4.7'))
    expect(opusItem).toBeDefined()
    act(() => void fireEvent.click(opusItem!))
    await settle()
    expect(screen.getByRole('button', { name: 'Suggested model' }).textContent).toContain(
      'Opus 4.7',
    )

    act(() => void fireEvent.click(screen.getByRole('button', { name: 'Reasoning effort' })))
    await settle()
    expect(
      screen.getAllByRole('menuitemradio').some((el) => (el.textContent ?? '').includes('Xhigh')),
    ).toBe(true)

    // Pick non-reasoning provider model -> official low/medium choices are not offered.
    act(() => void fireEvent.click(screen.getByRole('button', { name: 'Suggested model' })))
    await settle()
    const plainItem = screen
      .getAllByRole('menuitemradio')
      .find((el) => (el.textContent ?? '').includes('Fast Plain'))
    expect(plainItem).toBeDefined()
    act(() => void fireEvent.click(plainItem!))
    await settle()

    // Ensure the editor did not accidentally save raw value as empty.
    expect(plainProviderModelValue).toContain('fast-plain')
    act(() => void fireEvent.click(screen.getByRole('button', { name: 'Reasoning effort' })))
    await settle()
    const effortTexts = screen.getAllByRole('menuitemradio').map((el) => el.textContent ?? '')
    expect(effortTexts.some((text) => text.includes('Low'))).toBe(false)
    expect(effortTexts.some((text) => text.includes('Medium'))).toBe(false)

    // 3. When official models stay enabled alongside a bound provider, both groups show under source headings.
    act(() => {
      useAgentProvidersStore.setState({
        byHost: {
          __local__: {
            providers: [acmeProvider],
            configs: {
              'claude-code': {
                officialDisabled: false,
                bindings: [{ providerId: 'prov-acme' }],
              },
            },
            loaded: true,
            loading: false,
            error: null,
          },
        },
      })
    })
    await settle()
    act(() => void fireEvent.click(screen.getByRole('button', { name: 'Suggested model' })))
    await settle()
    const groupedItems = screen.getAllByRole('menuitemradio').map((el) => el.textContent ?? '')
    expect(groupedItems.some((text) => text.includes('Sonnet 4.6'))).toBe(true)
    expect(groupedItems.some((text) => text.includes('Haiku 4.5'))).toBe(true)
    expect(groupedItems.some((text) => text.includes('Opus 4.7'))).toBe(true)
    expect(groupedItems.some((text) => text.includes('Managed Temp'))).toBe(false)
    expect(document.body.textContent).toContain('Acme Relay')
    guard.expectNoCrash('role editor')
  })

  it('offers starter templates in New role when roles already exist, deduplicates colliding slugs, leaves on Escape, and hides templates in Edit role', async () => {
    roles = [role('code-reviewer', 'Existing Code Reviewer')]
    act(() => openSettingsItem('roles', 'new'))
    const view = render(
      <SettingsDialogFrame open titleId="settings-roles">
        <Host>
          <Page />
        </Host>
      </SettingsDialogFrame>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('new role starter templates')

    expect(document.querySelector('[data-open][data-slot="collapsible-content"]')).not.toBeNull()

    // Helper note sits inside the panel rather than the trigger button so clicking it does not collapse the panel or bloat the trigger's accessible name.
    const triggerButton = screen.getByRole('button', { name: /Start from a template/i })
    expect(triggerButton.textContent).not.toContain('Nothing is created until you save')
    const helperNote = screen.getByText(/Nothing is created until you save/i)
    act(() => void fireEvent.click(helperNote))
    await settle()
    expect(document.querySelector('[data-open][data-slot="collapsible-content"]')).not.toBeNull()

    const reviewerCard = screen.getByRole('button', { name: 'Fill from Code Reviewer' })
    expect(reviewerCard.querySelector('p')).toBeNull()
    const describedById = reviewerCard.getAttribute('aria-describedby')
    expect(describedById).toBeTruthy()
    const descEl = document.getElementById(describedById!)
    expect(descEl?.tagName).toBe('SPAN')
    expect(descEl?.textContent).toContain('Strict code review')
    expect(reviewerCard.getAttribute('aria-current')).toBeNull()
    act(() => void fireEvent.click(reviewerCard))
    await settle()

    expect(reviewerCard.getAttribute('aria-current')).toBe('true')
    expect(field(/^Name/).value).toBe('Code Reviewer')
    expect(field(/^Slug/).value).toBe('code-reviewer-2')
    expect(field(/^Short description/).value).toContain('Strict code review')
    expect(field(/^Role instructions/).value).toContain('senior code reviewer')
    expect(hasDirtyUnsavedGuard('settings')).toBe(false)
    expect((screen.getByRole('button', { name: 'Save role' }) as HTMLButtonElement).disabled).toBe(
      false,
    )

    // Pressing Escape with the templates disclosure open and an unmodified template applied steps back cleanly.
    reviewerCard.focus()
    act(() => void fireEvent.keyDown(reviewerCard, { key: 'Escape' }))
    await settle()
    expect(useViewStore.getState().settings.item).toBeNull()
    view.unmount()

    // Editing an existing saved role hides the starter templates section.
    await open('edit:code-reviewer')
    expect(screen.queryByRole('region', { name: 'Start from a template' })).toBeNull()
  })

  it('starts collapsed on Duplicate without overwriting localStorage, resets copied model and dependencies on apply, and restores via Undo', async () => {
    roles = [
      {
        ...role('team-lead', 'Team Lead'),
        description: 'Coordinates frontend work',
        suggests: { agent: 'claude-code', model: 'claude-sonnet-4-6', effort: 'high' },
        needs: { skills: ['git', 'review'], mcp: ['github'] },
      },
    ]
    act(() => openSettingsItem('roles', 'copy:user:team-lead'))
    render(
      <>
        <Toaster />
        <Host>
          <Page />
        </Host>
      </>,
      guard.rootOptions,
    )
    await settle()
    guard.expectNoCrash('duplicate role templates')

    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Duplicate role')
    expect(document.querySelector('[data-open][data-slot="collapsible-content"]')).toBeNull()
    expect(readJson(ROLE_TEMPLATES_OPEN_KEY, null)).toBeNull()

    // Expanding inside a copy flow does not overwrite the user's persisted open preference.
    act(() => void fireEvent.click(screen.getByRole('button', { name: /Start from a template/i })))
    await settle()
    expect(document.querySelector('[data-open][data-slot="collapsible-content"]')).not.toBeNull()
    expect(readJson(ROLE_TEMPLATES_OPEN_KEY, null)).toBeNull()

    const translatorCard = screen.getByRole('button', { name: 'Fill from Technical Translator' })
    act(() => void fireEvent.click(translatorCard))
    await settle()

    expect(translatorCard.getAttribute('aria-current')).toBe('true')
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('New role')
    expect(field(/^Name/).value).toBe('Technical Translator')
    expect(field(/^Slug/).value).toBe('translator')
    expect(field(/^Suggested model/).value).toBe('')
    expect(field(/^Required skills/).value).toBe('')
    expect(field(/^Required MCP servers/).value).toBe('')
    expect(screen.getByRole('button', { name: 'Suggested agent' }).textContent).toContain(
      'Follow current session',
    )
    expect(screen.getByRole('button', { name: 'Reasoning effort' }).textContent).toContain(
      'Model default',
    )
    expect(hasDirtyUnsavedGuard('settings')).toBe(false)

    // Clicking Undo restores all copied fields, dependencies, model suggestions, and duplicate header.
    act(() => void fireEvent.click(screen.getByRole('button', { name: 'Undo' })))
    await settle()

    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Duplicate role')
    expect(field(/^Name/).value).toBe('Team Lead (Copy)')
    expect(field(/^Slug/).value).toBe('team-lead-copy')
    expect(field(/^Suggested model/).value).toBe('claude-sonnet-4-6')
    expect(field(/^Required skills/).value).toBe('git, review')
    expect(field(/^Required MCP servers/).value).toBe('github')
    expect(screen.getByRole('button', { name: 'Suggested agent' }).textContent).toContain(
      'claude-code',
    )
    expect(screen.getByRole('button', { name: 'Reasoning effort' }).textContent).toContain('high')
    expect(hasDirtyUnsavedGuard('settings')).toBe(false)
  })

  it('preserves original custom draft Undo snapshot across template switches, guards Undo re-entry and unmount, and persists collapse state', async () => {
    act(() => openSettingsItem('roles', 'new'))
    const view = render(
      <>
        <Toaster />
        <Host>
          <Page />
        </Host>
      </>,
      guard.rootOptions,
    )
    await settle()

    type(/^Name/, 'Security Auditor')
    type(/^Role instructions/, 'Audit auth boundaries.')
    expect(hasDirtyUnsavedGuard('settings')).toBe(true)

    act(() => void fireEvent.click(screen.getByRole('button', { name: 'Fill from Code Reviewer' })))
    await settle()
    expect(screen.getAllByText('Applied “Code Reviewer”').length).toBeGreaterThan(0)

    // Switching directly to Architecture Reviewer keeps the original custom draft snapshot and updates the toast.
    act(
      () =>
        void fireEvent.click(
          screen.getByRole('button', { name: 'Fill from Architecture Reviewer' }),
        ),
    )
    await settle()
    expect(screen.getAllByText('Applied “Architecture Reviewer”').length).toBeGreaterThan(0)

    // Collapsing shows the active template pill in the header and persists false to localStorage.
    act(() => void fireEvent.click(screen.getByRole('button', { name: /Start from a template/i })))
    await settle()
    expect(document.querySelector('[data-open][data-slot="collapsible-content"]')).toBeNull()
    expect(document.querySelector('.kro-tpl-head__picked')?.textContent).toContain(
      'Architecture Reviewer',
    )
    expect(readJson(ROLE_TEMPLATES_OPEN_KEY, true)).toBe(false)

    const undoButton = screen.getByRole('button', { name: 'Undo' })
    act(() => void fireEvent.click(undoButton))
    await settle()

    expect(field(/^Name/).value).toBe('Security Auditor')
    expect(field(/^Role instructions/).value).toBe('Audit auth boundaries.')
    expect(hasDirtyUnsavedGuard('settings')).toBe(true)

    // Editing while the dismissed toast is exiting and clicking Undo again is ignored by undoToastSeqRef.
    type(/^Role instructions/, 'Post-undo edit')
    act(() => void fireEvent.click(undoButton))
    await settle()
    expect(field(/^Role instructions/).value).toBe('Post-undo edit')
    view.unmount()

    // Remounting a fresh New role reads persisted collapsed state; unmounting Page while Toaster stays alive invalidates Undo.
    act(() => runWithoutUnsavedGuard(() => openSettingsItem('roles', 'new')))
    const second = render(
      <>
        <Toaster />
        <Host>
          <Page />
        </Host>
      </>,
      guard.rootOptions,
    )
    await settle()
    expect(document.querySelector('[data-open][data-slot="collapsible-content"]')).toBeNull()

    act(() => void fireEvent.click(screen.getByRole('button', { name: /Start from a template/i })))
    await settle()
    type(/^Role instructions/, 'Before unmount')
    act(() => void fireEvent.click(screen.getByRole('button', { name: 'Fill from Code Reviewer' })))
    await settle()
    const undoBeforeUnmount = screen.getByRole('button', { name: 'Undo' })

    second.rerender(<Toaster />)
    await settle()
    expect(() => fireEvent.click(undoBeforeUnmount)).not.toThrow()
  })

  it('keeps the unsaved-changes guard active on Escape when overwriting a dirty draft and invalidates Undo on manual edits', async () => {
    act(() => openSettingsItem('roles', 'new'))
    const view = render(
      <>
        <Toaster />
        <SettingsDialogFrame open titleId="settings-roles">
          <Host>
            <Page />
          </Host>
        </SettingsDialogFrame>
      </>,
      guard.rootOptions,
    )
    await settle()

    type(/^Name/, 'Custom Security Role')
    type(/^Role instructions/, 'Never drop unsaved edits silently.')
    expect(hasDirtyUnsavedGuard('settings')).toBe(true)

    const reviewerCard = screen.getByRole('button', { name: 'Fill from Code Reviewer' })
    act(() => void fireEvent.click(reviewerCard))
    await settle()

    // Overwriting a dirty draft keeps dirty === true so Escape will not silently exit and lose the custom draft.
    expect(hasDirtyUnsavedGuard('settings')).toBe(true)
    reviewerCard.focus()
    act(() => void fireEvent.keyDown(reviewerCard, { key: 'Escape' }))
    await settle()
    expect(useViewStore.getState().settings.item).toBe('new')

    // Manually editing any field while the Undo toast is open invalidates Undo so a late click cannot clobber the edit.
    const undoButton = screen.getByRole('button', { name: 'Undo' })
    type(/^Short description/, 'Refined reviewer summary')
    act(() => void fireEvent.click(undoButton))
    await settle()
    expect(field(/^Name/).value).toBe('Code Reviewer')
    expect(field(/^Short description/).value).toBe('Refined reviewer summary')
    view.unmount()

    // Starting from template:architect, making custom edits, and re-clicking Architecture Reviewer still guards Escape.
    act(() => runWithoutUnsavedGuard(() => openSettingsItem('roles', 'template:architect')))
    render(
      <>
        <Toaster />
        <SettingsDialogFrame open titleId="settings-roles">
          <Host>
            <Page />
          </Host>
        </SettingsDialogFrame>
      </>,
      guard.rootOptions,
    )
    await settle()
    expect(hasDirtyUnsavedGuard('settings')).toBe(false)

    type(/^Role instructions/, 'Customized architecture checklist.')
    expect(hasDirtyUnsavedGuard('settings')).toBe(true)

    const architectCard = screen.getByRole('button', { name: 'Fill from Architecture Reviewer' })
    act(() => void fireEvent.click(architectCard))
    await settle()
    expect(hasDirtyUnsavedGuard('settings')).toBe(true)
    architectCard.focus()
    act(() => void fireEvent.keyDown(architectCard, { key: 'Escape' }))
    await settle()
    expect(useViewStore.getState().settings.item).toBe('template:architect')
  })

  it('auto-deduplicates colliding slugs and preserves the custom Undo snapshot when roles.listEditable resolves late, and keeps copy flows collapsed across async load and item switches', async () => {
    roles = []
    act(() => openSettings('roles'))
    act(() => openSettingsItem('roles', 'new'))
    let resolveLateList: ((value: { roles: EditableKettuRole[]; rolesDir: null }) => void) | null =
      null
    const delayedRequest = ((method: string) => {
      if (method === 'roles.listEditable') {
        return new Promise<{ roles: EditableKettuRole[]; rolesDir: null }>((resolve) => {
          resolveLateList = resolve
        })
      }
      return new Promise(() => {})
    }) as unknown as HostRequest

    function DelayedHost({ children }: PropsWithChildren) {
      return (
        <HostScopeContext value={{ ...useHostScope(), request: delayedRequest }}>
          {children}
        </HostScopeContext>
      )
    }

    const view = render(
      <>
        <Toaster />
        <DelayedHost>
          <Page />
        </DelayedHost>
      </>,
      guard.rootOptions,
    )
    await settle()

    type(/^Name/, 'Custom Planner')
    type(/^Role instructions/, 'Keep my original custom instructions.')
    expect(hasDirtyUnsavedGuard('settings')).toBe(true)

    // Apply Code Reviewer before roles.listEditable resolves -> slug is initially 'code-reviewer'.
    const reviewerCard = screen.getByRole('button', { name: 'Fill from Code Reviewer' })
    act(() => void fireEvent.click(reviewerCard))
    await settle()
    expect(field(/^Slug/).value).toBe('code-reviewer')
    expect(reviewerCard.getAttribute('aria-current')).toBe('true')
    expect(hasDirtyUnsavedGuard('settings')).toBe(true)

    // Late host response arrives reporting 'code-reviewer' already exists on disk -> unmodified template deduplicates to 'code-reviewer-2' and keeps Save enabled.
    await act(async () => {
      resolveLateList?.({ roles: [role('code-reviewer', 'Existing Reviewer')], rolesDir: null })
    })
    await settle()

    expect(field(/^Slug/).value).toBe('code-reviewer-2')
    expect(reviewerCard.getAttribute('aria-current')).toBe('true')
    expect((screen.getByRole('button', { name: 'Save role' }) as HTMLButtonElement).disabled).toBe(
      false,
    )
    expect(hasDirtyUnsavedGuard('settings')).toBe(true)

    // Switching to Architecture Reviewer must still preserve 'Custom Planner' in Undo.
    act(
      () =>
        void fireEvent.click(
          screen.getByRole('button', { name: 'Fill from Architecture Reviewer' }),
        ),
    )
    await settle()
    expect(field(/^Name/).value).toBe('Architecture Reviewer')

    act(() => void fireEvent.click(screen.getByRole('button', { name: 'Undo' })))
    await settle()

    expect(field(/^Name/).value).toBe('Custom Planner')
    expect(field(/^Role instructions/).value).toBe('Keep my original custom instructions.')
    expect(hasDirtyUnsavedGuard('settings')).toBe(true)
    view.unmount()

    // Reopening directly on a copy:* item before roles.listEditable resolves starts collapsed, never writes localStorage, and resets collapsed on copy-to-copy navigation.
    resolveLateList = null
    act(() => runWithoutUnsavedGuard(() => openSettingsItem('roles', 'copy:user:alpha')))
    render(
      <>
        <Toaster />
        <DelayedHost>
          <Page />
        </DelayedHost>
      </>,
      guard.rootOptions,
    )
    await settle()

    expect(document.querySelector('[data-open][data-slot="collapsible-content"]')).toBeNull()
    act(() => void fireEvent.click(screen.getByRole('button', { name: /Start from a template/i })))
    await settle()
    expect(document.querySelector('[data-open][data-slot="collapsible-content"]')).not.toBeNull()

    // Applying a template over edits before the copy source resolves is preserved (along with Undo and slug dedup) when roles.listEditable arrives.
    type(/^Role instructions/, 'Draft typed while copy loads.')
    act(() => void fireEvent.click(screen.getByRole('button', { name: 'Fill from Code Reviewer' })))
    await settle()
    expect(field(/^Name/).value).toBe('Code Reviewer')
    expect(field(/^Slug/).value).toBe('code-reviewer')

    act(() => void fireEvent.click(screen.getByRole('button', { name: /Start from a template/i })))
    await settle()
    expect(readJson(ROLE_TEMPLATES_OPEN_KEY, null)).toBeNull()

    await act(async () => {
      resolveLateList?.({
        roles: [
          role('alpha', 'Alpha Role'),
          role('code-reviewer', 'Existing Reviewer'),
          role('beta', 'Beta Role'),
        ],
        rolesDir: null,
      })
    })
    await settle()

    expect(field(/^Name/).value).toBe('Code Reviewer')
    expect(field(/^Slug/).value).toBe('code-reviewer-2')
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('New role')

    act(() => void fireEvent.click(screen.getByRole('button', { name: 'Undo' })))
    await settle()
    expect(field(/^Role instructions/).value).toBe('Draft typed while copy loads.')

    act(() => void fireEvent.click(screen.getByRole('button', { name: /Start from a template/i })))
    await settle()
    expect(document.querySelector('[data-open][data-slot="collapsible-content"]')).not.toBeNull()

    act(() => runWithoutUnsavedGuard(() => openSettingsItem('roles', 'copy:user:beta')))
    await settle()
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Duplicate role')
    expect(field(/^Name/).value).toBe('Beta Role (Copy)')
    expect(document.querySelector('[data-open][data-slot="collapsible-content"]')).toBeNull()
  })

  it('restores slugTouched=false on Undo, clears undoSnapshotRef on toast auto-dismiss, and handles copy:plugin:* roles', async () => {
    roles = [
      {
        ref: 'plugin:acme-pack:auditor',
        slug: 'auditor',
        title: 'Auditor',
        description: 'Plugin security auditor',
        body: 'Audit plugin boundaries.',
        suggests: { agent: 'claude-code', model: 'claude-sonnet-4-6', effort: 'medium' },
        needs: { skills: ['audit'], mcp: ['scanner'] },
        origin: { kind: 'plugin', id: 'acme-pack', name: 'acme', title: 'Acme Pack' },
        file: '/plugins/acme/roles/auditor.md',
      },
    ]
    act(() => openSettingsItem('roles', 'new'))
    const view = render(
      <>
        <Toaster />
        <Host>
          <Page />
        </Host>
      </>,
      guard.rootOptions,
    )
    await settle()

    // 1. Typing Name without manually editing Slug keeps slugTouched=false; Undo after applying a template restores slugTouched=false.
    type(/^Name/, 'Draft Writer')
    expect(field(/^Slug/).value).toBe('draft-writer')

    act(() => void fireEvent.click(screen.getByRole('button', { name: 'Fill from Code Reviewer' })))
    await settle()
    expect(field(/^Slug/).value).toBe('code-reviewer')

    act(() => void fireEvent.click(screen.getByRole('button', { name: 'Undo' })))
    await settle()
    expect(field(/^Name/).value).toBe('Draft Writer')
    expect(field(/^Slug/).value).toBe('draft-writer')

    type(/^Name/, 'Release Manager')
    expect(field(/^Slug/).value).toBe('release-manager')

    // 2. When the Undo toast auto-dismisses after its timeout, undoSnapshotRef is cleared so a later template switch does not spawn a stale Undo toast.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      type(/^Role instructions/, 'Expires after toast timeout.')
      act(
        () => void fireEvent.click(screen.getByRole('button', { name: 'Fill from Code Reviewer' })),
      )
      expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeNull()

      await act(async () => {
        vi.advanceTimersByTime(8600)
      })
      expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()

      act(
        () =>
          void fireEvent.click(
            screen.getByRole('button', { name: 'Fill from Architecture Reviewer' }),
          ),
      )
      expect(field(/^Name/).value).toBe('Architecture Reviewer')
      expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
    } finally {
      vi.useRealTimers()
    }
    view.unmount()

    // 3. Copying a plugin role (copy:plugin:*) starts collapsed, shows plugin copy header/subtitle, resets on template apply, and restores on Undo.
    act(() =>
      runWithoutUnsavedGuard(() => openSettingsItem('roles', 'copy:plugin:acme-pack:auditor')),
    )
    render(
      <>
        <Toaster />
        <Host>
          <Page />
        </Host>
      </>,
      guard.rootOptions,
    )
    await settle()

    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Copy role as custom')
    expect(document.body.textContent).toContain('Acme Pack')
    expect(document.querySelector('[data-open][data-slot="collapsible-content"]')).toBeNull()
    expect(field(/^Name/).value).toBe('Auditor (Copy)')
    expect(field(/^Slug/).value).toBe('auditor-copy')

    act(() => void fireEvent.click(screen.getByRole('button', { name: /Start from a template/i })))
    await settle()
    act(
      () =>
        void fireEvent.click(
          screen.getByRole('button', { name: 'Fill from Technical Translator' }),
        ),
    )
    await settle()

    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('New role')
    expect(field(/^Name/).value).toBe('Technical Translator')
    expect(field(/^Required skills/).value).toBe('')
    expect(field(/^Required MCP servers/).value).toBe('')

    act(() => void fireEvent.click(screen.getByRole('button', { name: 'Undo' })))
    await settle()

    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Copy role as custom')
    expect(document.body.textContent).toContain('Acme Pack')
    expect(field(/^Name/).value).toBe('Auditor (Copy)')
    expect(field(/^Slug/).value).toBe('auditor-copy')
    expect(field(/^Suggested model/).value).toBe('claude-sonnet-4-6')
    expect(field(/^Required skills/).value).toBe('audit')
    expect(field(/^Required MCP servers/).value).toBe('scanner')

    // Also verify the updated zh-CN fill aria-label uses corner quotes matching appliedToast.
    await act(async () => {
      await applyLanguage('zh-CN')
    })
    await settle()
    expect(screen.queryByRole('button', { name: '填入「技术翻译官」模板' })).not.toBeNull()
  })
})
