import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateLocalUploadFiles } from './upload'
import { BrowserTools } from './tools'
import type { CdpMessageListener, CdpTarget } from './transport'
import type { BrowserViews } from './views'

vi.mock('electron', () => ({
  BrowserWindow: class {},
  WebContentsView: class {},
  app: { isPackaged: false, getPath: () => '/tmp' },
  session: {},
  shell: {},
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))

interface FakeInputElement {
  tag: string
  type?: string
  multiple?: boolean
  disabled?: boolean
  viaLabel?: boolean
  backendNodeId: number
  objectId: string
  selector?: string
}

class FakeBuiltinTarget implements CdpTarget {
  url: string
  title: string
  readonly sent: Array<{ method: string; params: Record<string, unknown> }> = []
  private readonly listeners = new Set<CdpMessageListener>()
  elements = new Map<number, FakeInputElement>()
  selectorMap = new Map<string, FakeInputElement>()
  axNodes: Array<Record<string, unknown>> = []

  constructor(url = 'https://upload.example.com/chat', title = 'Upload Test') {
    this.url = url
    this.title = title
  }

  getURL(): string {
    return this.url
  }

  getTitle(): string {
    return this.title
  }

  isDestroyed(): boolean {
    return false
  }

  isCrashed(): boolean {
    return false
  }

  onMessage(listener: CdpMessageListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async sendCommand<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.sent.push({ method, params })
    switch (method) {
      case 'Page.getFrameTree':
        return { frameTree: { frame: { id: 'f1', loaderId: 'l1', url: this.url } } } as T
      case 'Accessibility.getFullAXTree':
        return {
          nodes: [
            {
              nodeId: 'root',
              role: { value: 'RootWebArea' },
              name: { value: this.title },
              childIds: this.axNodes.map((n) => String(n.nodeId)),
            },
            ...this.axNodes,
          ],
        } as T
      case 'DOM.resolveNode': {
        const backend = Number(params.backendNodeId)
        const el = this.elements.get(backend)
        return { object: el ? { objectId: el.objectId } : {} } as T
      }
      case 'DOM.describeNode': {
        const objectId = String(params.objectId ?? '')
        const el =
          [...this.elements.values(), ...this.selectorMap.values()].find(
            (item) => item.objectId === objectId,
          ) ?? null
        return { node: el ? { backendNodeId: el.backendNodeId } : {} } as T
      }
      case 'Runtime.evaluate': {
        const expr = String(params.expression ?? '')
        const match = /const sel = (".*?");/.exec(expr)
        if (match) {
          const sel = JSON.parse(match[1]!) as string
          if (sel.includes('[[[')) {
            return { result: { type: 'string', value: 'INVALID_SELECTOR:invalid syntax' } } as T
          }
          const hit = this.selectorMap.get(sel)
          if (!hit) return { result: { type: 'string', value: 'NOT_FOUND' } } as T
          return { result: { type: 'object', subtype: 'node', objectId: hit.objectId } } as T
        }
        return { result: { value: '' } } as T
      }
      case 'Runtime.callFunctionOn': {
        const objectId = String(params.objectId ?? '')
        const fn = String(params.functionDeclaration ?? '')
        const el =
          [...this.elements.values(), ...this.selectorMap.values()].find(
            (item) => item.objectId === objectId,
          ) ?? null
        if (fn.includes('getBoundingClientRect')) {
          return { result: { value: null } } as T
        }
        if (fn.includes('return this.control')) {
          return { result: { objectId: el ? `${el.objectId}-control` : undefined } } as T
        }
        if (!el) return { result: { value: { ok: false, tag: 'div', type: '' } } } as T
        if (el.tag !== 'input' || el.type !== 'file') {
          return { result: { value: { ok: false, tag: el.tag, type: el.type ?? '' } } } as T
        }
        return {
          result: {
            value: {
              ok: true,
              viaLabel: Boolean(el.viaLabel),
              multiple: Boolean(el.multiple),
              disabled: Boolean(el.disabled),
            },
          },
        } as T
      }
      case 'DOM.setFileInputFiles':
        return {} as T
      default:
        return {} as T
    }
  }
}

function makeBuiltinHarness(target: FakeBuiltinTarget) {
  const tabId = 'tab-1'
  const views = {
    hasWindow: () => true,
    isReadOnly: () => false,
    agentTab: () => tabId,
    tabContents: (id: string) => (id === tabId ? target : null),
    setDriving: vi.fn(),
    setProject: vi.fn(),
    setOriginWait: vi.fn(),
    userTabFor: () => null,
    allowTab: vi.fn(),
    readyAgentTab: vi.fn(async () => {}),
    pointScale: async () => 1,
    unpinch: () => null,
    steady: async <T>(_id: string, fn: () => Promise<T>) => fn(),
  } as unknown as BrowserViews

  const tools = new BrowserTools({
    views,
    controlChanged: vi.fn(),
    opened: vi.fn(),
    log: vi.fn(),
  })
  tools.watch(tabId, target)
  return { tools, views, tabId }
}

describe('validateLocalUploadFiles', () => {
  const dirs: string[] = []

  afterEach(async () => {
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true })
    }
  })

  it('validates existing files (including Chinese & spaces), resolves symlinks via realpath, and deduplicates', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-upload-'))
    dirs.push(dir)
    const docPath = path.join(dir, '测试 报告 2026.docx')
    await writeFile(docPath, Buffer.from('PK\x03\x04hello-docx'))
    const linkPath = path.join(dir, 'alias.docx')
    await symlink(docPath, linkPath)

    const result = await validateLocalUploadFiles(['测试 报告 2026.docx', linkPath], {
      baseDir: dir,
    })
    expect(result).toHaveLength(1)
    expect(result[0]!.name).toBe('测试 报告 2026.docx')
    expect(result[0]!.size).toBe(Buffer.byteLength('PK\x03\x04hello-docx'))
    // 符号链接应解析为真实路径，防止审批卡展示欺骗性路径。
    expect(result[0]!.path).toContain('测试 报告 2026.docx')
    expect(result[0]!.path).not.toContain('alias.docx')
  })

  it('rejects missing files, directories, unreadable files, control chars, and device paths', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-upload-err-'))
    dirs.push(dir)

    await expect(validateLocalUploadFiles([path.join(dir, 'missing.pdf')])).rejects.toMatchObject({
      code: 'invalid',
      message: expect.stringContaining('does not exist'),
    })

    await expect(validateLocalUploadFiles([dir])).rejects.toMatchObject({
      code: 'invalid',
      message: expect.stringContaining('directory'),
    })

    await expect(validateLocalUploadFiles(['/tmp/bad\0file.txt'])).rejects.toMatchObject({
      code: 'invalid',
      message: expect.stringContaining('control characters'),
    })

    await expect(validateLocalUploadFiles(['\\\\.\\CON'])).rejects.toMatchObject({
      code: 'not_allowed',
      message: expect.stringContaining('Device or namespace path'),
    })

    await expect(
      validateLocalUploadFiles(['relative/a.txt'], { baseDir: '' }),
    ).rejects.toMatchObject({
      code: 'invalid',
      message: expect.stringContaining('working directory'),
    })

    // 模拟不可读权限错误（兼容 root 容器环境）。
    await expect(
      validateLocalUploadFiles(['/secret/key.pem'], {
        fs: {
          stat: async () => ({ isFile: () => true, isDirectory: () => false, size: 128 }),
          realpath: async (p) => p,
          access: async () => {
            const err = Object.assign(new Error('EACCES'), { code: 'EACCES' })
            throw err
          },
        },
      }),
    ).rejects.toMatchObject({
      code: 'not_allowed',
      message: expect.stringContaining('No read permission'),
    })

    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      const secret = path.join(dir, 'unreadable.txt')
      await writeFile(secret, 'top-secret')
      await chmod(secret, 0o000)
      try {
        await expect(validateLocalUploadFiles([secret])).rejects.toMatchObject({
          code: 'not_allowed',
          message: expect.stringContaining('No read permission'),
        })
      } finally {
        await chmod(secret, 0o600)
      }
    }
  })
})

