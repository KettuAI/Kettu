// The artifacts scenario: calls Kettu's artifacts service through the MCP servers the session
// was attached with, as a real agent's MCP client would, and reports each call in the thread.

import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { McpServer } from '@agentclientprotocol/sdk/unstable'
import { DIAGRAM_FILES, DIAGRAM_TITLE, diagramEdit } from './diagram.ts'
import { parseCommentBatchPrompt, runCommentBatch } from './comment-batch.ts'
import type { Scenario, Turn } from './turn.ts'

export const CANVAS_TITLE = 'Fake canvas'
export const SITE_TITLE = 'Fake site'

const DOCUMENT = [
  '# Fake report',
  '',
  'A document made from a type: Kettu shows it in a reading layout, and exports it to **Word** ' +
    'and *Markdown*. See [the project](https://github.com/KettuAI/Kettu).',
  '',
  '## What it holds',
  '',
  '- Headings, paragraphs and lists',
  '  - nested points',
  '- [x] task lists',
  '',
  '| Part | State |',
  '| --- | --- |',
  '| Viewer | Done |',
  '| Export | Done |',
  '',
  '> A quote, set apart.',
  '',
  '```ts',
  "const greeting = 'hello'",
  '```',
  '',
].join('\n')

/**
 * A workbook of two sheets, with formulas, styles, a merge, a filter and a chart. A second run raises
 * one number.
 */
function workbookWith(raised: boolean): string {
  const header = { bold: true, fill: '#dbeafe', border: { bottom: { style: 'thin' } } }
  return JSON.stringify(
    {
      title: 'Fake sheet',
      styles: { h: header, money: { format: '$#,##0' }, total: { bold: true, format: '$#,##0' } },
      sheets: [
        {
          name: 'Revenue',
          columns: { A: 140, B: 100, C: 100, D: 100 },
          freeze: { rows: 1 },
          cells: {
            A1: { v: 'Region', s: 'h' },
            B1: { v: 'Q1', s: 'h' },
            C1: { v: 'Q2', s: 'h' },
            D1: { v: 'Total', s: 'h' },
            A2: 'North',
            B2: { v: 12000, s: 'money' },
            C2: { v: raised ? 18500 : 14500, s: 'money' },
            D2: { f: '=SUM(B2:C2)', s: 'total' },
            A3: 'South',
            B3: { v: 9800, s: 'money' },
            C3: { v: 11200, s: 'money' },
            D3: { f: '=SUM(B3:C3)', s: 'total' },
            A4: 'West',
            B4: { v: 7600, s: 'money' },
            C4: { v: 8100, s: 'money' },
            D4: { f: '=SUM(B4:C4)', s: 'total' },
            A5: { v: 'All regions', s: { bold: true } },
            B5: { f: '=SUM(B2:B4)', s: 'total' },
            C5: { f: '=SUM(C2:C4)', s: 'total' },
            D5: { f: '=SUM(D2:D4)', s: 'total' },
          },
          filter: { range: 'A1:D4' },
          charts: [{ type: 'column', data: 'A1:C4', at: 'F2', title: 'Revenue by quarter' }],
        },
        {
          name: 'Notes',
          merges: ['A1:C1'],
          cells: {
            A1: { v: 'Made from the sheet type', s: { bold: true } },
            A2: 'Figures are made up.',
          },
        },
      ],
    },
    null,
    2,
  )
}

const DECK = {
  title: 'Fake deck',
  slides: [
    { layout: 'title', title: 'Fake deck', subtitle: 'Made from the slides type' },
    { layout: 'section', title: 'Results', subtitle: 'What changed' },
    {
      layout: 'bullets',
      title: 'Why types',
      bullets: ['Agents write content', { text: 'Kettu lays it out', bullets: ['and exports it'] }],
    },
    {
      layout: 'two-column',
      title: 'Before and after',
      left: { heading: 'Before', bullets: ['Hand-made HTML'] },
      right: { heading: 'After', text: 'A deck in JSON.' },
    },
    {
      layout: 'stats',
      title: 'In numbers',
      stats: [
        { value: '8', label: 'layouts' },
        { value: '2', label: 'exports' },
      ],
    },
    { layout: 'quote', quote: 'It just works.', attribution: 'A tester', notes: 'Pause here.' },
    {
      layout: 'table',
      title: 'Formats',
      columns: ['Type', 'Exports'],
      rows: [
        ['Document', 'Word, Markdown'],
        ['Slides', 'PowerPoint, PDF'],
      ],
    },
  ],
}

