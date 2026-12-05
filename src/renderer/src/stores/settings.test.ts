import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { PaintBoardIcon } from '@hugeicons/core-free-icons'
import { afterEach, describe, expect, it, vi } from 'vitest'
import enSettings from '@shared/locales/en/settings.json'
import enUsage from '@shared/locales/en/usage.json'
import zhSettings from '@shared/locales/zh-CN/settings.json'
import zhUsage from '@shared/locales/zh-CN/usage.json'
import { CODE_SIZES, DEFAULT_SETTINGS, USER_FONT_ROLES } from '@shared/settings'
import {
  hostSettingsPart,
  type HostAdminEvent,
  type HostSettingsPart,
} from '@shared/remote/host-admin'
import type { LinkState } from '@shared/remote/link'
import type { AgentId } from '@shared/thread'
import type { SectionDef } from '@renderer/features/settings/model'
import { WebSettings, type SettingsLink } from '@renderer/web/settings'
import { applyAppearance, applyCodeSize, applyUserFonts } from './settings'

function fakeRoot() {
  const properties = new Map<string, string>()
  const attributes = new Map<string, string>()
  const dataset: Record<string, string | undefined> = {}
  const root = {
    dataset,
    style: {
      setProperty: (name: string, value: string) => properties.set(name, value),
      removeProperty: (name: string) => properties.delete(name),
    },
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    removeAttribute: (name: string) => attributes.delete(name),
  } as unknown as HTMLElement
  return { root, properties, attributes, dataset }
}

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value)
    },
  }
}

/** The window's stylesheet with the theme it imports, which holds the faces and sizes. */
function windowCss(): string {
  return ['globals.css', 'theme.css']
    .map((name) =>
      readFileSync(fileURLToPath(new URL(`../styles/${name}`, import.meta.url)), 'utf8'),
    )
    .join('\n')
}

describe('applyUserFonts and globals.css Latin prefixes', () => {
  it('clears all user font CSS properties and data attributes when unset', () => {
    const { root, properties, attributes } = fakeRoot()
    applyUserFonts(root, { ui: 'Inter', uiCjk: 'PingFang SC', codeCjk: 'LXGW WenKai' })
    applyUserFonts(root, {})

    for (const role of USER_FONT_ROLES) {
      expect(properties.has(`--user-${role}-face`)).toBe(false)
      expect(attributes.has(`data-user-font-${role}`)).toBe(false)
    }
  })

  it('sets data-user-font-<role> only when a primary face is set, preserving theme Latin features on Chinese-only overrides', () => {
    const { root, properties, attributes } = fakeRoot()
    applyUserFonts(root, {
      ui: 'Manrope',
      uiCjk: 'PingFang SC',
      proseCjk: 'LXGW WenKai',
      code: 'Fira Code',
    })

    expect(properties.get('--user-ui-face')).toBe('"Manrope", "PingFang SC", var(--theme-ui-face)')
    expect(attributes.has('data-user-font-ui')).toBe(true)

    expect(properties.get('--user-prose-face')).toBe(
      'var(--theme-prose-latin), "LXGW WenKai", var(--theme-prose-face)',
    )
    expect(attributes.has('data-user-font-prose')).toBe(false)

    expect(properties.get('--user-code-face')).toBe('"Fira Code", var(--theme-code-face)')
    expect(attributes.has('data-user-font-code')).toBe(true)
  })

  it('defines pure-Latin prefixes in globals.css without system-ui or Platform Chinese', () => {
    const css = windowCss()
    const systemLatin = /--face-system-latin:\s*([^;]+);/.exec(css)?.[1] ?? ''
    const systemMonoLatin = /--face-system-mono-latin:\s*([^;]+);/.exec(css)?.[1] ?? ''

    expect(systemLatin).not.toBe('')
    expect(systemLatin).not.toContain('system-ui')
    expect(systemLatin).not.toContain('Platform Chinese')

    expect(systemMonoLatin).not.toBe('')
    expect(systemMonoLatin).not.toContain('ui-monospace')
    expect(systemMonoLatin).not.toContain('Platform Chinese')

    expect(css).toContain('--theme-ui-latin:')
    expect(css).toContain('--theme-prose-latin:')
    expect(css).toContain('--theme-code-latin:')
  })
})