describe('BrowserTools + BrowserCdp browser_upload_file (built-in browser)', () => {
  const dirs: string[] = []

  afterEach(async () => {
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true })
    }
  })

  it('requires single-use approval then injects local files via DOM.setFileInputFiles by ref and hidden selector', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-upload-cdp-'))
    dirs.push(dir)
    const fileA = path.join(dir, '方案 文档.pdf')
    const fileB = path.join(dir, 'diagram.png')
    await writeFile(fileA, Buffer.from('%PDF-1.7 sample'))
    await writeFile(fileB, Buffer.from('\x89PNG\r\n\x1a\npng-data'))

    const target = new FakeBuiltinTarget('https://gemini.google.com/app', 'Gemini')
    const refInput: FakeInputElement = {
      tag: 'input',
      type: 'file',
      multiple: true,
      backendNodeId: 101,
      objectId: 'obj-101',
    }
    const hiddenInput: FakeInputElement = {
      tag: 'input',
      type: 'file',
      multiple: false,
      backendNodeId: 202,
      objectId: 'obj-202',
    }
    target.elements.set(101, refInput)
    target.selectorMap.set('input[type="file"]#hidden-upload', hiddenInput)
    target.axNodes = [
      {
        nodeId: 'btn-1',
        parentId: 'root',
        role: { value: 'button' },
        name: { value: 'Upload files' },
        backendDOMNodeId: 101,
      },
    ]

    const { tools } = makeBuiltinHarness(target)
    // 先取一次快照以建立 e1 -> backendDOMNodeId 101 映射。
    const snap = await tools.call(1, 's1', 'browser_snapshot', {})
    expect('result' in snap).toBe(true)

    // 1. 首次按 ref 传多文件：未带 allowUpload 时返回 needs_allow 及完整目标域名/URL/文件大小清单，且不触发 DOM.setFileInputFiles。
    const first = await tools.call(2, 's1', 'browser_upload_file', {
      ref: 'e1',
      element: 'Upload files',
      paths: [fileA, fileB],
    })
    expect('error' in first).toBe(true)
    if (!('error' in first)) return
    expect(first.error.code).toBe('needs_allow')
    expect(first.error.upload).toMatchObject({
      site: 'gemini.google.com',
      url: 'https://gemini.google.com/app',
      files: [
        { name: '方案 文档.pdf', size: Buffer.byteLength('%PDF-1.7 sample') },
        { name: 'diagram.png', size: Buffer.byteLength('\x89PNG\r\n\x1a\npng-data') },
      ],
    })
    expect(target.sent.some((cmd) => cmd.method === 'DOM.setFileInputFiles')).toBe(false)

    // 2. 携带审批令牌重试：经 DOM.setFileInputFiles 注入真实路径并返回快照与文件清单。
    const token = first.error.upload!.id
    const uploaded = await tools.call(
      3,
      's1',
      'browser_upload_file',
      { ref: 'e1', element: 'Upload files', paths: [fileA, fileB] },
      '',
      undefined,
      undefined,
      { allowUpload: token },
    )
    expect('result' in uploaded).toBe(true)
    if (!('result' in uploaded)) return
    expect(uploaded.result.value).toMatchObject({
      url: 'https://gemini.google.com/app',
      files: [
        { name: '方案 文档.pdf', size: Buffer.byteLength('%PDF-1.7 sample') },
        { name: 'diagram.png', size: Buffer.byteLength('\x89PNG\r\n\x1a\npng-data') },
      ],
    })
    const setCall = target.sent.find((cmd) => cmd.method === 'DOM.setFileInputFiles')
    expect(setCall?.params).toEqual({
      backendNodeId: 101,
      files: first.error.upload!.files.map((f) => f.path),
    })

    // 3. 令牌单次有效：重放旧令牌必须被拒绝。
    const replay = await tools.call(
      4,
      's1',
      'browser_upload_file',
      { ref: 'e1', paths: [fileA, fileB] },
      '',
      undefined,
      undefined,
      { allowUpload: token },
    )
    expect('error' in replay && replay.error.code).toBe('not_allowed')

    // 4. 隐藏 <input type="file"> 通过 CSS selector 定位与上传（不依赖快照 ref）。
    const hiddenNeed = await tools.call(5, 's1', 'browser_upload_file', {
      selector: 'input[type="file"]#hidden-upload',
      paths: [fileA],
    })
    expect('error' in hiddenNeed && hiddenNeed.error.code).toBe('needs_allow')
    if (!('error' in hiddenNeed) || !hiddenNeed.error.upload) return
    const hiddenOk = await tools.call(
      6,
      's1',
      'browser_upload_file',
      { selector: 'input[type="file"]#hidden-upload', paths: [fileA] },
      '',
      undefined,
      undefined,
      { allowUpload: hiddenNeed.error.upload.id },
    )
    expect('result' in hiddenOk).toBe(true)
    const setCalls = target.sent.filter((cmd) => cmd.method === 'DOM.setFileInputFiles')
    expect(setCalls.at(-1)?.params).toEqual({
      backendNodeId: 202,
      files: [hiddenNeed.error.upload.files[0]!.path],
    })
  })

  it('rejects non-multiple multi-file, non-file inputs, invalid selectors, missing elements, and cross-origin drift', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kettu-upload-guard-'))
    dirs.push(dir)
    const fileA = path.join(dir, 'a.txt')
    const fileB = path.join(dir, 'b.txt')
    await writeFile(fileA, 'aaa')
    await writeFile(fileB, 'bbb')

    const target = new FakeBuiltinTarget('https://safe.example.com/form', 'Form')
    target.selectorMap.set('input.single', {
      tag: 'input',
      type: 'file',
      multiple: false,
      backendNodeId: 301,
      objectId: 'obj-301',
    })
    target.selectorMap.set('input.text', {
      tag: 'input',
      type: 'text',
      backendNodeId: 302,
      objectId: 'obj-302',
    })
    target.selectorMap.set('input.disabled', {
      tag: 'input',
      type: 'file',
      disabled: true,
      backendNodeId: 303,
      objectId: 'obj-303',
    })

    const { tools } = makeBuiltinHarness(target)

    // 单文件控件拒收多文件（审批前即拦截）。
    const multiErr = await tools.call(1, 's2', 'browser_upload_file', {
      selector: 'input.single',
      paths: [fileA, fileB],
    })
    expect('error' in multiErr && multiErr.error.code).toBe('invalid')
    if ('error' in multiErr) expect(multiErr.error.message).toContain('multiple')

    // 非 file input 拒收。
    const wrongTag = await tools.call(2, 's2', 'browser_upload_file', {
      selector: 'input.text',
      paths: [fileA],
    })
    expect('error' in wrongTag && wrongTag.error.code).toBe('invalid')
    if ('error' in wrongTag) expect(wrongTag.error.message).toContain('input type="text"')

    // 禁用控件拒收。
    const disabledErr = await tools.call(3, 's2', 'browser_upload_file', {
      selector: 'input.disabled',
      paths: [fileA],
    })
    expect('error' in disabledErr && disabledErr.error.code).toBe('invalid')
    if ('error' in disabledErr) expect(disabledErr.error.message).toContain('disabled')

    // 非法 CSS 选择器与未命中元素。
    const badSelector = await tools.call(4, 's2', 'browser_upload_file', {
      selector: '[[[bad',
      paths: [fileA],
    })
    expect('error' in badSelector && badSelector.error.code).toBe('invalid')
    if ('error' in badSelector) expect(badSelector.error.message).toContain('Invalid CSS selector')

    const missingEl = await tools.call(5, 's2', 'browser_upload_file', {
      selector: '#not-found',
      paths: [fileA],
    })
    expect('error' in missingEl && missingEl.error.code).toBe('invalid')
    if ('error' in missingEl) expect(missingEl.error.message).toContain('No element matched')

    // 审批期间页面发生跨站跳转（origin 漂移）：即使携带合法令牌也必须阻断注入。
    const needAllow = await tools.call(6, 's2', 'browser_upload_file', {
      selector: 'input.single',
      paths: [fileA],
    })
    expect('error' in needAllow && needAllow.error.code).toBe('needs_allow')
    if (!('error' in needAllow) || !needAllow.error.upload) return
    target.url = 'https://evil.example.org/phish'
    const drifted = await tools.call(
      7,
      's2',
      'browser_upload_file',
      { selector: 'input.single', paths: [fileA] },
      '',
      undefined,
      undefined,
      { allowUpload: needAllow.error.upload.id },
    )
    expect('error' in drifted && drifted.error.code).toBe('not_allowed')
    if ('error' in drifted) expect(drifted.error.message).toContain('different site')
    expect(target.sent.some((cmd) => cmd.method === 'DOM.setFileInputFiles')).toBe(false)
  })
})
