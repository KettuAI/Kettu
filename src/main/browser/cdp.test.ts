// Accessibility outline generation and CDP network/navigation tracking in the browser layer:
// preserves plain-text body content while deduplicating text already spoken by named elements,
// and tracks per-navigation network requests accurately across pre-commit events and redirects.

import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { describe, expect, it } from 'vitest'
import { SurfaceControls } from '@shared/control'
import {
  BrowserCdp,
  MAX_SNAPSHOT_LINES,
  MAX_TEXT_LENGTH,
  buildOutline,
  outlineText,
  type AXNode,
} from './cdp'

function node(id: string, role: string, extra: Partial<AXNode> = {}): AXNode {
  return { nodeId: id, role: { value: role }, ...extra }
}

describe('buildOutline', () => {
  it('preserves plain-text paragraphs, divs, inline formatting, and list items', () => {
    const outline = buildOutline([
      node('1', 'RootWebArea', {
        name: { value: 'Plain text' },
        childIds: ['2', '3', '4', '5', '6'],
      }),
      node('2', 'heading', {
        name: { value: 'Heading' },
        properties: [{ name: 'level', value: { value: 1 } }],
        childIds: ['2a'],
        parentId: '1',
      }),
      node('2a', 'StaticText', { name: { value: 'Heading' }, childIds: ['2b'], parentId: '2' }),
      node('2b', 'InlineTextBox', { name: { value: 'Heading' }, parentId: '2a' }),

      node('3', 'paragraph', { childIds: ['3a'], parentId: '1' }),
      node('3a', 'StaticText', {
        name: { value: 'A paragraph of plain English text with no other elements.' },
        childIds: ['3b'],
        parentId: '3',
      }),
      node('3b', 'InlineTextBox', {
        name: { value: 'A paragraph of plain English text with no other elements.' },
        parentId: '3a',
      }),

      node('4', 'generic', { childIds: ['4a'], parentId: '1' }),
      node('4a', 'StaticText', {
        name: { value: 'A div of plain English text.' },
        parentId: '4',
      }),

      node('5', 'paragraph', { childIds: ['5a', '5b', '5c', '5d', '5e'], parentId: '1' }),
      node('5a', 'StaticText', { name: { value: 'Mixed ' }, parentId: '5' }),
      node('5b', 'strong', { childIds: ['5b1'], parentId: '5' }),
      node('5b1', 'StaticText', { name: { value: 'bold' }, parentId: '5b' }),
      node('5c', 'StaticText', { name: { value: ' and ' }, parentId: '5' }),
      node('5d', 'emphasis', { childIds: ['5d1'], parentId: '5' }),
      node('5d1', 'StaticText', { name: { value: 'italic' }, parentId: '5d' }),
      node('5e', 'StaticText', { name: { value: ' text in a paragraph.' }, parentId: '5' }),

      node('6', 'list', { childIds: ['6a', '6b'], parentId: '1' }),
      node('6a', 'listitem', {
        properties: [{ name: 'level', value: { value: 1 } }],
        childIds: ['6a1', '6a2'],
        parentId: '6',
      }),
      node('6a1', 'listMarker', { name: { value: '• ' }, childIds: ['6a1t'], parentId: '6a' }),
      node('6a1t', 'StaticText', { name: { value: '• ' }, parentId: '6a1' }),
      node('6a2', 'StaticText', { name: { value: 'First item' }, parentId: '6a' }),
      node('6b', 'listitem', {
        properties: [{ name: 'level', value: { value: 1 } }],
        childIds: ['6b1', '6b2', '6b3'],
        parentId: '6',
      }),
      node('6b1', 'listMarker', { name: { value: '• ' }, parentId: '6b' }),
      node('6b2', 'StaticText', { name: { value: 'Second item ' }, parentId: '6b' }),
      node('6b3', 'link', {
        name: { value: 'link' },
        backendDOMNodeId: 101,
        childIds: ['6b3t'],
        parentId: '6b',
      }),
      node('6b3t', 'StaticText', { name: { value: 'link' }, parentId: '6b3' }),
    ])

    expect(outline.lines).toEqual([
      '- heading "Heading" [level=1]',
      '- paragraph "A paragraph of plain English text with no other elements."',
      '- text "A div of plain English text."',
      '- paragraph',
      '  - text "Mixed"',
      '  - strong "bold"',
      '  - text "and"',
      '  - emphasis "italic"',
      '  - text "text in a paragraph."',
      '- list:',
      '  - listitem [level=1]',
      '    - listmarker "•"',
      '    - text "First item"',
      '  - listitem [level=1]',
      '    - listmarker "•"',
      '    - text "Second item"',
      '    - link "link" [ref=e1]',
    ])
    expect([...outline.refs.entries()]).toEqual([['e1', 101]])
  })

  it('preserves mixed inline links inside paragraphs with surrounding text and refs', () => {
    const outline = buildOutline([
      node('1', 'RootWebArea', { childIds: ['2'] }),
      node('2', 'paragraph', { childIds: ['3', '4', '5'], parentId: '1' }),
      node('3', 'StaticText', { name: { value: 'Read ' }, parentId: '2' }),
      node('4', 'link', {
        name: { value: 'the docs' },
        backendDOMNodeId: 12,
        childIds: ['4a'],
        parentId: '2',
      }),
      node('4a', 'StaticText', { name: { value: 'the docs' }, parentId: '4' }),
      node('5', 'StaticText', { name: { value: ' before deploying.' }, parentId: '2' }),
    ])

    expect(outline.lines).toEqual([
      '- paragraph',
      '  - text "Read"',
      '  - link "the docs" [ref=e1]',
      '  - text "before deploying."',
    ])
    expect(outline.refs.get('e1')).toBe(12)
  })

  it('preserves text in nested divs, spans, pre/code blocks, and markerless list items', () => {
    const outline = buildOutline([
      node('1', 'RootWebArea', { childIds: ['2', '3', '4', '5', '6'] }),
      // Deeply nested div > span > StaticText collapses to a single text line.
      node('2', 'generic', { childIds: ['2a'], parentId: '1' }),
      node('2a', 'generic', { childIds: ['2b'], parentId: '2' }),
      node('2b', 'StaticText', { name: { value: 'Nested span text' }, parentId: '2a' }),

      // Separate sibling spans stay distinct instead of gluing words together.
      node('3', 'generic', { childIds: ['3a', '3b'], parentId: '1' }),
      node('3a', 'generic', { childIds: ['3a1'], parentId: '3' }),
      node('3a1', 'StaticText', { name: { value: 'Status' }, parentId: '3a' }),
      node('3b', 'generic', { childIds: ['3b1'], parentId: '3' }),
      node('3b1', 'StaticText', { name: { value: 'Healthy' }, parentId: '3b' }),

      // <pre> with multi-line StaticText normalizes to a single line.
      node('4', 'generic', { childIds: ['4t'], parentId: '1' }),
      node('4t', 'StaticText', { name: { value: 'line 1\n  line 2\n' }, parentId: '4' }),

      // <pre><code> with LineBreak nodes coalesces cleanly without empty linebreak rows.
      node('5', 'generic', { childIds: ['5a'], parentId: '1' }),
      node('5a', 'code', { childIds: ['5b', '5c', '5d'], parentId: '5' }),
      node('5b', 'StaticText', { name: { value: 'const a = 1' }, parentId: '5a' }),
      node('5c', 'LineBreak', { name: { value: '\n' }, childIds: ['5c1'], parentId: '5a' }),
      node('5c1', 'InlineTextBox', { name: { value: '\n' }, parentId: '5c' }),
      node('5d', 'StaticText', { name: { value: 'const b = 2' }, parentId: '5a' }),

      // Markerless list item inlines its single text child.
      node('6', 'list', { childIds: ['6a'], parentId: '1' }),
      node('6a', 'listitem', { childIds: ['6a1'], parentId: '6' }),
      node('6a1', 'StaticText', { name: { value: 'Only item' }, parentId: '6a' }),
    ])

    expect(outline.lines).toEqual([
      '- text "Nested span text"',
      '- generic',
      '  - text "Status"',
      '  - text "Healthy"',
      '- text "line 1 line 2"',
      '- code "const a = 1 const b = 2"',
      '- list:',
      '  - listitem "Only item"',
    ])
  })

  it('does not duplicate text already carried by headings, buttons, links, or cells', () => {
    const outline = buildOutline([
      node('1', 'RootWebArea', { childIds: ['2', '3', '4', '5', '6'] }),
      // Heading with nested formatting: no duplicate text and no empty emphasis child.
      node('2', 'heading', {
        name: { value: 'Hello world' },
        properties: [{ name: 'level', value: { value: 1 } }],
        childIds: ['2a', '2b'],
        parentId: '1',
      }),
      node('2a', 'StaticText', { name: { value: 'Hello ' }, parentId: '2' }),
      node('2b', 'emphasis', { childIds: ['2b1'], parentId: '2' }),
      node('2b1', 'StaticText', { name: { value: 'world' }, parentId: '2b' }),

      // Heading containing an interactive link keeps the link ref without duplicating text.
      node('3', 'heading', {
        name: { value: 'Read the docs now' },
        properties: [{ name: 'level', value: { value: 2 } }],
        childIds: ['3a', '3b', '3c'],
        parentId: '1',
      }),
      node('3a', 'StaticText', { name: { value: 'Read ' }, parentId: '3' }),
      node('3b', 'link', {
        name: { value: 'the docs' },
        backendDOMNodeId: 21,
        childIds: ['3b1'],
        parentId: '3',
      }),
      node('3b1', 'StaticText', { name: { value: 'the docs' }, parentId: '3b' }),
      node('3c', 'StaticText', { name: { value: ' now' }, parentId: '3' }),

      // Button with nested span and strong: no duplicate text or empty wrappers.
      node('4', 'button', {
        name: { value: 'Save changes' },
        backendDOMNodeId: 22,
        childIds: ['4a', '4b', '4c'],
        parentId: '1',
      }),
      node('4a', 'generic', { childIds: ['4a1'], parentId: '4' }),
      node('4a1', 'StaticText', { name: { value: 'Save' }, parentId: '4a' }),
      node('4b', 'StaticText', { name: { value: ' ' }, parentId: '4' }),
      node('4c', 'strong', { childIds: ['4c1'], parentId: '4' }),
      node('4c1', 'StaticText', { name: { value: 'changes' }, parentId: '4c' }),

      // Textbox with UA shadow text mirroring its value does not repeat the value.
      node('5', 'textbox', {
        name: { value: 'Email' },
        value: { value: 'a@example.com' },
        backendDOMNodeId: 23,
        childIds: ['5a'],
        parentId: '1',
      }),
      node('5a', 'generic', { childIds: ['5a1'], parentId: '5' }),
      node('5a1', 'StaticText', { name: { value: 'a@example.com' }, parentId: '5a' }),

      // Table with named header, unnamed cell, named cell, and aria-labeled cell.
      node('6', 'table', { childIds: ['6a', '6b'], parentId: '1' }),
      node('6a', 'row', { childIds: ['6a1'], parentId: '6' }),
      node('6a1', 'columnheader', {
        name: { value: 'Name' },
        childIds: ['6a1t'],
        parentId: '6a',
      }),
      node('6a1t', 'StaticText', { name: { value: 'Name' }, parentId: '6a1' }),
      node('6b', 'row', { childIds: ['6b1', '6b2', '6b3'], parentId: '6' }),
      node('6b1', 'cell', { childIds: ['6b1t'], parentId: '6b' }),
      node('6b1t', 'StaticText', { name: { value: 'Alice' }, parentId: '6b1' }),
      node('6b2', 'cell', { name: { value: 'Engineer' }, childIds: ['6b2t'], parentId: '6b' }),
      node('6b2t', 'StaticText', { name: { value: 'Engineer' }, parentId: '6b2' }),
      node('6b3', 'cell', { name: { value: 'Status' }, childIds: ['6b3t'], parentId: '6b' }),
      node('6b3t', 'StaticText', { name: { value: 'Active' }, parentId: '6b3' }),
    ])

    expect(outline.lines).toEqual([
      '- heading "Hello world" [level=1]',
      '- heading "Read the docs now" [level=2]',
      '  - link "the docs" [ref=e1]',
      '- button "Save changes" [ref=e2]',
      '- textbox "Email" [value="a@example.com"] [ref=e3]',
      '- table:',
      '  - row:',
      '    - columnheader "Name"',
      '  - row:',
      '    - cell "Alice"',
      '    - cell "Engineer"',
      '    - cell "Status"',
      '      - text "Active"',
    ])
  })

  it('preserves body text inside named landmarks and dialogs', () => {
    const outline = buildOutline([
      node('1', 'RootWebArea', { childIds: ['2', '3'] }),
      node('2', 'region', { name: { value: 'Introduction' }, childIds: ['2a'], parentId: '1' }),
      node('2a', 'paragraph', { childIds: ['2a1'], parentId: '2' }),
      node('2a1', 'StaticText', { name: { value: 'Introduction' }, parentId: '2a' }),
      node('3', 'dialog', { name: { value: 'Confirm' }, childIds: ['3a', '3b'], parentId: '1' }),
      node('3a', 'paragraph', { childIds: ['3a1'], parentId: '3' }),
      node('3a1', 'StaticText', { name: { value: 'Delete this item?' }, parentId: '3a' }),
      node('3b', 'button', {
        name: { value: 'Delete' },
        backendDOMNodeId: 30,
        childIds: ['3b1'],
        parentId: '3',
      }),
      node('3b1', 'StaticText', { name: { value: 'Delete' }, parentId: '3b' }),
    ])

    expect(outline.lines).toEqual([
      '- region "Introduction":',
      '  - paragraph "Introduction"',
      '- dialog "Confirm":',
      '  - paragraph "Delete this item?"',
      '  - button "Delete" [ref=e1]',
    ])
  })

  it('normalizes whitespace, skips whitespace-only nodes, and escapes quotes', () => {
    const outline = buildOutline([
      node('1', 'RootWebArea', { childIds: ['2', '3', '4', '5'] }),
      // Whitespace-only paragraph and div are dropped.
      node('2', 'paragraph', { childIds: ['2a'], parentId: '1' }),
      node('2a', 'StaticText', { name: { value: '  \n\t\u00a0 ' }, parentId: '2' }),
      node('3', 'generic', { childIds: ['3a'], parentId: '1' }),
      node('3a', 'StaticText', { name: { value: '\r\n   ' }, parentId: '3' }),
      // Adjacent text nodes separated by a whitespace node keep a single space.
      node('4', 'paragraph', { childIds: ['4a', '4b', '4c'], parentId: '1' }),
      node('4a', 'StaticText', { name: { value: '  Say "hi" ' }, parentId: '4' }),
      node('4b', 'StaticText', { name: { value: '   ' }, parentId: '4' }),
      node('4c', 'StaticText', { name: { value: 'to\n\tC:\\Users  ' }, parentId: '4' }),
      // Ignored wrapper around text still passes the text through.
      node('5', 'generic', { ignored: true, childIds: ['5a'], parentId: '1' }),
      node('5a', 'StaticText', { name: { value: 'Visible through ignored' }, parentId: '5' }),
    ])

    expect(outline.lines).toEqual([
      '- paragraph "Say \\"hi\\" to C:\\\\Users"',
      '- text "Visible through ignored"',
    ])
  })

  it('truncates oversized text nodes cleanly and enforces the line cap', () => {
    const longText = 'a'.repeat(MAX_TEXT_LENGTH + 50)
    const emojiText = '😀'.repeat(MAX_TEXT_LENGTH + 5)
    const outline = buildOutline([
      node('1', 'RootWebArea', { childIds: ['2', '3'] }),
      node('2', 'paragraph', { childIds: ['2a'], parentId: '1' }),
      node('2a', 'StaticText', { name: { value: longText }, parentId: '2' }),
      node('3', 'paragraph', { childIds: ['3a'], parentId: '1' }),
      node('3a', 'StaticText', { name: { value: emojiText }, parentId: '3' }),
    ])

    expect(outline.lines[0]).toBe(`- paragraph "${'a'.repeat(MAX_TEXT_LENGTH - 1)}…"`)
    // Truncation respects Unicode code points and never leaves a broken surrogate.
    expect(outline.lines[1]).toBe(`- paragraph "${'😀'.repeat(MAX_TEXT_LENGTH - 1)}…"`)

    const many = Array.from({ length: MAX_SNAPSHOT_LINES + 10 }, (_, i) =>
      node(`p${i}`, 'paragraph', { childIds: [`t${i}`], parentId: '1' }),
    )
    const texts = Array.from({ length: MAX_SNAPSHOT_LINES + 10 }, (_, i) =>
      node(`t${i}`, 'StaticText', { name: { value: `Line ${i}` }, parentId: `p${i}` }),
    )
    const capped = buildOutline([
      node('1', 'RootWebArea', { childIds: many.map((n) => n.nodeId) }),
      ...many,
      ...texts,
    ])
    expect(capped.lines).toHaveLength(MAX_SNAPSHOT_LINES)
    expect(capped.more).toBe(10)
    expect(outlineText({ url: 'http://localhost/', title: 'Long' }, capped)).toMatch(
      /\n… 10 more lines$/,
    )
  })
})