describe('code font size appearance, web persistence and CSS tokens', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('applies data-code-size via applyCodeSize and applyAppearance independently of textSize', () => {
    const { root, dataset, properties } = fakeRoot()
    for (const preset of CODE_SIZES) {
      applyCodeSize(root, preset)
      expect(dataset.codeSize).toBe(preset)
    }

    vi.stubGlobal('document', { documentElement: root })
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0)
      return 0
    })

    applyAppearance({
      ...DEFAULT_SETTINGS,
      appearance: {
        ...DEFAULT_SETTINGS.appearance,
        theme: 'light',
        textSize: 'large',
        codeSize: 'small',
      },
    })
    expect(dataset.textSize).toBe('large')
    expect(dataset.codeSize).toBe('small')
    expect(properties.get('--zoom')).toBe(String(DEFAULT_SETTINGS.appearance.zoom))

    applyAppearance({
      ...DEFAULT_SETTINGS,
      appearance: {
        ...DEFAULT_SETTINGS.appearance,
        theme: 'light',
        textSize: 'default',
        codeSize: 'large',
      },
    })
    expect(dataset.textSize).toBe('default')
    expect(dataset.codeSize).toBe('large')
  })

  it('persists codeSize in web storage and sanitizes invalid stored values', async () => {
    const storage = memoryStorage()
    const first = new WebSettings(storage)
    expect(first.current().appearance.codeSize).toBe('default')

    await first.update({ appearance: { codeSize: 'large' } })
    expect(first.current().appearance.codeSize).toBe('large')
    expect(first.current().appearance.textSize).toBe('default')

    const reloaded = new WebSettings(storage)
    expect(reloaded.current().appearance.codeSize).toBe('large')

    for (const bad of ['medium', 'xlarge', '', 13, null, {}]) {
      const corrupt = memoryStorage({
        'kettu.settings': JSON.stringify({ appearance: { codeSize: bad } }),
      })
      expect(new WebSettings(corrupt).current().appearance.codeSize).toBe('default')
    }
  })

  it('keeps code-size visible in the web client settings', async () => {
    vi.doMock('@renderer/lib/platform', () => ({
      isHosted: false,
      isWeb: true,
    }))
    const { webClusters } = await import('@renderer/features/settings/web-sections')
    const appearance: SectionDef = {
      id: 'appearance',
      title: 'Appearance',
      description: 'Look and feel',
      icon: PaintBoardIcon,
      rows: [
        { id: 'theme', setting: 'appearance.theme', render: () => null },
        { id: 'app-icon', setting: 'appearance.app-icon', render: () => null },
        { id: 'zoom', setting: 'appearance.zoom', render: () => null },
        { id: 'text-size', setting: 'appearance.text-size', render: () => null },
        { id: 'code-size', setting: 'appearance.code-size', render: () => null },
      ],
    }
    const filtered = webClusters([[appearance]])
    expect(filtered[0]?.[0]?.rows.map((row) => row.id)).toEqual(['theme', 'text-size', 'code-size'])
  })

  it('preserves exact default CSS sizes and wires code size offsets across code surfaces', () => {
    const globalsCss = windowCss()
    const sessionCss = readFileSync(
      fileURLToPath(new URL('../styles/session.css', import.meta.url)),
      'utf8',
    )
    const affectCss = readFileSync(
      fileURLToPath(new URL('../styles/affect.css', import.meta.url)),
      'utf8',
    )
    const editorSrc = readFileSync(
      fileURLToPath(new URL('../features/files/code-editor.tsx', import.meta.url)),
      'utf8',
    )

    // Base tokens remain unchanged so compact UI labels using text-code are untouched, and default
    // offsets are 0 px so existing textSize presets keep their exact rendering.
    expect(globalsCss).toContain('--text-code: 12px;')
    expect(globalsCss).toContain('--text-code--line-height: 20px;')
    expect(globalsCss).toContain('--code-size-offset: 0px;')
    expect(globalsCss).toContain('--code-line-height-offset: 0px;')
    expect(globalsCss).toContain('--code-size: calc(var(--text-code) + var(--code-size-offset));')
    expect(globalsCss).toContain(
      '--code-line-height: calc(var(--text-code--line-height) + var(--code-line-height-offset));',
    )
    expect(globalsCss).toMatch(
      /:root\[data-code-size='small'\]\s*\{[^}]*--code-size-offset:\s*-1px;[^}]*--code-line-height-offset:\s*-2px;/,
    )
    expect(globalsCss).toMatch(
      /:root\[data-code-size='large'\]\s*\{[^}]*--code-size-offset:\s*1px;[^}]*--code-line-height-offset:\s*2px;/,
    )

    // Code surfaces wired to code size tokens.
    expect(globalsCss).toContain('--diffs-font-size: var(--code-size);')
    expect(globalsCss).toContain('--diffs-line-height: var(--code-line-height);')
    expect(globalsCss).toContain('font-size: calc(0.8667em + var(--code-size-offset));')
    expect(globalsCss).toContain(
      'font-size: calc(var(--prose-size) - 2.5px + var(--code-size-offset));',
    )
    expect(globalsCss).toContain(
      'font-size: calc(var(--prose-size) - 3px + var(--code-size-offset));',
    )
    expect(globalsCss).toContain(
      '--diffs-line-height: calc(21px + var(--code-line-height-offset));',
    )

    expect(sessionCss).toContain(
      'font-size: calc(var(--prose-size) - 2.5px + var(--code-size-offset));',
    )
    expect(sessionCss).toContain('font-size: var(--code-size);')
    expect(sessionCss).toContain('line-height: var(--code-line-height);')

    expect(affectCss).toContain('.k-inset.k-code-preview')
    expect(affectCss).toContain('font-size: calc(12.5px + var(--code-size-offset));')
    expect(affectCss).toContain('line-height: calc(20px + var(--code-line-height-offset));')

    expect(editorSrc).toContain("fontSize: 'var(--code-size)'")
    expect(editorSrc).toContain("lineHeight: 'var(--code-line-height)'")
  })

  it('has complete English and Chinese copy for Appearance code size', () => {
    expect(enSettings.appearance.codeSize.name).toBe('Code size')
    expect(enSettings.appearance.codeSize.small).toBe('Small')
    expect(enSettings.appearance.codeSize.default).toBe('Default')
    expect(enSettings.appearance.codeSize.large).toBe('Large')

    expect(zhSettings.appearance.codeSize.name).toBe('代码字号')
    expect(zhSettings.appearance.codeSize.small).toBe('小')
    expect(zhSettings.appearance.codeSize.default).toBe('默认')
    expect(zhSettings.appearance.codeSize.large).toBe('大')
  })
})