/** The document, with a picture of the project when there is one. */
function documentWith(picture: string | null): string {
  return picture ? `${DOCUMENT}\n![A picture](${picture})\n` : DOCUMENT
}

/** The deck, with a slide of a picture of the project when there is one. */
function deckWith(picture: string | null): object {
  if (!picture) return DECK
  const slide = { layout: 'image', title: 'A picture', image: picture, alt: 'A picture' }
  return { ...DECK, slides: [...DECK.slides, slide] }
}

/** A page of several files: its style, its script and an image the host reads from the project. */
function siteFiles(image: string): Record<string, unknown>[] {
  const name = image.split(/[\\/]/).at(-1) ?? 'image'
  return [
    {
      path: 'index.html',
      content: [
        '<!doctype html>',
        '<html><head><title>Fake site</title>',
        '<link rel="stylesheet" href="styles/site.css"></head>',
        `<body><h1>Fake site</h1><img src="assets/${name}" alt="">`,
        '<p id="status">The script has not run.</p>',
        '<script src="scripts/site.js"></script></body></html>',
      ].join('\n'),
    },
    {
      path: 'styles/site.css',
      content: 'body{font:16px system-ui;margin:2rem}h1{color:#c2410c}img{max-width:12rem}',
    },
    {
      path: 'scripts/site.js',
      content: "document.getElementById('status').textContent = 'The script ran.'\n",
    },
    { path: `assets/${name}`, source: image },
  ]
}

const CANVAS = [
  '<!doctype html>',
  '<html><head><title>Fake canvas</title></head>',
  '<body>',
  '  <div data-page-group="Sign in">',
  '    <section data-page="A" data-page-size="390x844"><h1>Sign in, revision 1</h1></section>',
  '    <section data-page="B" data-page-size="390x844"><h1>Sign in B</h1></section>',
  '  </div>',
  '</body></html>',
].join('\n')

/** The `_meta` key that carries a write's arguments as they stream, for Kettu to show its place. */
export const STREAMED_ARGUMENTS = 'kettu/streamedArguments'

/** An edit of one passage of a file, as `update_artifact` takes it. */
interface StreamedEdit {
  path?: string
  old_text: string
  new_text: string
  /** The version it starts from. */
  head: number
}

/** The longest line of prose in a Markdown text: not a heading, list, table, quote or fence. */
function proseLine(text: string): string | null {
  const lines = text.split('\n').filter((line) => /^[A-Za-z]/.test(line.trim()))
  return lines.sort((a, b) => b.length - a.length)[0] ?? null
}

/** A unique heading or paragraph snippet in an HTML text so `edits` always matches once. */
function htmlEdit(html: string, suffix: string): { old_text: string; new_text: string } | null {
  for (const m of html.matchAll(/<(h1|h2|p)([^>]*)>([^<]{3,})<\/\1>/gi)) {
    const full = m[0]!
    if (html.indexOf(full) === html.lastIndexOf(full)) {
      return { old_text: full, new_text: `<${m[1]}${m[2]}>${m[3]}${suffix}</${m[1]}>` }
    }
  }
  return null
}

/**
 * The edit a streamed write makes, by kind: a paragraph of a document, the last slide title of
 * a deck, two cells of a sheet's row, the words of a page, or the words of a canvas's last frame.
 * Null when nothing fits.
 */
async function streamedEdit(
  read: Call,
  id: string,
  frame: string | null = null,
): Promise<StreamedEdit | null> {
  const first = await read('read_artifact', { id })
  if (first.isError) return null
  const edit = await editOf(read, id, first.value, frame)
  return edit ? { ...edit, head: Number(first.value.head) } : null
}

async function resolveCanvasFrame(
  read: Call,
  id: string,
  frame: string | null,
): Promise<string | null> {
  const doc = await read('read_artifact', { id, path: 'canvas.json' })
  if (doc.isError) return null
  const pages = (
    JSON.parse(String(doc.value.text ?? '{}')) as {
      pages?: { id?: string; name?: string; file: string }[]
    }
  ).pages
  if (!pages || pages.length === 0) return null
  if (!frame) return pages.at(-1)?.file ?? null
  return (
    pages.find((p) => p.file === frame || p.id === frame || p.name === frame)?.file ??
    pages.at(-1)?.file ??
    null
  )
}