interface RecordedRequest {
  method: string
  url: string
  status: number | null
  type: string
  size: number | null
}

function createNetworkHarness(
  initialFrame: { id: string; loaderId?: string } = { id: 'F1', loaderId: 'L0' },
) {
  const dbg = new EventEmitter() as EventEmitter & {
    sendCommand: (method: string, params?: Record<string, unknown>) => Promise<unknown>
  }
  dbg.sendCommand = async (method: string) => {
    if (method === 'Page.getFrameTree') {
      return { frameTree: { frame: initialFrame } }
    }
    return {}
  }

  let currentUrl = 'about:blank'
  const contents = {
    debugger: dbg,
    isDestroyed: () => false,
    isCrashed: () => false,
    getURL: () => currentUrl,
    getTitle: () => 'Test',
  } as unknown as WebContents

  const cdp = new BrowserCdp({
    tab: () => 'tab-1',
    tabContents: () => contents,
    load: async (_sessionId, url) => {
      currentUrl = url
      return { url, title: 'Test' }
    },
    back: async () => ({ url: currentUrl, title: 'Test' }),
    reload: async () => ({ url: currentUrl, title: 'Test' }),
    tabs: async () => ({ text: '', value: {} }),
    resize: async (_tabId, size) => size,
    controls: new SurfaceControls({ changed: () => {} }),
    log: () => {},
  })
  cdp.watch('tab-1', contents)

  const emit = (method: string, params: Record<string, unknown>): void => {
    dbg.emit('message', {}, method, params)
  }

  const networkRequests = async (
    sinceNavigation?: boolean,
  ): Promise<{ text: string; requests: RecordedRequest[] }> => {
    const res = await cdp.call(
      's1',
      'browser_network_requests',
      sinceNavigation === undefined ? {} : { since_navigation: sinceNavigation },
      { deadline: Date.now() + 5_000 },
    )
    return {
      text: res.text,
      requests: (res.value.requests ?? []) as RecordedRequest[],
    }
  }

  return { emit, networkRequests }
}

