import { describe, expect, it, vi } from 'vitest'
import type { BrowserCallAnswer, BrowserCallRequest } from '@shared/browser'
import { CONTROL_WAIT_MS, type SurfaceAccessAnswer } from '@shared/control'
import {
  ACTION_TIMEOUT_MS,
  BROWSER_TOOLS,
  BrowserTools,
  timeoutFor,
  WAIT_EXTRA_MS,
  type BrowserToolDeps as BrowserToolsDeps,
} from './browser-tools'

function tools() {
  const call = vi.fn(async (request: BrowserCallRequest) => ({
    result: { text: 'ok', value: { args: request.args } },
  }))
  const service = new BrowserTools({
    call,
    pageOf: (sessionId) => sessionId,
    projectOf: () => '/project',
  })
  return { service, call }
}

const caller = { sessionId: 's1', project: '/project' }

describe('browser_navigate forward_ports arguments', () => {
  it('accepts and deduplicates valid forward_ports for local dev server URLs', async () => {
    const { service, call } = tools()
    const result = await service.call(caller, 'browser_navigate', {
      url: 'http://localhost:3100/',
      forward_ports: [8080, 8080, 9000],
    })
    expect(result.isError).toBeUndefined()
    expect(call).toHaveBeenCalledOnce()
    expect(call.mock.calls[0][0]).toMatchObject({
      tool: 'browser_navigate',
      args: { url: 'http://localhost:3100/', forward_ports: [8080, 9000] },
    })
  })

  it.each([
    { url: 'https://example.com/', forward_ports: [] },
    { url: 'https://example.com/', forward_ports: null },
    { url: 'http://localhost:3100/', forward_ports: [] },
    { url: 'http://localhost:3100/', forward_ports: null },
  ])('treats empty or null forward_ports as omitted for %j', async (input) => {
    const { service, call } = tools()
    const result = await service.call(caller, 'browser_navigate', input)
    expect(result.isError).toBeUndefined()
    expect(call).toHaveBeenCalledOnce()
    expect(call.mock.calls[0][0]).toMatchObject({
      tool: 'browser_navigate',
      args: { url: input.url },
    })
    expect('forward_ports' in call.mock.calls[0][0].args).toBe(false)
  })

  it.each([
    [{ url: 'https://example.com/', forward_ports: [8080] }, /local dev server URL/],
    [
      { url: 'http://localhost:3100/', forward_ports: [1, 2, 3, 4, 5, 6, 7, 8, 9] },
      /1 to 8 TCP ports/,
    ],
    [{ url: 'http://localhost:3100/', forward_ports: '8080' }, /1 to 8 TCP ports/],
    [{ url: 'http://localhost:3100/', forward_ports: 8080 }, /1 to 8 TCP ports/],
    [{ url: 'http://localhost:3100/', forward_ports: {} }, /1 to 8 TCP ports/],
    [{ url: 'http://localhost:3100/', forward_ports: [0] }, /1 to 65535/],
    [{ url: 'http://localhost:3100/', forward_ports: [65536] }, /1 to 65535/],
    [{ url: 'http://localhost:3100/', forward_ports: [8080.5] }, /1 to 65535/],
    [{ url: 'http://localhost:3100/', forward_ports: ['8080'] }, /1 to 65535/],
  ])('refuses %j before main sees it', async (input, message) => {
    const { service, call } = tools()
    const result = await service.call(caller, 'browser_navigate', input)
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toMatchObject({ code: 'invalid' })
    expect(String((result.content[0] as { text: string }).text)).toMatch(message)
    expect(call).not.toHaveBeenCalled()
  })
})