describe('code block defaults web persistence, web visibility and copy', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('persists codeBlockWrap and codeBlockExpand in web storage and sanitizes invalid values', async () => {
    const storage = memoryStorage()
    const first = new WebSettings(storage)
    expect(first.current().appearance.codeBlockWrap).toBe(false)
    expect(first.current().appearance.codeBlockExpand).toBe(false)

    await first.update({ appearance: { codeBlockWrap: true, codeBlockExpand: true } })
    expect(first.current().appearance.codeBlockWrap).toBe(true)
    expect(first.current().appearance.codeBlockExpand).toBe(true)

    const reloaded = new WebSettings(storage)
    expect(reloaded.current().appearance.codeBlockWrap).toBe(true)
    expect(reloaded.current().appearance.codeBlockExpand).toBe(true)

    for (const bad of ['true', 1, null, {}, []]) {
      const corrupt = memoryStorage({
        'kettu.settings': JSON.stringify({
          appearance: { codeBlockWrap: bad, codeBlockExpand: bad },
        }),
      })
      const recovered = new WebSettings(corrupt).current()
      expect(recovered.appearance.codeBlockWrap).toBe(false)
      expect(recovered.appearance.codeBlockExpand).toBe(false)
    }
  })

  it('keeps code-block-wrap and code-block-expand visible in the web client settings', async () => {
    vi.doMock('@renderer/lib/platform', () => ({
      isHosted: false,
      isWeb: true,
    }))
    const { webClusters } = await import('@renderer/features/settings/web-sections')
    const appearance: SectionDef = {
      id: 'appearance',
      title: 'Appearance',
      description: 'Look and feel',
      icon: PaintBoardIcon,
      rows: [
        { id: 'theme', setting: 'appearance.theme', render: () => null },
        { id: 'zoom', setting: 'appearance.zoom', render: () => null },
        { id: 'conversation-width', setting: 'appearance.conversation-width', render: () => null },
        { id: 'code-block-wrap', setting: 'appearance.code-block-wrap', render: () => null },
        { id: 'code-block-expand', setting: 'appearance.code-block-expand', render: () => null },
      ],
    }
    const filtered = webClusters([[appearance]])
    expect(filtered[0]?.[0]?.rows.map((row) => row.id)).toEqual([
      'theme',
      'conversation-width',
      'code-block-wrap',
      'code-block-expand',
    ])
  })

  it('has complete English and Chinese copy for code block defaults', () => {
    expect(enSettings.appearance.codeBlockWrap.name).toBe('Wrap code blocks by default')
    expect(enSettings.appearance.codeBlockWrap.description).toContain('compact')
    expect(enSettings.appearance.codeBlockWrap.keywords).toContain('wrap')
    expect(enSettings.appearance.codeBlockExpand.name).toBe('Expand long code blocks by default')
    expect(enSettings.appearance.codeBlockExpand.description).toContain('20')
    expect(enSettings.appearance.codeBlockExpand.keywords).toContain('expand')

    expect(zhSettings.appearance.codeBlockWrap.name).toMatch(/\p{Script=Han}/u)
    expect(zhSettings.appearance.codeBlockWrap.description).toMatch(/\p{Script=Han}/u)
    expect(zhSettings.appearance.codeBlockWrap.keywords).toContain('wrap')
    expect(zhSettings.appearance.codeBlockExpand.name).toMatch(/\p{Script=Han}/u)
    expect(zhSettings.appearance.codeBlockExpand.description).toContain('20')
    expect(zhSettings.appearance.codeBlockExpand.keywords).toContain('expand')
  })
})