async function editOf(
  read: Call,
  id: string,
  value: Record<string, unknown>,
  frame: string | null = null,
): Promise<Omit<StreamedEdit, 'head'> | null> {
  const type = value.type
  const text = String(value.text ?? '')
  const files = (value.files as { path: string }[] | undefined) ?? []
  if (type === 'document') {
    const line = proseLine(text)
    return line
      ? { old_text: line, new_text: `${line} Each piece arrives as it is written, word by word.` }
      : null
  }
  if (type === 'slides') {
    const words = [...text.matchAll(/"title": "([^"]{3,})"/g)].at(-1)?.[1]
    return words
      ? { old_text: `"${words}"`, new_text: `"${words}, and now it says a little more"` }
      : null
  }
  if (type === 'diagram') return diagramEdit(text)
  if (type === 'sheet') {
    const m = /"([A-Z]+)(\d+)": \{\s*"v": (\d+),[^}]*\},\s*"([A-Z]+)\2": \{\s*"v": (\d+)/.exec(text)
    if (!m) return null
    const raised = m[0]
      .replace(`"v": ${m[3]}`, `"v": ${Number(m[3]) + 1250}`)
      .replace(new RegExp(`"v": ${m[5]}$`), `"v": ${Number(m[5]) + 2400}`)
    return { old_text: m[0], new_text: raised }
  }
  const canvas = files.find((f) => f.path === 'canvas.json')
  if (canvas) {
    const file = await resolveCanvasFrame(read, id, frame)
    if (!file) return null
    const frameDoc = await read('read_artifact', { id, path: file })
    const edit = htmlEdit(String(frameDoc.value.text ?? ''), ', drawn again')
    return edit ? { path: file, ...edit } : null
  }
  return htmlEdit(text, ', rewritten while you watch it change')
}

/** What a `--from` folder's `artifact.json` may say. */
interface FolderSpec {
  title?: unknown
  capabilities?: unknown
  type?: unknown
}

const SPEC_FILE = 'artifact.json'

/**
 * The call that makes an artifact of `folder`, inside the session's working folder: its
 * `artifact.json` names the title and what it declares or the type it is made from, and every
 * other file, hidden ones aside, is one of its files, which the host reads from the folder.
 */
async function folderCall(
  cwd: string,
  folder: string,
): Promise<{ name: string; args: Record<string, unknown> }> {
  const root = path.resolve(cwd, folder)
  const spec = JSON.parse(
    await readFile(path.join(root, SPEC_FILE), 'utf8').catch(() => '{}'),
  ) as FolderSpec
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
    .filter((rel) => rel !== SPEC_FILE && !rel.split(path.sep).some((part) => part.startsWith('.')))
    .sort()
    .map((rel) => ({ path: rel.split(path.sep).join('/'), source: path.join(root, rel) }))
  const title = typeof spec.title === 'string' ? spec.title : path.basename(root)
  if (
    spec.type === 'document' ||
    spec.type === 'slides' ||
    spec.type === 'sheet' ||
    spec.type === 'diagram'
  ) {
    return { name: 'create_artifact_from_type', args: { type: spec.type, title, files } }
  }
  const capabilities = Array.isArray(spec.capabilities) ? { capabilities: spec.capabilities } : {}
  return { name: 'create_artifact', args: { title, files, ...capabilities } }
}

interface CallResult {
  text: string
  value: Record<string, unknown>
  isError: boolean
}

type Call = (name: string, args: Record<string, unknown>) => Promise<CallResult>

function kettu(servers: readonly McpServer[]): Extract<McpServer, { type: 'http' }> | null {
  for (const server of servers) {
    if ('type' in server && server.type === 'http' && server.name.startsWith('kettu')) {
      return server
    }
  }
  return null
}

/** "Fake report" as the artifacts service lists it, or null before it is made. */
async function findReport(call: Call): Promise<{ id: string; version: number } | null> {
  const listed = await call('list_artifacts', { query: 'Fake report' })
  return (listed.value.artifacts as { id: string; version: number }[] | undefined)?.[0] ?? null
}

async function say(turn: Turn, text: string): Promise<void> {
  await turn.send({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text },
    messageId: turn.messageId(),
  })
}