describe('browser_network_requests since_navigation', () => {
  it('includes the initial main document and pre-commit requests after Page.frameNavigated', async () => {
    const { emit, networkRequests } = createNetworkHarness()

    emit('Page.frameStartedLoading', { frameId: 'F1' })
    emit('Network.requestWillBeSent', {
      requestId: 'L1',
      loaderId: 'L1',
      frameId: 'F1',
      type: 'Document',
      request: { method: 'GET', url: 'http://127.0.0.1:8765/?fresh=1' },
    })
    // Pre-commit preload / Early Hints request tagged with the new loaderId.
    emit('Network.requestWillBeSent', {
      requestId: 'early-css',
      loaderId: 'L1',
      frameId: 'F1',
      type: 'Stylesheet',
      request: { method: 'GET', url: 'http://127.0.0.1:8765/early.css' },
    })
    emit('Network.responseReceived', {
      requestId: 'L1',
      loaderId: 'L1',
      frameId: 'F1',
      type: 'Document',
      response: { status: 200 },
    })
    emit('Page.frameNavigated', {
      frame: { id: 'F1', loaderId: 'L1', url: 'http://127.0.0.1:8765/?fresh=1' },
    })
    emit('Network.loadingFinished', { requestId: 'L1', encodedDataLength: 512 })
    emit('Network.responseReceived', {
      requestId: 'early-css',
      loaderId: 'L1',
      frameId: 'F1',
      type: 'Stylesheet',
      response: { status: 200 },
    })
    emit('Network.loadingFinished', { requestId: 'early-css', encodedDataLength: 128 })

    // Even before any post-commit subresources fire, the main document and pre-commit requests are visible.
    const beforeSubresources = await networkRequests(true)
    expect(beforeSubresources.requests.map((r) => r.url)).toEqual([
      'http://127.0.0.1:8765/?fresh=1',
      'http://127.0.0.1:8765/early.css',
    ])

    emit('Network.requestWillBeSent', {
      requestId: 'api-1',
      loaderId: 'L1',
      frameId: 'F1',
      type: 'Fetch',
      request: { method: 'GET', url: 'http://127.0.0.1:8765/api/missing' },
    })
    emit('Network.responseReceived', {
      requestId: 'api-1',
      loaderId: 'L1',
      frameId: 'F1',
      type: 'Fetch',
      response: { status: 404 },
    })
    emit('Network.loadingFinished', { requestId: 'api-1', encodedDataLength: 24 })
    emit('Page.frameStoppedLoading', { frameId: 'F1' })

    const since = await networkRequests(true)
    expect(since.text).toBe('3 network requests, oldest first.')
    expect(since.requests).toEqual([
      {
        method: 'GET',
        url: 'http://127.0.0.1:8765/?fresh=1',
        status: 200,
        type: 'Document',
        size: 512,
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:8765/early.css',
        status: 200,
        type: 'Stylesheet',
        size: 128,
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:8765/api/missing',
        status: 404,
        type: 'Fetch',
        size: 24,
      },
    ])
  })

  it('excludes prior-navigation requests and unload beacons after a subsequent navigation or reload', async () => {
    const { emit, networkRequests } = createNetworkHarness()

    // Navigation 1
    emit('Network.requestWillBeSent', {
      requestId: 'L1',
      loaderId: 'L1',
      frameId: 'F1',
      type: 'Document',
      request: { method: 'GET', url: 'http://127.0.0.1:8765/page-1' },
    })
    emit('Page.frameNavigated', {
      frame: { id: 'F1', loaderId: 'L1', url: 'http://127.0.0.1:8765/page-1' },
    })
    emit('Network.responseReceived', {
      requestId: 'L1',
      type: 'Document',
      response: { status: 200 },
    })
    emit('Network.loadingFinished', { requestId: 'L1', encodedDataLength: 400 })
    emit('Network.requestWillBeSent', {
      requestId: 'r-p1-js',
      loaderId: 'L1',
      frameId: 'F1',
      type: 'Script',
      request: { method: 'GET', url: 'http://127.0.0.1:8765/page-1.js' },
    })
    emit('Network.responseReceived', {
      requestId: 'r-p1-js',
      type: 'Script',
      response: { status: 200 },
    })
    emit('Network.loadingFinished', { requestId: 'r-p1-js', encodedDataLength: 300 })

    // Navigation 2 begins before commit, with interleaved beacons from Navigation 1
    emit('Network.requestWillBeSent', {
      requestId: 'L2',
      loaderId: 'L2',
      frameId: 'F1',
      type: 'Document',
      request: { method: 'GET', url: 'http://127.0.0.1:8765/page-2' },
    })
    emit('Network.requestWillBeSent', {
      requestId: 'beacon-pre',
      loaderId: 'L1',
      frameId: 'F1',
      type: 'Ping',
      request: { method: 'POST', url: 'http://127.0.0.1:8765/beacon-pre' },
    })
    emit('Page.frameNavigated', {
      frame: { id: 'F1', loaderId: 'L2', url: 'http://127.0.0.1:8765/page-2' },
    })
    emit('Network.requestWillBeSent', {
      requestId: 'beacon-post',
      loaderId: 'L1',
      frameId: 'F1',
      type: 'Ping',
      request: { method: 'POST', url: 'http://127.0.0.1:8765/beacon-post' },
    })
    emit('Network.responseReceived', {
      requestId: 'L2',
      type: 'Document',
      response: { status: 200 },
    })
    emit('Network.loadingFinished', { requestId: 'L2', encodedDataLength: 500 })
    emit('Network.requestWillBeSent', {
      requestId: 'r-p2-js',
      loaderId: 'L2',
      frameId: 'F1',
      type: 'Script',
      request: { method: 'GET', url: 'http://127.0.0.1:8765/page-2.js' },
    })
    emit('Network.loadingFailed', { requestId: 'r-p2-js' })

    const nav2Since = await networkRequests(true)
    expect(nav2Since.requests).toEqual([
      {
        method: 'GET',
        url: 'http://127.0.0.1:8765/page-2',
        status: 200,
        type: 'Document',
        size: 500,
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:8765/page-2.js',
        status: null,
        type: 'Script',
        size: null,
      },
    ])

    // Omitting since_navigation returns the full history across both navigations.
    const all = await networkRequests()
    expect(all.requests.map((r) => r.url)).toEqual([
      'http://127.0.0.1:8765/page-1',
      'http://127.0.0.1:8765/page-1.js',
      'http://127.0.0.1:8765/page-2',
      'http://127.0.0.1:8765/beacon-pre',
      'http://127.0.0.1:8765/beacon-post',
      'http://127.0.0.1:8765/page-2.js',
    ])

    // Reloading the same URL produces a new loaderId and excludes the previous load.
    emit('Network.requestWillBeSent', {
      requestId: 'L3',
      loaderId: 'L3',
      frameId: 'F1',
      type: 'Document',
      request: { method: 'GET', url: 'http://127.0.0.1:8765/page-2' },
    })
    emit('Page.frameNavigated', {
      frame: { id: 'F1', loaderId: 'L3', url: 'http://127.0.0.1:8765/page-2' },
    })
    emit('Network.responseReceived', {
      requestId: 'L3',
      type: 'Document',
      response: { status: 200 },
    })
    emit('Network.loadingFinished', { requestId: 'L3', encodedDataLength: 505 })

    const reloaded = await networkRequests(true)
    expect(reloaded.requests).toEqual([
      {
        method: 'GET',
        url: 'http://127.0.0.1:8765/page-2',
        status: 200,
        type: 'Document',
        size: 505,
      },
    ])
  })

  it('tracks multi-hop document redirects and subresource redirects under the committed navigation', async () => {
    const { emit, networkRequests } = createNetworkHarness()

    // Prior navigation that must stay excluded.
    emit('Network.requestWillBeSent', {
      requestId: 'L1',
      loaderId: 'L1',
      frameId: 'F1',
      type: 'Document',
      request: { method: 'GET', url: 'http://127.0.0.1:8765/prior' },
    })
    emit('Page.frameNavigated', {
      frame: { id: 'F1', loaderId: 'L1', url: 'http://127.0.0.1:8765/prior' },
    })

    // Redirect chain: /start (302) -> /middle (301) -> /final (200) sharing requestId & loaderId.
    emit('Network.requestWillBeSent', {
      requestId: 'L2',
      loaderId: 'L2',
      frameId: 'F1',
      type: 'Document',
      request: { method: 'GET', url: 'http://127.0.0.1:8765/start' },
    })
    emit('Network.requestWillBeSent', {
      requestId: 'L2',
      loaderId: 'L2',
      frameId: 'F1',
      type: 'Document',
      redirectResponse: { status: 302, encodedDataLength: 120 },
      request: { method: 'GET', url: 'http://127.0.0.1:8765/middle' },
    })
    emit('Network.requestWillBeSent', {
      requestId: 'L2',
      loaderId: 'L2',
      frameId: 'F1',
      type: 'Document',
      redirectResponse: { status: 301, encodedDataLength: 90 },
      request: { method: 'GET', url: 'http://127.0.0.1:8765/final' },
    })
    emit('Page.frameNavigated', {
      frame: { id: 'F1', loaderId: 'L2', url: 'http://127.0.0.1:8765/final' },
    })
    emit('Network.responseReceived', {
      requestId: 'L2',
      loaderId: 'L2',
      type: 'Document',
      response: { status: 200 },
    })
    emit('Network.loadingFinished', { requestId: 'L2', encodedDataLength: 1024 })

    // Subresource redirect on the committed page.
    emit('Network.requestWillBeSent', {
      requestId: 'r-api',
      loaderId: 'L2',
      frameId: 'F1',
      type: 'Fetch',
      request: { method: 'GET', url: 'http://127.0.0.1:8765/api/v1' },
    })
    emit('Network.requestWillBeSent', {
      requestId: 'r-api',
      loaderId: 'L2',
      frameId: 'F1',
      type: 'Fetch',
      redirectResponse: { status: 302, encodedDataLength: 64 },
      request: { method: 'GET', url: 'http://127.0.0.1:8765/api/v2' },
    })
    emit('Network.responseReceived', {
      requestId: 'r-api',
      loaderId: 'L2',
      type: 'Fetch',
      response: { status: 200 },
    })
    emit('Network.loadingFinished', { requestId: 'r-api', encodedDataLength: 256 })

    const since = await networkRequests(true)
    expect(since.requests).toEqual([
      {
        method: 'GET',
        url: 'http://127.0.0.1:8765/start',
        status: 302,
        type: 'Document',
        size: 120,
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:8765/middle',
        status: 301,
        type: 'Document',
        size: 90,
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:8765/final',
        status: 200,
        type: 'Document',
        size: 1024,
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:8765/api/v1',
        status: 302,
        type: 'Fetch',
        size: 64,
      },
      {
        method: 'GET',
        url: 'http://127.0.0.1:8765/api/v2',
        status: 200,
        type: 'Fetch',
        size: 256,
      },
    ])
  })

  it('keeps requests across same-document and subframe navigations until the main frame navigates', async () => {
    const { emit, networkRequests } = createNetworkHarness()

    emit('Network.requestWillBeSent', {
      requestId: 'L1',
      loaderId: 'L1',
      frameId: 'F1',
      type: 'Document',
      request: { method: 'GET', url: 'http://127.0.0.1:8765/app' },
    })
    emit('Page.frameNavigated', {
      frame: { id: 'F1', loaderId: 'L1', url: 'http://127.0.0.1:8765/app' },
    })
    emit('Network.requestWillBeSent', {
      requestId: 'api-init',
      loaderId: 'L1',
      frameId: 'F1',
      type: 'Fetch',
      request: { method: 'GET', url: 'http://127.0.0.1:8765/api/init' },
    })

    // Same-document navigation (hash / pushState) does not advance page.nav.
    emit('Page.navigatedWithinDocument', {
      frameId: 'F1',
      url: 'http://127.0.0.1:8765/app#section-2',
    })
    emit('Network.requestWillBeSent', {
      requestId: 'api-tab',
      loaderId: 'L1',
      frameId: 'F1',
      type: 'Fetch',
      request: { method: 'GET', url: 'http://127.0.0.1:8765/api/section-2' },
    })

    // Subframe navigation does not advance page.nav and its requests stay visible.
    emit('Network.requestWillBeSent', {
      requestId: 'L-sub',
      loaderId: 'L-sub',
      frameId: 'F-sub',
      type: 'Document',
      request: { method: 'GET', url: 'http://127.0.0.1:8765/embed' },
    })
    emit('Page.frameNavigated', {
      frame: { id: 'F-sub', parentId: 'F1', loaderId: 'L-sub', url: 'http://127.0.0.1:8765/embed' },
    })
    emit('Network.requestWillBeSent', {
      requestId: 'sub-js',
      loaderId: 'L-sub',
      frameId: 'F-sub',
      type: 'Script',
      request: { method: 'GET', url: 'http://127.0.0.1:8765/embed.js' },
    })

    const duringApp = await networkRequests(true)
    expect(duringApp.requests.map((r) => r.url)).toEqual([
      'http://127.0.0.1:8765/app',
      'http://127.0.0.1:8765/api/init',
      'http://127.0.0.1:8765/api/section-2',
      'http://127.0.0.1:8765/embed',
      'http://127.0.0.1:8765/embed.js',
    ])

    // Subsequent main-frame navigation clears both prior main-frame and subframe requests.
    emit('Network.requestWillBeSent', {
      requestId: 'L2',
      loaderId: 'L2',
      frameId: 'F1',
      type: 'Document',
      request: { method: 'GET', url: 'http://127.0.0.1:8765/next' },
    })
    emit('Page.frameNavigated', {
      frame: { id: 'F1', loaderId: 'L2', url: 'http://127.0.0.1:8765/next' },
    })

    const afterNext = await networkRequests(true)
    expect(afterNext.requests.map((r) => r.url)).toEqual(['http://127.0.0.1:8765/next'])
  })

  it('handles missing loaderId fallback, non-network navigations, and bfcache restores cleanly', async () => {
    const { emit, networkRequests } = createNetworkHarness({ id: 'F1' })

    // Fallback without loaderId (also with URL fragment stripped from HTTP request).
    emit('Network.requestWillBeSent', {
      requestId: 'doc-1',
      frameId: 'F1',
      type: 'Document',
      request: { method: 'GET', url: 'http://127.0.0.1:8765/hash-page' },
    })
    emit('Page.frameNavigated', {
      frame: { id: 'F1', url: 'http://127.0.0.1:8765/hash-page#top' },
    })

    expect((await networkRequests(true)).requests.map((r) => r.url)).toEqual([
      'http://127.0.0.1:8765/hash-page',
    ])

    // Navigating to about:blank without any network request must not re-claim the prior document.
    emit('Page.frameNavigated', {
      frame: { id: 'F1', url: 'about:blank' },
    })
    const blank = await networkRequests(true)
    expect(blank.text).toBe('No network requests.')
    expect(blank.requests).toEqual([])

    // Load page A (L1) -> navigate to page B (L2) -> bfcache restore back to page A (L1).
    emit('Network.requestWillBeSent', {
      requestId: 'L1',
      loaderId: 'L1',
      frameId: 'F1',
      type: 'Document',
      request: { method: 'GET', url: 'http://127.0.0.1:8765/a' },
    })
    emit('Page.frameNavigated', {
      frame: { id: 'F1', loaderId: 'L1', url: 'http://127.0.0.1:8765/a' },
    })
    emit('Network.requestWillBeSent', {
      requestId: 'L2',
      loaderId: 'L2',
      frameId: 'F1',
      type: 'Document',
      request: { method: 'GET', url: 'http://127.0.0.1:8765/b' },
    })
    emit('Page.frameNavigated', {
      frame: { id: 'F1', loaderId: 'L2', url: 'http://127.0.0.1:8765/b' },
    })
    emit('Page.frameNavigated', {
      type: 'BackForwardCacheRestore',
      frame: { id: 'F1', loaderId: 'L1', url: 'http://127.0.0.1:8765/a' },
    })
    expect((await networkRequests(true)).requests).toEqual([])

    // A new fetch initiated on the restored page belongs to the restored navigation.
    emit('Network.requestWillBeSent', {
      requestId: 'restored-fetch',
      loaderId: 'L1',
      frameId: 'F1',
      type: 'Fetch',
      request: { method: 'GET', url: 'http://127.0.0.1:8765/api/refresh' },
    })
    expect((await networkRequests(true)).requests.map((r) => r.url)).toEqual([
      'http://127.0.0.1:8765/api/refresh',
    ])
  })

  it('keeps current-page requests when a pending document navigation aborts without committing', async () => {
    const { emit, networkRequests } = createNetworkHarness()

    emit('Network.requestWillBeSent', {
      requestId: 'L1',
      loaderId: 'L1',
      frameId: 'F1',
      type: 'Document',
      request: { method: 'GET', url: 'http://127.0.0.1:8765/current' },
    })
    emit('Page.frameNavigated', {
      frame: { id: 'F1', loaderId: 'L1', url: 'http://127.0.0.1:8765/current' },
    })
    emit('Network.requestWillBeSent', {
      requestId: 'r-api',
      loaderId: 'L1',
      frameId: 'F1',
      type: 'Fetch',
      request: { method: 'GET', url: 'http://127.0.0.1:8765/api/data' },
    })

    // A download or failed navigation emits a Document request without Page.frameNavigated.
    emit('Network.requestWillBeSent', {
      requestId: 'L-aborted',
      loaderId: 'L-aborted',
      frameId: 'F1',
      type: 'Document',
      request: { method: 'GET', url: 'http://127.0.0.1:8765/report.pdf' },
    })
    emit('Network.loadingFailed', { requestId: 'L-aborted' })

    const since = await networkRequests(true)
    expect(since.requests.map((r) => r.url)).toEqual([
      'http://127.0.0.1:8765/current',
      'http://127.0.0.1:8765/api/data',
      'http://127.0.0.1:8765/report.pdf',
    ])
  })
})