describe('WebSettings host cloud.enabled sync', () => {
  function fakeLink(initialPart: HostSettingsPart) {
    let adminListener: ((event: HostAdminEvent) => void) | null = null
    let stateListener: ((state: LinkState) => void) | null = null
    const request = vi.fn(async (method: string) => {
      if (method === 'settings.get') return initialPart
      throw new Error(`Unexpected method: ${method}`)
    })
    const link: SettingsLink = {
      request,
      onAdminEvent: (listener) => {
        adminListener = listener
        return () => {
          adminListener = null
        }
      },
      onState: (listener) => {
        stateListener = listener
        return () => {
          stateListener = null
        }
      },
    }
    return {
      link,
      request,
      emitConnected: () =>
        stateListener?.({ kind: 'connected' } as unknown as Extract<
          LinkState,
          { kind: 'connected' }
        >),
      emitAdmin: (event: HostAdminEvent) => adminListener?.(event),
    }
  }

  it('reads cloud.enabled from settings.get, follows settings.changed live, and ignores browser storage', async () => {
    // Stale browser storage cannot force cloud.enabled off.
    const storage = memoryStorage({
      'kettu.settings': JSON.stringify({ cloud: { enabled: false } }),
    })
    const web = new WebSettings(storage)
    expect(web.current().cloud.enabled).toBe(true)

    const hostOff = structuredClone(DEFAULT_SETTINGS)
    hostOff.cloud.enabled = false
    const partOff = hostSettingsPart(hostOff)

    const changes: boolean[] = []
    web.onChanged((next) => changes.push(next.cloud.enabled))

    const fake = fakeLink(partOff)
    web.attach(fake.link)
    fake.emitConnected()

    const loaded = await web.get()
    expect(loaded.cloud.enabled).toBe(false)
    expect(changes).toEqual([false])

    // Live toggle on the host propagates immediately through settings.changed.
    const partOn = hostSettingsPart(DEFAULT_SETTINGS)
    fake.emitAdmin({ type: 'settings.changed', settings: partOn })
    expect(web.current().cloud.enabled).toBe(true)
    expect(changes).toEqual([false, true])

    // Saving a client setting does not persist cloud into browser localStorage.
    await web.update({ appearance: { codeSize: 'large' } })
    expect(JSON.parse(storage.getItem('kettu.settings') ?? '{}')).not.toHaveProperty('cloud')
  })

  it('defaults cloud.enabled to true when an older host omits cloud from settings.get', async () => {
    const olderPart = hostSettingsPart(DEFAULT_SETTINGS)
    delete olderPart.cloud

    const web = new WebSettings(memoryStorage())
    const fake = fakeLink(olderPart)
    web.attach(fake.link)
    fake.emitConnected()

    const loaded = await web.get()
    expect(loaded.cloud.enabled).toBe(true)
  })
})

describe('WebSettings host computerUse sync', () => {
  function fakeLink(initialPart: HostSettingsPart) {
    let adminListener: ((event: HostAdminEvent) => void) | null = null
    let stateListener: ((state: LinkState) => void) | null = null
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === 'settings.get') return initialPart
      if (method === 'settings.update') {
        const patch = (
          params as { patch?: { computerUse?: Partial<typeof DEFAULT_SETTINGS.computerUse> } }
        )?.patch
        return {
          ...initialPart,
          computerUse: {
            ...(initialPart.computerUse ?? DEFAULT_SETTINGS.computerUse),
            ...(patch?.computerUse ?? {}),
          },
        }
      }
      throw new Error(`Unexpected method: ${method}`)
    })
    const link: SettingsLink = {
      request,
      onAdminEvent: (listener) => {
        adminListener = listener
        return () => {
          adminListener = null
        }
      },
      onState: (listener) => {
        stateListener = listener
        return () => {
          stateListener = null
        }
      },
    }
    return {
      link,
      request,
      emitConnected: () =>
        stateListener?.({ kind: 'connected' } as unknown as Extract<
          LinkState,
          { kind: 'connected' }
        >),
      emitAdmin: (event: HostAdminEvent) => adminListener?.(event),
    }
  }

  it('reads computerUse from settings.get, follows settings.changed live, ignores browser storage, and forwards remote writes', async () => {
    // Stale browser storage cannot force computerUse on.
    const storage = memoryStorage({
      'kettu.settings': JSON.stringify({
        computerUse: {
          enabled: true,
          allowedApps: [{ id: 'com.fake.App', name: 'Fake' }],
        },
      }),
    })
    const web = new WebSettings(storage)
    expect(web.current().computerUse).toEqual(DEFAULT_SETTINGS.computerUse)

    const hostOn = structuredClone(DEFAULT_SETTINGS)
    hostOn.computerUse = {
      enabled: true,
      allowedApps: [{ id: 'com.apple.Safari', name: 'Safari' }],
      pauseOnUse: false,
      stopShortcut: 'Control+Alt+Command+K',
    }
    const partOn = hostSettingsPart(hostOn)

    const fake = fakeLink(partOn)
    web.attach(fake.link)
    fake.emitConnected()

    const loaded = await web.get()
    expect(loaded.computerUse).toEqual(hostOn.computerUse)

    // Live updates on the host propagate through settings.changed.
    const hostOff = structuredClone(DEFAULT_SETTINGS)
    fake.emitAdmin({ type: 'settings.changed', settings: hostSettingsPart(hostOff) })
    expect(web.current().computerUse).toEqual(DEFAULT_SETTINGS.computerUse)

    // Saving a client setting never persists computerUse into browser localStorage.
    await web.update({ appearance: { codeSize: 'large' } })
    expect(JSON.parse(storage.getItem('kettu.settings') ?? '{}')).not.toHaveProperty('computerUse')

    // 远程客户端可直接通过 settings.update 开启目标主机的 computerUse，且不落盘到浏览器 localStorage
    await web.update({ computerUse: { enabled: true } })
    expect(fake.request).toHaveBeenLastCalledWith('settings.update', {
      patch: { computerUse: { enabled: true } },
    })
    expect(JSON.parse(storage.getItem('kettu.settings') ?? '{}')).not.toHaveProperty('computerUse')
  })

  it('defaults computerUse to off when an older host omits it from settings.get', async () => {
    const olderPart = hostSettingsPart(DEFAULT_SETTINGS)
    delete olderPart.computerUse

    const web = new WebSettings(memoryStorage())
    const fake = fakeLink(olderPart)
    web.attach(fake.link)
    fake.emitConnected()

    const loaded = await web.get()
    expect(loaded.computerUse).toEqual(DEFAULT_SETTINGS.computerUse)
  })

  it('keeps computer-use visible in webClusters', async () => {
    vi.doMock('@renderer/lib/platform', () => ({
      isHosted: false,
      isWeb: true,
    }))
    const { webClusters } = await import('@renderer/features/settings/web-sections')
    const computerUse: SectionDef = {
      id: 'computer-use',
      title: 'Computer use',
      description: 'Read-only host state',
      icon: PaintBoardIcon,
      rows: [{ id: 'enabled', setting: 'computer-use.enabled', render: () => null }],
    }
    const filtered = webClusters([[computerUse]])
    expect(filtered[0]?.[0]?.id).toBe('computer-use')
  })
})