/**
 * `/artifacts` makes "Fake canvas" in the project, or changes the one there with an edit, then
 * reads it back; `/artifacts --read <id>` reads that artifact, and `/artifacts --site <image>`
 * makes "Fake site" of several files, the image read by the host from the project; `--type
 * document` or `--type slides` makes "Fake report" or "Fake deck" from that type, with the
 * `--site` image in it when given, and `--type document` run again revises "Fake report" in a new
 * version; `--type sheet` makes "Fake sheet", and run again raises one of its numbers in a new
 * version; `--type diagram` makes "Fake refund flow" from Mermaid, and run again changes the words of
 * one step. `--from <folder>`, which may repeat, makes one artifact of each
 * folder of the project: an `artifact.json` there may give `title`, `capabilities` and `type`, and
 * every other file is one of its files. Each call shows as a tool call named as Claude Code names MCP
 * tools, and the reply lists what each call returned, or for `--from` names what it made, as an
 * agent would. `--write <id>` changes that artifact with one edit whose arguments stream in pieces
 * `--every` ms apart, carried in each update's `_meta`, so Kettu shows where it writes as it does
 * for Claude Code. With `--until-cancel` the turn runs on after the reply until it is cancelled,
 * whatever the pace.
 *
 * Every call names its session in `_meta`, as OpenCode's do. `--child <id>` makes the calls a
 * subagent's: its tool calls come on this session with OpenCode's child-session `_meta`, and the
 * calls name the child. `--meta <id>` names another session instead, and `--meta none` none.
 * `--execute` makes every call from one `execute` tool call, as OpenCode's Code Mode does, and
 * writes the canvas once more after making or changing it.
 */
