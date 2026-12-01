import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  checkPreviewRelativePath,
  checkPreviewSegments,
  isPreviewableHtmlPath,
} from '@shared/html-preview'
import enFiles from '@shared/locales/en/files.json'
import { parseFileRef } from './file-refs'

const LOCAL_PROJECT = '/Users/dev/app'
const WIN_PROJECT = 'C:\\Work\\App'

function collectElements(
  node: ReactNode,
  out: ReactElement<Record<string, unknown>>[] = [],
): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out)
    return out
  }
  if (!isValidElement<Record<string, unknown>>(node)) return out
  out.push(node)
  if (node.props.render && isValidElement(node.props.render)) {
    collectElements(node.props.render, out)
  }
  if (node.props.children !== undefined) {
    collectElements(node.props.children as ReactNode, out)
  }
  return out
}

function expandComponents(node: ReactNode): ReactNode {
  if (Array.isArray(node)) return node.map(expandComponents)
  if (!isValidElement<Record<string, unknown>>(node)) return node
  if (typeof node.type === 'function') {
    const rendered = (node.type as (props: Record<string, unknown>) => ReactNode)(node.props)
    return expandComponents(rendered)
  }
  const nextProps: Record<string, unknown> = { ...node.props }
  if (nextProps.render && isValidElement(nextProps.render)) {
    nextProps.render = expandComponents(nextProps.render)
  }
  if (nextProps.children !== undefined) {
    nextProps.children = expandComponents(nextProps.children as ReactNode)
  }
  return { ...node, props: nextProps } as unknown as ReactElement
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('shared HTML preview path policy', () => {
  it('allows HTML files in dot-prefixed project directories', () => {
    for (const rel of [
      'index.html',
      'about.htm',
      '.answers/page.html',
      './.answers/page.html',
      '.gemini/out/report.html',
      '.kettu/preview/index.htm',
      'site/.hidden/page.html',
    ]) {
      expect(isPreviewableHtmlPath(rel, 'darwin'), rel).toBe(true)
    }
    expect(isPreviewableHtmlPath('.answers\\page.html', 'win32')).toBe(true)
    expect(checkPreviewSegments(['.answers', 'assets', 'style.css'], 'darwin')).toEqual({
      ok: true,
      segments: ['.answers', 'assets', 'style.css'],
    })
  })

  it('rejects .git, sensitive secrets, hidden filenames, outside paths, and file:// URIs with specific reasons', () => {
    expect(checkPreviewRelativePath('.git/hooks/page.html', 'darwin')).toEqual({
      ok: false,
      reason: 'git',
    })
    expect(checkPreviewRelativePath('sub/.GIT/index.html', 'darwin')).toEqual({
      ok: false,
      reason: 'git',
    })
    expect(checkPreviewRelativePath('.git./page.html', 'win32')).toEqual({
      ok: false,
      reason: 'git',
    })
    expect(checkPreviewRelativePath('.env', 'darwin')).toEqual({
      ok: false,
      reason: 'sensitive',
    })
    expect(checkPreviewRelativePath('.env.local', 'darwin')).toEqual({
      ok: false,
      reason: 'sensitive',
    })
    expect(checkPreviewRelativePath('.env.html', 'darwin')).toEqual({
      ok: false,
      reason: 'sensitive',
    })
    expect(checkPreviewRelativePath('.env./page.html', 'win32')).toEqual({
      ok: false,
      reason: 'sensitive',
    })
    expect(checkPreviewRelativePath('.ssh/page.html', 'darwin')).toEqual({
      ok: false,
      reason: 'sensitive',
    })
    expect(checkPreviewRelativePath('.aws/page.html', 'darwin')).toEqual({
      ok: false,
      reason: 'sensitive',
    })
    expect(checkPreviewRelativePath('certs/server.key', 'darwin')).toEqual({
      ok: false,
      reason: 'sensitive',
    })
    expect(checkPreviewRelativePath('.hidden.html', 'darwin')).toEqual({
      ok: false,
      reason: 'hidden-file',
    })
    expect(checkPreviewRelativePath('.answers/.hidden.html', 'darwin')).toEqual({
      ok: false,
      reason: 'hidden-file',
    })
    expect(checkPreviewRelativePath('../outside/page.html', 'darwin')).toEqual({
      ok: false,
      reason: 'outside',
    })
    expect(checkPreviewRelativePath('/etc/index.html', 'darwin')).toEqual({
      ok: false,
      reason: 'outside',
    })
    expect(checkPreviewRelativePath('~/page.html', 'darwin')).toEqual({
      ok: false,
      reason: 'outside',
    })
    expect(checkPreviewRelativePath('C:\\Work\\page.html', 'win32')).toEqual({
      ok: false,
      reason: 'outside',
    })
    expect(checkPreviewRelativePath('\\\\server\\share\\page.html', 'win32')).toEqual({
      ok: false,
      reason: 'outside',
    })
    expect(checkPreviewRelativePath('file:///Users/dev/app/.answers/page.html', 'darwin')).toEqual({
      ok: false,
      reason: 'file-uri',
    })
    expect(checkPreviewRelativePath('page.html:stream', 'win32')).toEqual({
      ok: false,
      reason: 'invalid-path',
    })
    expect(checkPreviewRelativePath('.answers/', 'darwin')).toEqual({
      ok: false,
      reason: 'invalid-path',
    })

    for (const blocked of [
      '.git/hooks/page.html',
      'sub/.git/index.html',
      '.env.html',
      '.ssh/page.html',
      '.hidden.html',
      '../outside/page.html',
      '/etc/index.html',
      '~/page.html',
      'file:///Users/dev/app/.answers/page.html',
      'style.css',
    ]) {
      expect(isPreviewableHtmlPath(blocked, 'darwin'), blocked).toBe(false)
    }
  })
})

describe('renderer HTML preview eligibility for dot-directory links', () => {
  it('parses dot-directory HTML references inside the project and rejects outside file:// URIs', () => {
    expect(parseFileRef('.answers/page.html', LOCAL_PROJECT, true)).toMatchObject({
      path: '.answers/page.html',
      line: null,
      absolute: false,
    })
    expect(parseFileRef('./.answers/page.html', LOCAL_PROJECT, true)).toMatchObject({
      path: '.answers/page.html',
      line: null,
      absolute: false,
    })
    expect(
      parseFileRef('file:///Users/dev/app/.answers/page.html', LOCAL_PROJECT, true),
    ).toMatchObject({
      path: '.answers/page.html',
      line: null,
      absolute: true,
    })
    expect(parseFileRef('file:///C:/Work/App/.answers/page.html', WIN_PROJECT, true)).toMatchObject(
      {
        path: '.answers/page.html',
        line: null,
        absolute: true,
      },
    )
    expect(parseFileRef('file:///etc/passwd', LOCAL_PROJECT, true)).toBeNull()
    expect(parseFileRef('file:///Users/other/page.html', LOCAL_PROJECT, true)).toBeNull()
  })

  it('recognizes links inside gitignored dot directories through useFileRef', async () => {
    vi.resetModules()
    vi.doMock('react', async (importOriginal) => {
      const actual = await importOriginal<typeof import('react')>()
      return {
        ...actual,
        useContext: () => LOCAL_PROJECT,
      }
    })
    vi.doMock('@renderer/stores/files', () => ({
      agentFolderKey: vi.fn(),
      ensureAgentFolder: vi.fn(),
      useFilesStore: (
        selector: (state: {
          byProject: Record<
            string,
            { known: Set<string>; ignored: string[]; ignoredFolders: string[] }
          >
        }) => unknown,
      ) =>
        selector({
          byProject: {
            [LOCAL_PROJECT]: {
              known: new Set(['index.html']),
              ignored: ['.kettu/report.html'],
              ignoredFolders: ['.answers'],
            },
          },
        }),
    }))

    const { useFileRef } = await import('./file-refs')
    expect(useFileRef('.answers/page.html', true)).toEqual({
      path: '.answers/page.html',
      line: null,
      projectPath: LOCAL_PROJECT,
    })
    expect(useFileRef('.kettu/report.html', true)).toEqual({
      path: '.kettu/report.html',
      line: null,
      projectPath: LOCAL_PROJECT,
    })
    expect(useFileRef('.missing/page.html', true)).toBeNull()
    expect(useFileRef('.answers/page.html', false)).toBeNull()
  })

  it('renders the Preview action on FileLink for dot-directory HTML files and hides it for .git or hidden filenames', async () => {
    vi.resetModules()
    const hostAtMock = vi.fn(async () => 'http://127.0.0.1:4321/tok/.answers/page.html')
    const newTabMock = vi.fn(async () => true)
    const navigateMock = vi.fn(async () => {})
    const openMock = vi.fn()

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        open: openMock,
        matchMedia: () => ({
          matches: false,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }),
        kettu: {
          platform: 'darwin',
          client: 'desktop',
          hostPlatform: () => 'darwin',
          browser: {
            newTab: newTabMock,
            navigate: navigateMock,
          },
          shell: {
            showDataFolder: vi.fn(async () => {}),
            showItem: vi.fn(async () => {}),
            openFile: vi.fn(async () => {}),
          },
        },
      },
    })

    vi.doMock(
      '@hugeicons/core-free-icons',
      () =>
        new Proxy(
          {},
          {
            get: (_target, prop) =>
              prop === '__esModule' ? true : prop === 'then' ? undefined : prop,
            has: (_target, prop) => prop !== 'then',
          },
        ),
    )
    vi.doMock('@hugeicons/react', () => ({ HugeiconsIcon: () => null }))
    vi.doMock('react-i18next', () => ({
      useTranslation: () => ({
        t: (key: string) => {
          if (key === 'htmlPreview.preview') return enFiles.htmlPreview.preview
          if (key === 'htmlPreview.inKettu') return enFiles.htmlPreview.inKettu
          if (key === 'htmlPreview.inDefault') return enFiles.htmlPreview.inDefault
          if (key === 'htmlPreview.openFile') return enFiles.htmlPreview.openFile
          return key
        },
      }),
    }))
    vi.doMock('@renderer/hooks/use-no-hover', () => ({ useNoHover: () => false }))
    vi.doMock('@renderer/hooks/use-dark', () => ({ useDark: () => false }))
    vi.doMock('@renderer/components/ui/hover-card', () => ({
      HoverCard: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
      HoverCardTrigger: ({ render, children }: { render?: ReactElement; children?: ReactNode }) =>
        render
          ? createElement(render.type, render.props, children)
          : createElement('span', null, children),
      HoverCardContent: ({ children }: { children?: ReactNode }) =>
        createElement('div', null, children),
    }))
    vi.doMock('@renderer/components/ui/context-menu', () => ({
      ContextMenu: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
      ContextMenuTrigger: ({
        render,
        children,
      }: {
        render?: ReactElement
        children?: ReactNode
      }) =>
        render
          ? createElement(render.type, render.props, children)
          : createElement('span', null, children),
      ContextMenuContent: ({ children }: { children?: ReactNode }) =>
        createElement('div', { 'data-mock': 'menu-content' }, children),
      ContextMenuItem: ({ onClick, children }: { onClick?: () => void; children?: ReactNode }) =>
        createElement('button', { type: 'button', 'data-mock': 'menu-item', onClick }, children),
      ContextMenuSeparator: () => createElement('hr'),
    }))
    vi.doMock('@renderer/components/ui/tooltip', () => ({
      Tooltip: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
      TooltipTrigger: ({ render, children }: { render?: ReactElement; children?: ReactNode }) =>
        render
          ? createElement(render.type, render.props, children)
          : createElement('span', null, children),
      TooltipContent: ({ children }: { children?: ReactNode }) =>
        createElement('span', null, children),
    }))
    vi.doMock('@renderer/components/ui/toast', () => ({ toast: vi.fn() }))
    vi.doMock('@renderer/features/shell/open-surfaces', () => ({ revealSurface: vi.fn() }))
    vi.doMock('@renderer/lib/host', () => ({
      hostAt: hostAtMock,
      errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
    }))
    vi.doMock('@renderer/stores/browser', () => ({
      useBrowserStore: { getState: () => ({ bySession: {} }) },
    }))
    vi.doMock('@renderer/stores/sessions', () => ({
      useSessionsStore: (
        selector: (state: { byId: Record<string, { archivedAt: number | null }> }) => unknown,
      ) => selector({ byId: { 'sess-1': { archivedAt: null } } }),
    }))
    vi.doMock('@renderer/stores/view', () => ({ toggleSidePane: vi.fn() }))
    vi.doMock('@renderer/features/session/media/grants', () => ({
      SessionIdContext: { _currentValue: 'sess-1' },
    }))
    vi.doMock('react', async (importOriginal) => {
      const actual = await importOriginal<typeof import('react')>()
      return {
        ...actual,
        useContext: () => 'sess-1',
        useEffect: () => {},
        useLayoutEffect: () => {},
        useMemo: <T>(factory: () => T) => factory(),
        useRef: <T>(initial: T) => ({ current: initial }),
        useState: <T>(initial: T | (() => T)) => [
          typeof initial === 'function' ? (initial as () => T)() : initial,
          vi.fn(),
        ],
      }
    })
    vi.doMock('@renderer/features/session/markdown/web-link', () => ({ BrowserIcon: () => null }))
    vi.doMock('@renderer/stores/files', () => ({
      openFile: vi.fn(),
      closeRemoved: vi.fn(),
      followMoves: vi.fn(),
      loadFiles: vi.fn(),
      useFilesStore: { getState: () => ({ clipboard: null }), setState: vi.fn() },
    }))
    vi.doMock('@renderer/stores/site-icons', () => ({
      loadSiteIcons: vi.fn(),
      useDefaultBrowser: () => ({ name: 'Safari', icon: null }),
    }))
    vi.doMock('./file-type-icon', () => ({ FileTypeIcon: () => null }))
    vi.doMock('@renderer/lib/i18n', () => ({
      i18n: { t: (key: string) => key },
    }))

    const { FileLink } = await import('./file-link')

    const allowedTree = expandComponents(
      createElement(FileLink, {
        file: { projectPath: LOCAL_PROJECT, path: '.answers/page.html', line: null },
      }),
    )
    const allowedPreviewBtn = collectElements(allowedTree).find(
      (el) => el.props['aria-label'] === enFiles.htmlPreview.inKettu,
    )
    expect(allowedPreviewBtn).toBeDefined()
    ;(allowedPreviewBtn!.props.onClick as () => void)()
    await Promise.resolve()
    await Promise.resolve()
    expect(hostAtMock).toHaveBeenCalledWith(null, 'files.preview', {
      sessionId: 'sess-1',
      path: '.answers/page.html',
    })

    for (const blockedPath of ['.git/hooks/page.html', '.env.html', '.hidden.html']) {
      const blockedTree = expandComponents(
        createElement(FileLink, {
          file: { projectPath: LOCAL_PROJECT, path: blockedPath, line: null },
        }),
      )
      const blockedBtn = collectElements(blockedTree).find(
        (el) => el.props['aria-label'] === enFiles.htmlPreview.inKettu,
      )
      expect(blockedBtn, blockedPath).toBeUndefined()
    }
  })
})