describe('WebSettings host diagnostics sync', () => {
  function fakeLink(initialPart: HostSettingsPart) {
    let currentPart = structuredClone(initialPart)
    let adminListener: ((event: HostAdminEvent) => void) | null = null
    let stateListener: ((state: LinkState) => void) | null = null
    const request = vi.fn(async (method: string, params: unknown) => {
      if (method === 'settings.get') return structuredClone(currentPart)
      if (method === 'settings.update') {
        const patch = (params as { patch: { diagnostics?: { verboseUntil?: number | null } } })
          .patch
        if (patch.diagnostics) {
          currentPart = {
            ...currentPart,
            diagnostics: { verboseUntil: patch.diagnostics.verboseUntil ?? null },
          }
        }
        return structuredClone(currentPart)
      }
      throw new Error(`Unexpected method: ${method}`)
    })
    const link: SettingsLink = {
      request,
      onAdminEvent: (listener) => {
        adminListener = listener
        return () => {
          adminListener = null
        }
      },
      onState: (listener) => {
        stateListener = listener
        return () => {
          stateListener = null
        }
      },
    }
    return {
      link,
      request,
      emitConnected: () =>
        stateListener?.({ kind: 'connected' } as unknown as Extract<
          LinkState,
          { kind: 'connected' }
        >),
      emitAdmin: (event: HostAdminEvent) => adminListener?.(event),
    }
  }

  it('reads, updates, and follows diagnostics.verboseUntil on the host without storing it in browser localStorage', async () => {
    const staleUntil = Date.now() + 60_000
    const storage = memoryStorage({
      'kettu.settings': JSON.stringify({ diagnostics: { verboseUntil: staleUntil } }),
    })
    const web = new WebSettings(storage)
    expect(web.current().diagnostics.verboseUntil).toBeNull()

    const hostOn = structuredClone(DEFAULT_SETTINGS)
    const initialUntil = Date.now() + 4 * 60 * 60 * 1000
    hostOn.diagnostics.verboseUntil = initialUntil
    const fake = fakeLink(hostSettingsPart(hostOn))
    web.attach(fake.link)
    fake.emitConnected()

    const loaded = await web.get()
    expect(loaded.diagnostics.verboseUntil).toBe(initialUntil)

    // Updating diagnostics.verboseUntil writes to the host through settings.update.
    const nextUntil = Date.now() + 12 * 60 * 60 * 1000
    const updated = await web.update({ diagnostics: { verboseUntil: nextUntil } })
    expect(updated.diagnostics.verboseUntil).toBe(nextUntil)
    expect(fake.request).toHaveBeenCalledWith('settings.update', {
      patch: { diagnostics: { verboseUntil: nextUntil } },
    })

    // Live updates from another device or the host propagate through settings.changed.
    fake.emitAdmin({ type: 'settings.changed', settings: hostSettingsPart(DEFAULT_SETTINGS) })
    expect(web.current().diagnostics.verboseUntil).toBeNull()

    // Saving a client setting never persists diagnostics into browser localStorage.
    await web.update({ appearance: { codeSize: 'large' } })
    expect(JSON.parse(storage.getItem('kettu.settings') ?? '{}')).not.toHaveProperty('diagnostics')
  })

  it('defaults diagnostics.verboseUntil to null when an older host omits diagnostics from settings.get', async () => {
    const olderPart = hostSettingsPart(DEFAULT_SETTINGS)
    delete olderPart.diagnostics

    const web = new WebSettings(memoryStorage())
    const fake = fakeLink(olderPart)
    web.attach(fake.link)
    fake.emitConnected()

    const loaded = await web.get()
    expect(loaded.diagnostics).toEqual({ verboseUntil: null })
  })
})