export const artifacts: Scenario = async (turn) => {
  const server = kettu(turn.session.mcpServers)
  if (!server) {
    await say(turn, 'This session has no artifacts service.')
    return 'end_turn'
  }
  const [{ Client }, { StreamableHTTPClientTransport }] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
  ])
  const client = new Client({ name: 'fake-agent', version: '0.1.0' })
  const headers = Object.fromEntries(server.headers.map((h) => [h.name, h.value]))
  await client.connect(
    new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }),
  )
  const lines: string[] = []
  // A reply in place of the list of what each call returned.
  let reply: string | null = null
  let report: { id: string; version: number } | null
  const { child } = turn.options
  const named = turn.options.meta ?? child ?? turn.session.id
  const meta = named === 'none' ? undefined : { 'ai.opencode/sessionID': named }
  // OpenCode sends a subagent's updates on the session it runs under, marked as the child's.
  const childMeta = child
    ? { 'opencode/child-session': { id: child, parentID: turn.session.id, depth: 1 } }
    : undefined
  let n = 0
  const { execute } = turn.options
  const codeCallId = `execute-${turn.session.turns}`
  if (execute) {
    await turn.send({
      sessionUpdate: 'tool_call',
      toolCallId: codeCallId,
      title: 'execute',
      kind: 'other',
      status: 'in_progress',
      rawInput: { code: 'await tools.kettu.create_artifact({ ... })' },
    })
  }
  const call: Call = async (name, args) => {
    const id = `${server.name}-${turn.session.turns}-${++n}`
    const toolCallId = child ? `${child}:${id}` : id
    if (execute) {
      const result = await client.callTool({
        name,
        arguments: args,
        ...(meta ? { _meta: meta } : {}),
      })
      const content = result.content as { type: string; text?: string }[]
      const text = content.find((block) => block.type === 'text')?.text ?? ''
      lines.push(`${name}: ${text}`)
      return {
        text,
        value: (result.structuredContent ?? {}) as Record<string, unknown>,
        isError: result.isError === true,
      }
    }
    await turn.send({
      sessionUpdate: 'tool_call',
      toolCallId,
      title: `mcp__${server.name}__${name}`,
      kind: 'other',
      status: 'in_progress',
      rawInput: args,
      ...(childMeta ? { _meta: childMeta } : {}),
    })
    let text: string
    let value: Record<string, unknown> = {}
    let isError: boolean
    try {
      const result = await client.callTool({
        name,
        arguments: args,
        ...(meta ? { _meta: meta } : {}),
      })
      const content = result.content as { type: string; text?: string }[]
      text = content.find((block) => block.type === 'text')?.text ?? ''
      value = (result.structuredContent ?? {}) as Record<string, unknown>
      isError = result.isError === true
    } catch (error) {
      text = (error as Error).message
      isError = true
    }
    await turn.send({
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: isError ? 'failed' : 'completed',
      content: [{ type: 'content', content: { type: 'text', text } }],
      ...(childMeta ? { _meta: childMeta } : {}),
    })
    lines.push(`${name}: ${text}`)
    return { text, value, isError }
  }
  // One update_artifact whose arguments arrive in pieces, as Claude Code streams them, slowest in
  // the text it writes; the call runs once they are whole.
  const streamWrite = async (args: Record<string, unknown>): Promise<CallResult> => {
    // Unique across sessions, as a real agent's call ids are: Kettu tells calls apart by them.
    const toolCallId = `${turn.session.id}-${turn.session.turns}-${++n}`
    const json = JSON.stringify(args)
    const key = '"new_text":"'
    const writes = json.lastIndexOf(key) + key.length
    const piece = (sent: string, phase: 'delta' | 'done' | 'failed') =>
      turn.send({
        sessionUpdate: 'tool_call_update',
        toolCallId,
        _meta: { [STREAMED_ARGUMENTS]: { tool: 'update_artifact', json: sent, phase } },
      })
    await turn.send({
      sessionUpdate: 'tool_call',
      toolCallId,
      title: `mcp__${server.name}__update_artifact`,
      kind: 'other',
      status: 'pending',
    })
    for (let end = 0; end < json.length;) {
      end = Math.min(json.length, end + (end < writes ? 24 : 3))
      await piece(json.slice(0, end), 'delta')
      await turn.sleep(turn.options.everyMs)
      if (turn.signal.aborted) {
        await piece(json.slice(0, end), 'failed')
        return { text: 'Cancelled.', value: {}, isError: true }
      }
    }
    await piece(json, 'done')
    await turn.send({
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: 'in_progress',
      rawInput: args,
    })
    let text: string
    let isError: boolean
    try {
      const latest = await call('read_artifact', { id: String(args.id) })
      const freshArgs =
        !latest.isError && typeof latest.value.head === 'number'
          ? { ...args, base_version: latest.value.head }
          : args
      const result = await client.callTool({ name: 'update_artifact', arguments: freshArgs })
      const content = result.content as { type: string; text?: string }[]
      text = content.find((block) => block.type === 'text')?.text ?? ''
      isError = result.isError === true
    } catch (error) {
      text = (error as Error).message
      isError = true
    }
    if (isError) await piece(json, 'failed')
    await turn.send({
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: isError ? 'failed' : 'completed',
      content: [{ type: 'content', content: { type: 'text', text } }],
    })
    lines.push(`update_artifact: ${text}`)
    return { text, value: {}, isError }
  }
  try {
    const { read, site, type, from, write, frame } = turn.options
    const batchPrompt =
      !write && !read && from.length === 0 && !type && !site
        ? parseCommentBatchPrompt(turn.text)
        : null
    if (batchPrompt) {
      const outcome = await runCommentBatch(turn, call, batchPrompt)
      if (outcome.cancelled) return 'cancelled'
      reply = outcome.reply
    } else if (write) {
      const found = await streamedEdit(call, write, frame)
      const result = found
        ? await streamWrite({
            id: write,
            base_version: found.head,
            note: 'A streamed write',
            edits: [
              {
                ...(found.path ? { path: found.path } : {}),
                old_text: found.old_text,
                new_text: found.new_text,
              },
            ],
          })
        : null
      reply = !result
        ? 'Found nothing to write in it.'
        : result.isError
          ? `Could not write it: ${result.text}`
          : 'Wrote it.'
    } else if (read) {
      if (frame) {
        const file = await resolveCanvasFrame(call, read, frame)
        await call('read_artifact', file ? { id: read, path: file } : { id: read })
      } else {
        await call('read_artifact', { id: read })
      }
    } else if (from.length > 0) {
      const made: string[] = []
      const failed: string[] = []
      for (const folder of from) {
        try {
          const next = await folderCall(turn.session.cwd, folder)
          const result = await call(next.name, next.args)
          if (result.isError) failed.push(`Could not make ${folder}: ${result.text}`)
          else made.push(String(next.args.title))
        } catch (error) {
          failed.push(`Could not make ${folder}: ${(error as Error).message}`)
        }
      }
      reply = [
        made.length > 0
          ? `Made ${made.length === 1 ? 'one artifact' : `${made.length} artifacts`}: ${made.join(', ')}.`
          : 'Made no artifact.',
        ...failed,
      ].join('\n')
    } else if (type === 'sheet') {
      await call('read_artifact_type', { type })
      const listed = await call('list_artifacts', { query: 'Fake sheet' })
      const found = (listed.value.artifacts as { id: string; version: number }[] | undefined)?.[0]
      const result = found
        ? await call('update_artifact', {
            id: found.id,
            base_version: found.version,
            files: [{ path: 'workbook.json', content: workbookWith(true) }],
          })
        : await call('create_artifact_from_type', {
            type,
            title: 'Fake sheet',
            files: [{ path: 'workbook.json', content: workbookWith(false) }],
          })
      reply = result.isError ? `Could not write the sheet: ${result.text}` : 'Wrote Fake sheet.'
    } else if (type === 'diagram') {
      await call('read_artifact_type', { type })
      const listed = await call('list_artifacts', { query: DIAGRAM_TITLE })
      const found = (listed.value.artifacts as { id: string; version: number }[] | undefined)?.[0]
      const text = found ? await call('read_artifact', { id: found.id }) : null
      const edit = text ? diagramEdit(String(text.value.text ?? '')) : null
      const result = found
        ? await call('update_artifact', {
            id: found.id,
            base_version: found.version,
            edits: edit ? [edit] : [],
          })
        : await call('create_artifact_from_type', {
            type,
            title: DIAGRAM_TITLE,
            files: DIAGRAM_FILES,
          })
      reply = result.isError ? `Could not write the diagram: ${result.text}` : result.text
    } else if (type === 'document' && !site && (report = await findReport(call))) {
      const result = await call('update_artifact', {
        id: report.id,
        base_version: report.version,
        edits: [
          { old_text: '> A quote,', new_text: `> A quote, revised in v${report.version + 1},` },
        ],
        note: `Revision ${report.version + 1}`,
      })
      reply = result.isError
        ? `Could not revise the report: ${result.text}`
        : 'Revised Fake report.'
    } else if (type) {
      await call('list_artifact_types', {})
      await call('read_artifact_type', { type })
      const picture = site ? `images/${site.split(/[\\/]/).at(-1) ?? 'image'}` : null
      const content =
        type === 'slides'
          ? { path: 'slides.json', content: JSON.stringify(deckWith(picture), null, 2) }
          : { path: 'document.md', content: documentWith(picture) }
      const created = await call('create_artifact_from_type', {
        type,
        title: type === 'slides' ? 'Fake deck' : 'Fake report',
        files: picture ? [content, { path: picture, source: site }] : [content],
      })
      if (!created.isError) await call('read_artifact', { id: String(created.value.id) })
    } else if (site) {
      const created = await call('create_artifact', { title: SITE_TITLE, files: siteFiles(site) })
      if (!created.isError) await call('read_artifact', { id: String(created.value.id) })
    } else {
      const listed = await call('list_artifacts', { query: CANVAS_TITLE })
      const found = (listed.value.artifacts as { id: string; version: number }[] | undefined)?.[0]
      let id: string
      if (found) {
        id = found.id
        await call('update_artifact', {
          id,
          base_version: found.version,
          edits: [
            {
              old_text: `revision ${found.version}<`,
              new_text: `revision ${found.version + 1}<`,
            },
          ],
          note: `Revision ${found.version + 1}`,
        })
      } else {
        const created = await call('create_artifact', { title: CANVAS_TITLE, html: CANVAS })
        id = String(created.value.id)
      }
      if (execute) {
        const { value } = await call('read_artifact', { id })
        const version = Number(value.version)
        await call('update_artifact', {
          id,
          base_version: version,
          edits: [{ old_text: `revision ${version}<`, new_text: `revision ${version + 1}<` }],
          note: `Revision ${version + 1}`,
        })
      }
      const back = await call('read_artifact', { id })
      const html = String(back.value.text ?? '')
      lines.push(`html: ${/revision \d+/.exec(html)?.[0] ?? 'no revision'}`)
    }
    if (execute) {
      await turn.send({
        sessionUpdate: 'tool_call_update',
        toolCallId: codeCallId,
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: lines.join('\n') } }],
      })
    }
  } finally {
    await client.close()
  }
  await say(turn, reply ?? lines.join('\n'))
  if (!turn.options.untilCancel) return 'end_turn'
  await new Promise<void>((resolve) => {
    if (turn.signal.aborted) resolve()
    else turn.signal.addEventListener('abort', () => resolve(), { once: true })
  })
  return 'cancelled'
}