describe('browser_tabs arguments', () => {
  it('is offered with its actions', () => {
    const tool = BROWSER_TOOLS.find((t) => t.name === 'browser_tabs')
    expect(tool?.inputSchema.required).toEqual(['action'])
  })

  it.each([
    [{ action: 'list' }],
    [{ action: 'new' }],
    [{ action: 'select', index: 2 }],
    [{ action: 'close' }],
    [{ action: 'close', index: 0 }],
  ])('forwards %j to main as given', async (input) => {
    const { service, call } = tools()
    const result = await service.call(caller, 'browser_tabs', input)
    expect(result.isError).toBeUndefined()
    expect(call).toHaveBeenCalledOnce()
    expect(call.mock.calls[0][0]).toMatchObject({
      sessionId: 's1',
      tool: 'browser_tabs',
      args: input,
    })
  })

  it.each([
    [{ action: 'list', index: 0 }, { action: 'list' }],
    [{ action: 'list', index: null }, { action: 'list' }],
    [{ action: 'new', index: 0 }, { action: 'new' }],
    [{ action: 'new', index: null }, { action: 'new' }],
    [{ action: 'close', index: null }, { action: 'close' }],
  ])('ignores omitted or irrelevant index for %j and forwards %j', async (input, args) => {
    const { service, call } = tools()
    const result = await service.call(caller, 'browser_tabs', input)
    expect(result.isError).toBeUndefined()
    expect(call).toHaveBeenCalledOnce()
    expect(call.mock.calls[0][0]).toMatchObject({
      sessionId: 's1',
      tool: 'browser_tabs',
      args,
    })
    expect('index' in call.mock.calls[0][0].args).toBe(false)
  })

  it.each([
    [{}, /action must be/],
    [{ action: 'open' }, /action must be/],
    [{ action: 'select' }, /index is needed/],
    [{ action: 'select', index: null }, /index is needed/],
    [{ action: 'select', index: -1 }, /whole number/],
    [{ action: 'select', index: 1.5 }, /whole number/],
    [{ action: 'select', index: '1' }, /whole number/],
    [{ action: 'close', index: -1 }, /whole number/],
    [{ action: 'close', index: 50 }, /whole number/],
    [{ action: 'close', index: '0' }, /whole number/],
    [{ action: 'new', url: 'https://example.com/' }, /Unknown argument url/],
  ])('refuses %j before main sees it', async (input, message) => {
    const { service, call } = tools()
    const result = await service.call(caller, 'browser_tabs', input)
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toMatchObject({ code: 'invalid' })
    expect(String((result.content[0] as { text: string }).text)).toMatch(message)
    expect(call).not.toHaveBeenCalled()
  })
})

describe('browser_resize arguments', () => {
  it.each([
    [{ size: 'desktop' }, { size: 'desktop' }],
    [{ size: 'tablet' }, { size: 'tablet' }],
    [{ size: 'phone' }, { size: 'phone' }],
    [
      { width: 1440, height: 900 },
      { width: 1440, height: 900 },
    ],
    [
      { width: 320, height: 2560 },
      { width: 320, height: 2560 },
    ],
    [{ size: 'phone', width: null, height: null }, { size: 'phone' }],
    [
      { size: null, width: 1440, height: 900 },
      { width: 1440, height: 900 },
    ],
  ])('forwards %j to main as %j', async (input, args) => {
    const { service, call } = tools()
    const result = await service.call(caller, 'browser_resize', input)
    expect(result.isError).toBeUndefined()
    expect(call.mock.calls[0][0]).toMatchObject({ tool: 'browser_resize', args })
  })

  it.each([
    [{}, /Give size/],
    [{ size: null, width: null, height: null }, /Give size/],
    [{ size: 'watch' }, /desktop, tablet or phone/],
    [{ size: 'phone', width: 390 }, /not both/],
    [{ size: 'phone', width: 390, height: null }, /not both/],
    [{ width: 1440 }, /width and height must both/],
    [{ width: 319, height: 800 }, /320 to 2560/],
    [{ width: 1280, height: 2561 }, /320 to 2560/],
    [{ width: 1280.5, height: 800 }, /whole numbers/],
    [{ width: '1280', height: '800' }, /whole numbers/],
    [{ size: 'phone', mobile: true }, /Unknown argument mobile/],
  ])('refuses %j before main sees it', async (input, message) => {
    const { service, call } = tools()
    const result = await service.call(caller, 'browser_resize', input)
    expect(result.structuredContent).toMatchObject({ code: 'invalid' })
    expect(String((result.content[0] as { text: string }).text)).toMatch(message)
    expect(call).not.toHaveBeenCalled()
  })
})