describe('WebSettings host remote read-only vs writable sync', () => {
  function fakeLink(initialPart: HostSettingsPart) {
    let currentPart = structuredClone(initialPart)
    let adminListener: ((event: HostAdminEvent) => void) | null = null
    let stateListener: ((state: LinkState) => void) | null = null
    const request = vi.fn(async (method: string, params: unknown) => {
      if (method === 'settings.get') return structuredClone(currentPart)
      if (method === 'settings.update') {
        const patch = (
          params as { patch: { remote?: { name?: string | null; relayRegions?: string[] | null } } }
        ).patch
        if (patch.remote) {
          currentPart = {
            ...currentPart,
            remote: {
              ...currentPart.remote,
              ...(patch.remote.name !== undefined ? { name: patch.remote.name } : {}),
              ...(patch.remote.relayRegions !== undefined
                ? { relayRegions: patch.remote.relayRegions }
                : {}),
            },
          }
        }
        return structuredClone(currentPart)
      }
      throw new Error(`Unexpected method: ${method}`)
    })
    const link: SettingsLink = {
      request,
      onAdminEvent: (listener) => {
        adminListener = listener
        return () => {
          adminListener = null
        }
      },
      onState: (listener) => {
        stateListener = listener
        return () => {
          stateListener = null
        }
      },
    }
    return {
      link,
      request,
      emitConnected: () =>
        stateListener?.({ kind: 'connected' } as unknown as Extract<
          LinkState,
          { kind: 'connected' }
        >),
      emitAdmin: (event: HostAdminEvent) => adminListener?.(event),
    }
  }

  it('syncs all host remote fields, allows name/relayRegions/relayPreference, and rejects read-only remote writes locally', async () => {
    // Stale browser storage cannot override read-only or host-owned remote keys.
    const storage = memoryStorage({
      'kettu.settings': JSON.stringify({
        remote: {
          enabled: true,
          terminal: false,
          discoverable: false,
          relayPreference: 'official:gz-1',
        },
      }),
    })
    const web = new WebSettings(storage)
    expect(web.current().remote.terminal).toBe(true)
    expect(web.current().remote.relayPreference).toBe('official:gz-1')

    const hostFile = structuredClone(DEFAULT_SETTINGS)
    hostFile.remote = {
      enabled: true,
      name: 'Studio Mac',
      direct: {
        enabled: true,
        web: false,
        port: 43210,
        addresses: [{ host: '10.0.0.8', port: 43210 }],
      },
      terminal: true,
      relay: true,
      relayRegions: ['gz-1'],
      relayPreference: 'auto',
      autoUpdateSshDaemons: false,
      ownRelayEnabled: false,
      ownRelay: null,
      discoverable: false,
      preventSleep: 'ac',
    }
    const fake = fakeLink(hostSettingsPart(hostFile))
    web.attach(fake.link)
    fake.emitConnected()

    const loaded = await web.get()
    expect(loaded.remote).toEqual({
      ...hostFile.remote,
      relayPreference: 'official:gz-1',
    })

    // Writable remote.name and remote.relayRegions reach the host.
    const renamed = await web.update({ remote: { name: 'Build Mac', relayRegions: ['sh-1'] } })
    expect(renamed.remote.name).toBe('Build Mac')
    expect(renamed.remote.relayRegions).toEqual(['sh-1'])
    expect(fake.request).toHaveBeenLastCalledWith('settings.update', {
      patch: { remote: { name: 'Build Mac', relayRegions: ['sh-1'] } },
    })

    // Client-only relayPreference persists in browser storage without calling the host.
    const callsBeforeClient = fake.request.mock.calls.length
    await web.update({ remote: { relayPreference: 'auto' } })
    expect(fake.request).toHaveBeenCalledTimes(callsBeforeClient)
    const persisted = JSON.parse(storage.getItem('kettu.settings') ?? '{}') as {
      remote?: Record<string, unknown>
    }
    expect(persisted.remote).toEqual({
      relayPreference: 'auto',
      autoUpdateSshDaemons: false,
    })

    // Every read-only remote setting is rejected locally without sending a host RPC.
    for (const patch of [
      { remote: { enabled: false } },
      { remote: { terminal: false } },
      { remote: { direct: { enabled: false } } },
      { remote: { direct: { port: 45000 } } },
      { remote: { relay: false } },
      { remote: { ownRelayEnabled: true } },
      { remote: { discoverable: true } },
      { remote: { preventSleep: 'always' as const } },
      { remote: { name: 'Sneaky', terminal: false } },
    ]) {
      await expect(web.update(patch)).rejects.toThrow(/remote\./)
    }
    expect(fake.request).toHaveBeenCalledTimes(callsBeforeClient)
  })
})

describe('web link previews persistence in WebSettings', () => {
  it('defaults to true, persists false in browser storage without calling the host, and restores on reload', async () => {
    const storage = memoryStorage()
    const web = new WebSettings(storage, 20)
    expect(web.current().thread.webLinkPreviews).toBe(true)

    const updated = await web.update({ thread: { webLinkPreviews: false } })
    expect(updated.thread.webLinkPreviews).toBe(false)

    const reloaded = new WebSettings(storage, 20)
    expect(reloaded.current().thread.webLinkPreviews).toBe(false)

    // Merging host settings preserves the browser's own webLinkPreviews choice.
    reloaded.takeHost(hostSettingsPart(DEFAULT_SETTINGS))
    expect(reloaded.current().thread.webLinkPreviews).toBe(false)

    // Invalid stored values fall back to true.
    const corrupted = new WebSettings(
      memoryStorage({ 'kettu.settings': JSON.stringify({ thread: { webLinkPreviews: 'nope' } }) }),
      20,
    )
    expect(corrupted.current().thread.webLinkPreviews).toBe(true)
  })
})