/** 构造可运行 Runtime.callFunctionOn 注入脚本的轻量 BrowserCdp 测试环境。 */
function createDomActionHarness(options: { evalOnElement: (fnDecl: string) => unknown }) {
  const dbg = new EventEmitter() as EventEmitter & {
    isAttached: () => boolean
    attach: () => void
    sendCommand: (method: string, params?: Record<string, unknown>) => Promise<unknown>
  }
  const mouseEvents: Array<Record<string, unknown>> = []
  const captureClips: Array<Record<string, unknown>> = []

  dbg.isAttached = () => true
  dbg.attach = () => {}
  dbg.sendCommand = async (method: string, params?: Record<string, unknown>) => {
    if (method === 'Page.getFrameTree') {
      return { frameTree: { frame: { id: 'F1', url: 'http://127.0.0.1:8899/' } } }
    }
    if (method === 'Accessibility.getFullAXTree') {
      return {
        nodes: [
          node('1', 'RootWebArea', { childIds: ['2'] }),
          node('2', 'button', {
            name: { value: 'Target button' },
            backendDOMNodeId: 77,
            parentId: '1',
          }),
        ],
      }
    }
    if (method === 'DOM.resolveNode') {
      return { object: { objectId: 'obj-77' } }
    }
    if (method === 'Runtime.callFunctionOn') {
      const fnDecl = String(params?.functionDeclaration ?? '')
      return { result: { value: options.evalOnElement(fnDecl) } }
    }
    if (method === 'Runtime.evaluate') {
      // 返回 1 倍设备像素比，便于精确断言截图裁剪区域。
      return { result: { value: 1 } }
    }
    if (method === 'Input.dispatchMouseEvent') {
      mouseEvents.push(params ?? {})
      return {}
    }
    if (method === 'Page.captureScreenshot') {
      captureClips.push((params?.clip ?? {}) as Record<string, unknown>)
      return { data: 'ZmFrZQ==' }
    }
    return {}
  }

  const contents = {
    debugger: dbg,
    isDestroyed: () => false,
    isCrashed: () => false,
    getURL: () => 'http://127.0.0.1:8899/',
    getTitle: () => 'Repro',
  } as unknown as WebContents

  const cdp = new BrowserCdp({
    tab: () => 'tab-1',
    tabContents: () => contents,
    load: async (_sessionId, url) => ({ url, title: 'Repro' }),
    back: async () => ({ url: 'http://127.0.0.1:8899/', title: 'Repro' }),
    reload: async () => ({ url: 'http://127.0.0.1:8899/', title: 'Repro' }),
    tabs: async () => ({ text: '', value: {} }),
    resize: async (_tabId, size) => size,
    controls: new SurfaceControls({ changed: () => {} }),
    log: () => {},
  })
  cdp.watch('tab-1', contents)

  const snapshot = () => cdp.call('s1', 'browser_snapshot', {}, { deadline: Date.now() + 5_000 })
  const click = (args: Record<string, unknown> = { ref: 'e1', element: 'Target button' }) =>
    cdp.call('s1', 'browser_click', args, { deadline: Date.now() + 5_000 })
  const screenshot = (args: Record<string, unknown> = { ref: 'e1', element: 'Target button' }) =>
    cdp.call('s1', 'browser_take_screenshot', args, { deadline: Date.now() + 5_000 })

  return { snapshot, click, screenshot, mouseEvents, captureClips }
}