describe('strict-schema null optional arguments across browser tools', () => {
  it.each([
    ['browser_click', { ref: 'e1', element: null, double: null, button: null }, { ref: 'e1' }],
    [
      'browser_type',
      { ref: 'e2', text: 'hello', element: null, submit: null, slowly: null },
      { ref: 'e2', text: 'hello' },
    ],
    ['browser_scroll', { direction: 'down', ref: null, amount: null }, { direction: 'down' }],
    [
      'browser_select_option',
      { ref: 'e3', values: ['opt'], element: null },
      { ref: 'e3', values: ['opt'] },
    ],
    ['browser_take_screenshot', { ref: null, full_page: null }, {}],
    ['browser_wait_for', { text: 'Ready', text_gone: null, time: null }, { text: 'Ready' }],
    ['browser_wait_for', { text: null, text_gone: null, time: 2 }, { time: 2 }],
    ['browser_console_messages', { since_navigation: null }, {}],
    ['browser_network_requests', { since_navigation: null }, {}],
    ['browser_evaluate', { function: '() => 1', ref: null }, { function: '() => 1' }],
  ] as const)('omits null optional fields on %s', async (tool, input, expected) => {
    const { service, call } = tools()
    const result = await service.call(caller, tool, input)
    expect(result.isError).toBeUndefined()
    expect(call).toHaveBeenCalledOnce()
    expect(call.mock.calls[0][0]).toMatchObject({ tool, args: expected })
    expect(Object.keys(call.mock.calls[0][0].args).sort()).toEqual(Object.keys(expected).sort())
  })

  it.each([
    ['browser_navigate', { url: null }, /url is needed/],
    ['browser_click', { ref: null }, /ref is needed/],
    ['browser_type', { ref: 'e1', text: null }, /text is needed/],
    ['browser_press_key', { key: null }, /key is needed/],
    ['browser_scroll', { direction: null }, /direction must be/],
    [
      'browser_wait_for',
      { text: null, text_gone: null, time: null },
      /Give text, text_gone or time/,
    ],
    ['browser_evaluate', { function: null }, /function is needed/],
    ['browser_ask_user', { step: 'other', reason: null }, /reason is needed/],
  ] as const)('still rejects missing/null required fields on %s', async (tool, input, message) => {
    const { service, call } = tools()
    const result = await service.call(caller, tool, input)
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toMatchObject({ code: 'invalid' })
    expect(String((result.content[0] as { text: string }).text)).toMatch(message)
    expect(call).not.toHaveBeenCalled()
  })
})