describe('auto-collapse after turn persistence in WebSettings (#3811)', () => {
  it('defaults to false, persists true in browser storage without calling the host, and restores on reload', async () => {
    const storage = memoryStorage()
    const web = new WebSettings(storage, 20)
    expect(web.current().thread.autoCollapseAfterTurn).toBe(false)

    const updated = await web.update({ thread: { autoCollapseAfterTurn: true } })
    expect(updated.thread.autoCollapseAfterTurn).toBe(true)

    const reloaded = new WebSettings(storage, 20)
    expect(reloaded.current().thread.autoCollapseAfterTurn).toBe(true)

    // Merging host settings preserves the browser's own autoCollapseAfterTurn choice.
    reloaded.takeHost(hostSettingsPart(DEFAULT_SETTINGS))
    expect(reloaded.current().thread.autoCollapseAfterTurn).toBe(true)

    // Invalid stored values fall back to false.
    const corrupted = new WebSettings(
      memoryStorage({
        'kettu.settings': JSON.stringify({ thread: { autoCollapseAfterTurn: 'nope' } }),
      }),
      20,
    )
    expect(corrupted.current().thread.autoCollapseAfterTurn).toBe(false)
  })
})

describe('general.defaultAgent host routing in WebSettings (#3028)', () => {
  function fakeLink(initialPart: HostSettingsPart) {
    let currentPart = structuredClone(initialPart)
    let stateListener: ((state: LinkState) => void) | null = null
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === 'settings.get') return structuredClone(currentPart)
      if (method === 'settings.update') {
        const patch = (params as { patch?: { general?: { defaultAgent?: AgentId | null } } })?.patch
        if (patch?.general && 'defaultAgent' in patch.general) {
          currentPart = {
            ...currentPart,
            general: { ...currentPart.general, defaultAgent: patch.general.defaultAgent },
          }
        }
        return structuredClone(currentPart)
      }
      throw new Error(`Unexpected method: ${method}`)
    })
    const link: SettingsLink = {
      request,
      onAdminEvent: () => () => {},
      onState: (listener) => {
        stateListener = listener
        return () => {
          stateListener = null
        }
      },
    }
    return {
      link,
      request,
      emitConnected() {
        stateListener?.({ kind: 'connected' } as unknown as Extract<
          LinkState,
          { kind: 'connected' }
        >)
      },
    }
  }

  it('reads defaultAgent from the host and writes updates to the host without storing in browser storage', async () => {
    const storage = memoryStorage({
      'kettu.settings': JSON.stringify({ general: { defaultAgent: 'claude-code' } }),
    })
    const web = new WebSettings(storage, 20)
    // Browser storage must not override the host-scoped defaultAgent.
    expect(web.current().general.defaultAgent).toBeNull()

    const hostFile = structuredClone(DEFAULT_SETTINGS)
    hostFile.general.defaultAgent = 'grok'
    const fake = fakeLink(hostSettingsPart(hostFile))
    web.attach(fake.link)
    fake.emitConnected()

    const loaded = await web.get()
    expect(loaded.general.defaultAgent).toBe('grok')

    const updated = await web.update({ general: { defaultAgent: 'codex' } })
    expect(updated.general.defaultAgent).toBe('codex')
    expect(fake.request).toHaveBeenLastCalledWith('settings.update', {
      patch: { general: { defaultAgent: 'codex' } },
    })

    // Writing a client-only general setting does not persist defaultAgent in browser storage.
    await web.update({ general: { language: 'zh-CN' } })
    const persisted = JSON.parse(storage.getItem('kettu.settings') ?? '{}') as {
      general?: Record<string, unknown>
    }
    expect(persisted.general?.language).toBe('zh-CN')
    expect(persisted.general?.defaultAgent).toBeUndefined()
  })
})