/** 在指定 window / document / this 环境下执行 CDP 注入函数体。 */
function runInjected(
  fnDecl: string,
  target: unknown,
  win: Record<string, unknown>,
  doc: Record<string, unknown>,
): unknown {
  const runner = new Function('window', 'document', `return (${fnDecl}).call(this)`)
  return runner.call(target, win, doc)
}

describe('browser_click & browser_take_screenshot across Shadow DOM and iframes', () => {
  it('drills through nested open shadow roots instead of flagging the shadow host as covering', async () => {
    const button = {
      tagName: 'BUTTON',
      id: 'shadow-btn',
      innerText: 'Shadow button',
      getBoundingClientRect: () => ({ x: 40, y: 90, width: 66, height: 40 }),
      contains: () => false,
    }
    const innerHost = {
      tagName: 'DIV',
      id: 'inner-host',
      shadowRoot: { elementFromPoint: () => button },
      contains: () => false,
    }
    const outerHost = {
      tagName: 'DIV',
      id: 'shadow-host',
      shadowRoot: { elementFromPoint: () => innerHost },
      contains: () => false,
    }
    const topWin: Record<string, unknown> = { innerWidth: 1200, innerHeight: 800 }
    topWin.top = topWin
    const doc = { elementFromPoint: () => outerHost }

    const { snapshot, click, mouseEvents } = createDomActionHarness({
      evalOnElement: (fn) => runInjected(fn, button, topWin, doc),
    })

    await snapshot()
    const result = await click()
    expect(result.text).toContain('Clicked "Target button".')
    expect(mouseEvents.find((e) => e.type === 'mousePressed')).toMatchObject({
      x: 73,
      y: 110,
      button: 'left',
    })
  })

  it('still rejects Shadow DOM clicks when an external overlay covers the shadow host', async () => {
    const button = {
      tagName: 'BUTTON',
      id: 'shadow-btn',
      innerText: 'Shadow button',
      getBoundingClientRect: () => ({ x: 40, y: 90, width: 66, height: 40 }),
      contains: () => false,
    }
    const modal = {
      tagName: 'DIV',
      id: 'modal-backdrop',
      innerText: 'Confirm action',
      contains: () => false,
    }
    const topWin: Record<string, unknown> = { innerWidth: 1200, innerHeight: 800 }
    topWin.top = topWin
    const doc = { elementFromPoint: () => modal }

    const { snapshot, click } = createDomActionHarness({
      evalOnElement: (fn) => runInjected(fn, button, topWin, doc),
    })

    await snapshot()
    await expect(click()).rejects.toThrow(
      'The centre of "Target button" is covered by div#modal-backdrop "Confirm action".',
    )
  })

  it('allows clicking a visible element inside a same-origin iframe below the iframe height', async () => {
    const frameBtn = {
      tagName: 'BUTTON',
      id: 'frame-btn',
      innerText: 'Frame button',
      getBoundingClientRect: () => ({ x: 20, y: 40, width: 120, height: 40 }),
      contains: () => false,
    }
    const topWin: Record<string, unknown> = {
      innerWidth: 1200,
      innerHeight: 600,
      scrollX: 0,
      scrollY: 0,
    }
    topWin.top = topWin
    const iframeEl = {
      getBoundingClientRect: () => ({ x: 20, y: 320, width: 320, height: 120 }),
      ownerDocument: { defaultView: topWin },
    }
    const frameWin: Record<string, unknown> = {
      innerWidth: 320,
      innerHeight: 120,
      top: topWin,
      frameElement: iframeEl,
    }
    const frameDoc = { elementFromPoint: () => frameBtn }

    const { snapshot, click, mouseEvents } = createDomActionHarness({
      evalOnElement: (fn) => runInjected(fn, frameBtn, frameWin, frameDoc),
    })

    await snapshot()
    const result = await click()
    expect(result.text).toContain('Clicked "Target button".')
    expect(mouseEvents.find((e) => e.type === 'mousePressed')).toMatchObject({
      x: 100,
      y: 380,
    })
  })

  it('rejects clicking an element clipped outside its own iframe viewport even when top coords fit', async () => {
    const offscreenBtn = {
      tagName: 'BUTTON',
      id: 'frame-btn-hidden',
      getBoundingClientRect: () => ({ x: 20, y: 180, width: 100, height: 40 }),
      contains: () => false,
    }
    const topWin: Record<string, unknown> = { innerWidth: 1200, innerHeight: 800 }
    topWin.top = topWin
    const iframeEl = {
      getBoundingClientRect: () => ({ x: 20, y: 100, width: 320, height: 120 }),
      ownerDocument: { defaultView: topWin },
    }
    const frameWin: Record<string, unknown> = {
      innerWidth: 320,
      innerHeight: 120,
      top: topWin,
      frameElement: iframeEl,
    }
    const frameDoc = { elementFromPoint: () => offscreenBtn }

    const { snapshot, click } = createDomActionHarness({
      evalOnElement: (fn) => runInjected(fn, offscreenBtn, frameWin, frameDoc),
    })

    await snapshot()
    await expect(click()).rejects.toThrow('"Target button" is not visible on the page.')
  })

  it('uses the top window scroll offset when clipping a screenshot of a same-origin iframe element', async () => {
    const frameBtn = {
      tagName: 'BUTTON',
      id: 'frame-btn',
      getBoundingClientRect: () => ({ x: 10, y: 20, width: 80, height: 30 }),
    }
    const topWin: Record<string, unknown> = {
      innerWidth: 1200,
      innerHeight: 600,
      scrollX: 30,
      scrollY: 100,
    }
    topWin.top = topWin
    const iframeEl = {
      getBoundingClientRect: () => ({ x: 20, y: 200, width: 320, height: 120 }),
      ownerDocument: { defaultView: topWin },
    }
    const frameWin: Record<string, unknown> = {
      innerWidth: 320,
      innerHeight: 120,
      scrollX: 5,
      scrollY: 50,
      top: topWin,
      frameElement: iframeEl,
    }
    const frameDoc = {}

    const { snapshot, screenshot, captureClips } = createDomActionHarness({
      evalOnElement: (fn) => runInjected(fn, frameBtn, frameWin, frameDoc),
    })

    await snapshot()
    await screenshot()
    expect(captureClips[0]).toMatchObject({
      x: 60,
      y: 320,
      width: 80,
      height: 30,
      scale: 1,
    })
  })
})