describe('an agent using a tab the user opened', () => {
  /** Main says the call needs the user's tab "t2" until a call brings the allow for it. */
  function userTab(access: Partial<NonNullable<BrowserToolsDeps['access']>> = {}) {
    const call = vi.fn(async (request: BrowserCallRequest): Promise<BrowserCallAnswer> => {
      if (request.allowTab !== 't2') {
        return {
          error: { code: 'needs_allow', message: 'theirs', tab: { id: 't2', title: 'Mail' } },
        }
      }
      return { result: { text: 'ok', value: { url: 'https://mail.example/' } } }
    })
    const ask = vi.fn(async (): Promise<SurfaceAccessAnswer> => 'allow')
    const used = vi.fn()
    const service = new BrowserTools({
      call,
      pageOf: (sessionId) => sessionId,
      projectOf: () => '/project',
      access: { fullAccess: () => false, ask, used, shared: () => false, ...access },
    })
    const snapshot = () => service.call(caller, 'browser_snapshot', {})
    return { service, call, ask, used, snapshot }
  }

  it('asks the user, then sends the call again with the tab they allowed', async () => {
    const { call, ask, snapshot } = userTab()
    const result = await snapshot()
    expect(ask).toHaveBeenCalledWith('s1', { id: 't2', title: 'Mail' })
    expect(call.mock.calls.map(([request]) => request.allowTab)).toEqual([undefined, 't2'])
    expect(result.isError).toBeUndefined()
  })

  it('leaves the tab alone when the user denies it', async () => {
    const { call, snapshot } = userTab({ ask: async () => 'deny' })
    const result = await snapshot()
    expect(result.structuredContent).toMatchObject({ code: 'not_allowed' })
    expect(call).toHaveBeenCalledOnce()
  })

  it('asks nothing in full access or for a tab the user referenced', async () => {
    const full = userTab({ fullAccess: () => true })
    await full.snapshot()
    expect(full.ask).not.toHaveBeenCalled()
    expect(full.used).toHaveBeenCalledWith('s1', 'Mail')
    const shared = userTab({ shared: () => true })
    await shared.snapshot()
    expect(shared.ask).not.toHaveBeenCalled()
    expect(shared.call.mock.calls.at(-1)?.[0].allowTab).toBe('t2')
  })

  it('takes an allow given while no call waited to the next call, once', async () => {
    vi.useFakeTimers()
    try {
      let answer: (value: SurfaceAccessAnswer) => void = () => undefined
      const ask = vi.fn(() => new Promise<SurfaceAccessAnswer>((resolve) => (answer = resolve)))
      const { call, snapshot } = userTab({ ask })
      const first = snapshot()
      await vi.advanceTimersByTimeAsync(CONTROL_WAIT_MS)
      expect(await first).toMatchObject({ structuredContent: { code: 'needs_allow' } })
      answer('allow')
      await vi.advanceTimersByTimeAsync(0)
      const second = await snapshot()
      expect(second.isError).toBeUndefined()
      expect(ask).toHaveBeenCalledOnce()
      expect(call.mock.calls.at(-1)?.[0].allowTab).toBe('t2')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('browser tool content text fallback', () => {
  function withAnswer(answer: BrowserCallAnswer) {
    return new BrowserTools({
      call: async () => answer,
      pageOf: (sessionId) => sessionId,
      projectOf: () => '/project',
    })
  }

  const textOf = (result: Awaited<ReturnType<BrowserTools['call']>>) =>
    result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n')

  it('includes the snapshot outline with refs in content text while preserving structuredContent', async () => {
    const outline = '- Page: Demo (http://localhost:3000/)\n  - button "Submit" [ref=e1]'
    const service = withAnswer({
      result: {
        text: 'Snapshotted the page at http://localhost:3000/, "Demo".',
        value: { url: 'http://localhost:3000/', title: 'Demo', snapshot: outline },
      },
    })
    const res = await service.call(caller, 'browser_snapshot', {})
    expect(res.isError).toBeUndefined()
    expect(textOf(res)).toContain('Snapshotted the page at http://localhost:3000/, "Demo".')
    expect(textOf(res)).toContain('[ref=e1]')
    expect(res.structuredContent).toEqual({
      url: 'http://localhost:3000/',
      title: 'Demo',
      snapshot: outline,
    })
  })

  it('includes the evaluated JSON value in browser_evaluate content text', async () => {
    const service = withAnswer({
      result: {
        text: 'Ran the function on http://localhost:3000/.',
        value: { value: '{"count":42,"ok":true}' },
      },
    })
    const res = await service.call(caller, 'browser_evaluate', {
      function: '() => ({ count: 42, ok: true })',
    })
    expect(res.isError).toBeUndefined()
    expect(textOf(res)).toContain('Ran the function on http://localhost:3000/.')
    expect(textOf(res)).toContain('{"count":42,"ok":true}')
    expect(res.structuredContent).toEqual({ value: '{"count":42,"ok":true}' })
  })

  it('lists console messages and network requests in content text with bounded output', async () => {
    const consoleService = withAnswer({
      result: {
        text: '2 console messages, oldest first.',
        value: {
          messages: [
            {
              level: 'warn',
              text: 'Deprecated API',
              url: 'http://localhost:3000/app.js',
              line: 12,
            },
            { level: 'error', text: 'Boom', url: '', line: 0 },
          ],
        },
      },
    })
    const consoleRes = await consoleService.call(caller, 'browser_console_messages', {})
    expect(textOf(consoleRes)).toContain('[warn] Deprecated API (http://localhost:3000/app.js:12)')
    expect(textOf(consoleRes)).toContain('[error] Boom')
    expect(consoleRes.structuredContent).toMatchObject({ messages: expect.any(Array) })

    const networkService = withAnswer({
      result: {
        text: '2 network requests, oldest first.',
        value: {
          requests: [
            {
              method: 'GET',
              url: 'http://localhost:3000/api/items',
              status: 200,
              type: 'Fetch',
              size: 512,
            },
            {
              method: 'POST',
              url: 'http://localhost:3000/api/save',
              status: null,
              type: 'XHR',
              size: null,
            },
          ],
        },
      },
    })
    const networkRes = await networkService.call(caller, 'browser_network_requests', {})
    expect(textOf(networkRes)).toContain('- GET 200 http://localhost:3000/api/items (Fetch, 512 B)')
    expect(textOf(networkRes)).toContain('- POST pending http://localhost:3000/api/save (XHR)')
    expect(networkRes.structuredContent).toMatchObject({ requests: expect.any(Array) })
  })

  it('keeps screenshot image blocks intact without duplicating summary text', async () => {
    const service = withAnswer({
      result: {
        text: 'Took a screenshot of the page at http://localhost:3000/.',
        value: { url: 'http://localhost:3000/', title: 'Demo' },
        image: 'iVBORw0KGgo=',
      },
    })
    const res = await service.call(caller, 'browser_take_screenshot', {})
    expect(res.content).toEqual([
      { type: 'text', text: 'Took a screenshot of the page at http://localhost:3000/.' },
      { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
    ])
  })
})

describe('browser tool outputSchema strict validation (#4273)', () => {
  type JsonSchema = {
    type?: string | string[]
    properties?: Record<string, JsonSchema>
    required?: string[]
    additionalProperties?: boolean
    enum?: unknown[]
    anyOf?: JsonSchema[]
  }

  /** 轻量严格校验器：验证 MCP 客户端在 additionalProperties: false 下的结构化输出校验。 */
  function matchesSchema(value: unknown, schema: JsonSchema): boolean {
    if (schema.anyOf) {
      return schema.anyOf.some((branch) => matchesSchema(value, branch))
    }
    if (schema.enum && !schema.enum.includes(value)) return false
    if (schema.type) {
      const types = Array.isArray(schema.type) ? schema.type : [schema.type]
      const typeOk = types.some((t) => {
        if (t === 'null') return value === null
        if (t === 'integer') return typeof value === 'number' && Number.isInteger(value)
        if (t === 'object')
          return typeof value === 'object' && value !== null && !Array.isArray(value)
        return typeof value === t
      })
      if (!typeOk) return false
    }
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const obj = value as Record<string, unknown>
      for (const req of schema.required ?? []) {
        if (!(req in obj)) return false
      }
      const props = schema.properties ?? {}
      for (const [key, val] of Object.entries(obj)) {
        if (!(key in props)) {
          if (schema.additionalProperties === false) return false
          continue
        }
        if (!matchesSchema(val, props[key]!)) return false
      }
    }
    return true
  }

  function schemaOf(name: string): JsonSchema {
    const tool = BROWSER_TOOLS.find((t) => t.name === name)
    expect(tool?.outputSchema).toBeDefined()
    return tool!.outputSchema as JsonSchema
  }

  it('allows browser_navigate structuredContent with integer or null HTTP status', async () => {
    const schema = schemaOf('browser_navigate')
    for (const status of [200, 404, null]) {
      const service = new BrowserTools({
        call: vi.fn(async () => ({
          result: {
            text: `Opened http://localhost:3000/ (HTTP ${status ?? 'n/a'}).`,
            value: {
              url: 'http://localhost:3000/',
              title: 'Demo',
              status,
              snapshot: '- heading "Demo"',
            },
          },
        })),
        pageOf: (sessionId) => sessionId,
        projectOf: () => '/project',
      })
      const res = await service.call(caller, 'browser_navigate', { url: 'http://localhost:3000/' })
      expect(res.isError).toBeUndefined()
      expect(matchesSchema(res.structuredContent, schema)).toBe(true)
    }
    expect(
      matchesSchema(
        {
          url: 'http://localhost:3000/',
          title: 'Demo',
          status: 200,
          snapshot: '- heading "Demo"',
          undeclared: true,
        },
        schema,
      ),
    ).toBe(false)
  })

  it('allows browser_ask_user structuredContent both with snapshot (done) and without snapshot (skipped)', () => {
    const schema = schemaOf('browser_ask_user')
    expect(
      matchesSchema(
        {
          outcome: 'done',
          url: 'https://example.com/dashboard',
          title: 'Dashboard',
          snapshot: '- heading "Dashboard"',
        },
        schema,
      ),
    ).toBe(true)
    expect(
      matchesSchema(
        {
          outcome: 'skipped',
          url: 'https://example.com/login',
          title: 'Sign in',
        },
        schema,
      ),
    ).toBe(true)
  })
})

describe('browser_ask_user 30 s MCP 传输超时安全预算 (#4274)', () => {
  it('确保 CONTROL_WAIT_MS 与 timeoutFor(browser_ask_user) 均严格小于 30 s', () => {
    const askTimeout = timeoutFor('browser_ask_user', {
      step: 'sign_in',
      reason: 'Please sign in.',
    })
    expect(CONTROL_WAIT_MS).toBeLessThan(30_000)
    expect(askTimeout).toBe(CONTROL_WAIT_MS + WAIT_EXTRA_MS)
    expect(askTimeout).toBeLessThan(30_000)
  })

  it('browser_ask_user 处于等待态时不放大至 ORIGIN_WAIT_MS，异常无响应仍在 30 s 内干净兜底', async () => {
    vi.useFakeTimers()
    try {
      let forwardedCallId = 0
      const service = new BrowserTools({
        call: vi.fn((request: BrowserCallRequest) => {
          forwardedCallId = request.callId
          return new Promise<BrowserCallAnswer>(() => undefined)
        }),
        pageOf: (sessionId) => sessionId,
        projectOf: () => '/project',
      })

      const pending = service.call(caller, 'browser_ask_user', {
        step: 'sign_in',
        reason: 'Sign in to continue.',
      })
      await vi.advanceTimersByTimeAsync(10)
      expect(forwardedCallId).toBeGreaterThan(0)

      // 模拟主进程进入 controls.ask 触发 waiting(true)，兜底超时仍应维持在 30 s 安全边界内。
      service.browserWaiting(forwardedCallId, true)
      await vi.advanceTimersByTimeAsync(CONTROL_WAIT_MS + WAIT_EXTRA_MS - 10)
      const res = await pending
      expect(res.isError).toBe(true)
      expect(res.structuredContent).toMatchObject({ code: 'timeout' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('用户在等待分片尾声完成操作后，为紧随其后的快照留出常规动作超时预算', async () => {
    vi.useFakeTimers()
    try {
      let forwardedCallId = 0
      let finishCall!: (answer: BrowserCallAnswer) => void
      const service = new BrowserTools({
        call: vi.fn((request: BrowserCallRequest) => {
          forwardedCallId = request.callId
          return new Promise<BrowserCallAnswer>((resolve) => {
            finishCall = resolve
          })
        }),
        pageOf: (sessionId) => sessionId,
        projectOf: () => '/project',
      })

      const pending = service.call(caller, 'browser_ask_user', {
        step: 'sign_in',
        reason: 'Sign in to continue.',
      })
      await vi.advanceTimersByTimeAsync(10)
      service.browserWaiting(forwardedCallId, true)

      // 模拟用户在等待了接近 CONTROL_WAIT_MS 时点击 Done，随后主进程开始抓取快照。
      await vi.advanceTimersByTimeAsync(CONTROL_WAIT_MS - 1_000)
      service.browserWaiting(forwardedCallId, false)

      // 快照耗时超过原本剩余的 WAIT_EXTRA_MS（6 s < ACTION_TIMEOUT_MS），不应被误杀。
      await vi.advanceTimersByTimeAsync(WAIT_EXTRA_MS + 1_000)
      expect(WAIT_EXTRA_MS + 1_000).toBeLessThan(ACTION_TIMEOUT_MS)
      finishCall({
        result: {
          text: 'The user did the step and pressed Done.',
          value: {
            outcome: 'done',
            url: 'https://example.com/home',
            title: 'Home',
            snapshot: '- heading "Home"',
          },
        },
      })

      const res = await pending
      expect(res.isError).toBeUndefined()
      expect(res.structuredContent).toMatchObject({
        outcome: 'done',
        url: 'https://example.com/home',
      })
    } finally {
      vi.useRealTimers()
    }
  })
})