describe('usage.tokenUnit WebSettings persistence, visibility and copy (#3482)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('defaults to locale, persists kmb in browser storage, survives host sync, and sanitizes invalid values', async () => {
    const storage = memoryStorage()
    const first = new WebSettings(storage, 20)
    expect(first.current().usage.tokenUnit).toBe('locale')

    const updated = await first.update({ usage: { tokenUnit: 'kmb' } })
    expect(updated.usage.tokenUnit).toBe('kmb')

    const reloaded = new WebSettings(storage, 20)
    expect(reloaded.current().usage.tokenUnit).toBe('kmb')

    // Host sync updates fromComputer while preserving the browser's own tokenUnit preference.
    const hostFile = structuredClone(DEFAULT_SETTINGS)
    hostFile.usage.fromComputer = true
    reloaded.takeHost(hostSettingsPart(hostFile))
    expect(reloaded.current().usage.fromComputer).toBe(true)
    expect(reloaded.current().usage.tokenUnit).toBe('kmb')

    for (const bad of ['auto', 'metric', '', 1, null, {}]) {
      const corrupt = memoryStorage({
        'kettu.settings': JSON.stringify({ usage: { tokenUnit: bad } }),
      })
      expect(new WebSettings(corrupt, 20).current().usage.tokenUnit).toBe('locale')
    }
  })

  it('keeps usage.token-unit visible in the web client settings', async () => {
    vi.doMock('@renderer/lib/platform', () => ({
      isHosted: false,
      isWeb: true,
    }))
    const { webClusters } = await import('@renderer/features/settings/web-sections')
    const usageSection: SectionDef = {
      id: 'usage',
      title: 'Usage',
      description: 'Usage display',
      icon: PaintBoardIcon,
      rows: [
        { id: 'from-computer', setting: 'usage.from-computer', render: () => null },
        { id: 'sidebar', setting: 'usage.sidebar', render: () => null },
        { id: 'token-unit', setting: 'usage.token-unit', render: () => null },
      ],
    }
    const filtered = webClusters([[usageSection]])
    expect(filtered[0]?.[0]?.rows.map((row) => row.id)).toEqual([
      'from-computer',
      'sidebar',
      'token-unit',
    ])
  })

  it('has complete English and Chinese copy for Usage display and token unit', () => {
    expect(enUsage.settings.groups.display).toBe('Display')
    expect(enUsage.settings.tokenUnit.name).toBe('Token unit')
    expect(enUsage.settings.tokenUnit.locale).toBe('Follow language')
    expect(enUsage.settings.tokenUnit.kmb).toBe('K / M / B')

    expect(zhUsage.settings.groups.display).toBe('显示')
    expect(zhUsage.settings.tokenUnit.name).toBe('Token 计量单位')
    expect(zhUsage.settings.tokenUnit.locale).toBe('跟随语言')
    expect(zhUsage.settings.tokenUnit.kmb).toBe('K / M / B')
  })
})

describe('appearance.effortControl host sync in WebSettings', () => {
  function fakeLink(initialPart: HostSettingsPart) {
    let currentPart = structuredClone(initialPart)
    let stateListener: ((state: LinkState) => void) | null = null
    let adminListener: ((event: HostAdminEvent) => void) | null = null
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === 'settings.get') return structuredClone(currentPart)
      if (method === 'settings.update') {
        const patch = (
          params as { patch?: { appearance?: { effortControl?: 'dial' | 'segments' } } }
        )?.patch
        if (patch?.appearance?.effortControl) {
          currentPart = {
            ...currentPart,
            appearance: { effortControl: patch.appearance.effortControl },
          }
        }
        return structuredClone(currentPart)
      }
      throw new Error(`Unexpected method: ${method}`)
    })
    const link: SettingsLink = {
      request,
      onAdminEvent: (listener) => {
        adminListener = listener
        return () => {
          adminListener = null
        }
      },
      onState: (listener) => {
        stateListener = listener
        return () => {
          stateListener = null
        }
      },
    }
    return {
      link,
      request,
      emitConnected() {
        stateListener?.({ kind: 'connected' } as unknown as Extract<
          LinkState,
          { kind: 'connected' }
        >)
      },
      emitAdmin(event: HostAdminEvent) {
        adminListener?.(event)
      },
    }
  }

  it('ignores stale browser effortControl, syncs live with desktop host, and keeps browser storage clean', async () => {
    const storage = memoryStorage({
      'kettu.settings': JSON.stringify({
        appearance: { effortControl: 'dial', theme: 'dark' },
      }),
    })
    const web = new WebSettings(storage, 20)
    // 浏览器本地遗留的旧 dial 缓存必须被忽略，默认回退为分段样式，同时保留本地主题
    expect(web.current().appearance.effortControl).toBe('segments')
    expect(web.current().appearance.theme).toBe('dark')

    const hostSegments = structuredClone(DEFAULT_SETTINGS)
    hostSegments.appearance.effortControl = 'segments'
    const fake = fakeLink(hostSettingsPart(hostSegments))
    web.attach(fake.link)
    fake.emitConnected()

    const loaded = await web.get()
    expect(loaded.appearance.effortControl).toBe('segments')
    expect(loaded.appearance.theme).toBe('dark')

    // 桌面主机实时切换思考强度样式时，Web 客户端跟随同步
    const hostDial = structuredClone(DEFAULT_SETTINGS)
    hostDial.appearance.effortControl = 'dial'
    fake.emitAdmin({ type: 'settings.changed', settings: hostSettingsPart(hostDial) })
    expect(web.current().appearance.effortControl).toBe('dial')

    // 在 Web 端切回分段时通过 settings.update 写回主机，且不写入浏览器 localStorage
    const updated = await web.update({ appearance: { effortControl: 'segments' } })
    expect(updated.appearance.effortControl).toBe('segments')
    expect(fake.request).toHaveBeenLastCalledWith('settings.update', {
      patch: { appearance: { effortControl: 'segments' } },
    })

    await web.update({ appearance: { textSize: 'large' } })
    const persisted = JSON.parse(storage.getItem('kettu.settings') ?? '{}') as {
      appearance?: Record<string, unknown>
    }
    expect(persisted.appearance?.textSize).toBe('large')
    expect(persisted.appearance?.theme).toBe('dark')
    expect(persisted.appearance?.effortControl).toBeUndefined()

    // 连接尚未下发 appearance 字段的旧版主机时，回退为默认 segments
    const olderPart = hostSettingsPart(DEFAULT_SETTINGS)
    delete olderPart.appearance
    web.takeHost(olderPart)
    expect(web.current().appearance.effortControl).toBe('segments')
  })
})
