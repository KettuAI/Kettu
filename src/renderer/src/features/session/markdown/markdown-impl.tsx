import { parseArtifactLink } from '@shared/artifact-links'
import {
  createContext,
  isValidElement,
  memo,
  startTransition,
  useContext,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from 'react'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { useChunkWindow } from './chunk-window'
import { createCodePlugin } from './code-plugin'
import { Tick02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import {
  Block,
  defaultComponents,
  Streamdown,
  type BlockProps,
  type Components,
  type ExtraProps,
} from 'streamdown'
import { useTranslation } from 'react-i18next'
import { githubIssueUrl } from '@shared/git'
import { parseInlineCodeWebUrl } from '@shared/inline-code-url'
import { fenceBareJson } from '@shared/markdown-bare-json'
import {
  BoundedTextLruCache,
  MARKDOWN_BLOCKS_CACHE_CHARS,
  MARKDOWN_BLOCKS_CACHE_ENTRIES,
  MARKDOWN_CHUNKS_CACHE_CHARS,
  MARKDOWN_CHUNKS_CACHE_ENTRIES,
  MARKDOWN_PREPROCESS_CACHE_CHARS,
  MARKDOWN_PREPROCESS_CACHE_ENTRIES,
  MARKDOWN_SLICES_CACHE_CHARS,
  MARKDOWN_SLICES_CACHE_ENTRIES,
} from '@shared/markdown-cache'
import { resolveMarkdownContainCutoff, syncMarkdownChunkAttributes } from '@shared/markdown-chunks'
import type { IconGapProps } from '@shared/markdown-icon-link-gap'
import { remoteImageLabel } from '@shared/markdown-image-label'
import { isWebImage, WEB_IMAGE_ATTR } from '@shared/markdown-web-images'
import { shouldPreserveFileLinkLabel } from '@shared/reply-file-link'
import { isBareThreadRefLabel, parseInlineThreadRef, parseThreadRefLink } from '@shared/thread-refs'
import {
  INITIAL_PROGRESSIVE_MARKDOWN_CHUNKS,
  nextProgressiveChunkCount,
  splitLongSettledChunk,
  type SettledMarkdownSlice,
} from '@shared/thought-disclosure'
import { Kbd } from '@renderer/components/ui/kbd'
import { AgentFileLink, FileLink, OutsideFileLink } from '@renderer/features/files/file-link'
import {
  FileRefPendingEffect,
  FileRefsSnapshotContext,
  mightBeOutsideOrAgentPath,
  PreviewFileContext,
  ProjectPathContext,
  resolveFileRefInSnapshot,
  UNPROVIDED_FILE_REFS,
  useAgentFileRef,
  useFileRef,
  useOutsideFile,
  type FileRef,
} from '@renderer/features/files/file-refs'
import { PreviewImage } from '@renderer/features/files/preview-image'
import { useProjectRepository } from '@renderer/features/git/gh-reference-data'
import { ConfirmedLink } from '@renderer/features/session/link-confirm'
import { SessionIdContext } from '@renderer/features/session/media/grants'
import { LocalMedia, MediaRows } from '@renderer/features/session/media/local-media'
import { MediaGrid } from '@renderer/features/session/media/media-grid'
import { useNearView } from '@renderer/features/session/media/near-view'
import {
  NamedMedia,
  NamedMediaContext,
  namedMedia,
  type MediaClaim,
} from '@renderer/features/session/media/named'
import { WebImage } from '@renderer/features/session/media/web-image'
import { holdCutOffElement } from '@renderer/features/session/reading-position'
import { HAN } from '@renderer/lib/han'
import { cn } from '@renderer/lib/utils'
import { usePrefersReducedMotion } from '@renderer/stores/settings'
import { Blockquote } from './alert'
import { parseMarkdownBlocks, splitIntoChunks, type Chunks } from './chunks'
import { codeThemeInput, useCodeThemes, type CodeThemes } from './code-themes'
import { InlineImage } from './inline-image'
import { TOO_LARGE_IMAGE } from './inline-images'
import { localImageTarget, parseImageDimension, pictureRun, spacedImages } from './local-images'
import { ArtifactLink } from './artifact-link'
import { INCOMPLETE_LINK, localTarget, unopenedTarget } from './local-links'
import { bareReferenceNumber } from './github-refs'
import { preprocessMarkdown, type PreprocessedMarkdown } from './preprocess'
import {
  loadDisplayTexValidator,
  loadedDisplayTexValidator,
  type DisplayTexValidator,
} from './tex-loader'
import './reveal.css'
import { createRevealMarks, type Handover, type RevealMarks } from './reveal-marks'
import { playReveals, REVEAL_FADE_MS } from './reveal-motion'
import { sameByNode } from './same-node'
import { useSmoothStream } from './smooth-stream'
import { rehypePlugins } from './rehype'
import { cjkPlugin, remarkDocumentPlugins, remarkPlugins } from './remark'
import { BlockCode } from './code-frame'
import { MarkdownTable, ReplyMarkdownTable } from './markdown-table'
import { SessionRef } from './session-ref'
import { InsideLink, InTable, LiveContext, ReplyContext, WritingContext } from './live'
import { LongId, CellCode } from './long-id'
import { LONG_ID_TAG } from './table-ids'
import type { MarkdownProps } from './index'

// KaTeX, its styles and fonts load with the first formula, not with every reply.
const InlineMath = lazyPart(() => import('./math').then((m) => ({ default: m.InlineMath })))

// Fenced blocks go through BlockCode, which picks maths, SVG, diagrams or code by language.
function createPlugins({ light, dark }: CodeThemes) {
  return {
    code: createCodePlugin({ themes: [codeThemeInput(light), codeThemeInput(dark)] }),
    cjk: cjkPlugin,
  }
}

type Plugins = ReturnType<typeof createPlugins>

// One set per pair of code themes, shared by every chunk: Streamdown's context depends on it, and
// a new object would re-render every code block. Keep only the latest couple of theme pairs.
const MAX_THEME_PLUGIN_SETS = 2
const pluginsByThemes = new Map<string, Plugins>()

function pluginsFor(themes: CodeThemes): Plugins {
  const key = `${themes.light} ${themes.dark}`
  let plugins = pluginsByThemes.get(key)
  if (plugins) {
    pluginsByThemes.delete(key)
    pluginsByThemes.set(key, plugins)
    return plugins
  }
  plugins = createPlugins(themes)
  pluginsByThemes.set(key, plugins)
  if (pluginsByThemes.size > MAX_THEME_PLUGIN_SETS) {
    pluginsByThemes.delete(pluginsByThemes.keys().next().value!)
  }
  return plugins
}

const DefaultImage = defaultComponents.img
const DefaultParagraph = defaultComponents.p
const DefaultListItem = defaultComponents.li

function isWebLink(href: string): boolean {
  const protocol = URL.parse(href)?.protocol
  return protocol === 'http:' || protocol === 'https:'
}

function hasCodeElement(node: ExtraProps['node']): boolean {
  if (!node?.children) return false
  for (const child of node.children) {
    if (child.type === 'element' && (child.tagName === 'code' || hasCodeElement(child))) {
      return true
    }
  }
  return false
}

function iconGapProps(props: IconGapProps): IconGapProps {
  return {
    'data-icon-gap-start': props['data-icon-gap-start'] === '' ? '' : undefined,
    'data-icon-gap-end': props['data-icon-gap-end'] === '' ? '' : undefined,
  }
}

/** A `#12` in a reply: an issue or pull request of the project's own GitHub repository. */
function BareReference({
  number,
  children,
  'data-icon-gap-start': iconGapStart,
  'data-icon-gap-end': iconGapEnd,
}: { number: number; children: ReactNode } & IconGapProps) {
  const repo = useProjectRepository()
  if (!repo) return children
  return (
    <ConfirmedLink
      url={githubIssueUrl(repo.owner, repo.repo, number)}
      data-icon-gap-start={iconGapStart}
      data-icon-gap-end={iconGapEnd}
    >
      {children}
    </ConfirmedLink>
  )
}

/** A link to a session or request this window does not list: its words, and why it opens nothing. */
function UnlistedRef({ children }: { children: ReactNode }) {
  const { t } = useTranslation('session')
  return (
    <span title={t('threadRef.gone')} className="text-secondary">
      <InsideLink value>{children}</InsideLink>
    </span>
  )
}

function renderLinkBody(
  props: ComponentProps<'a'> & ExtraProps & IconGapProps,
  raw: string,
  gap: IconGapProps,
  local: string | null,
  href: string,
  file: (FileRef & { projectPath: string }) | null,
  own: ReturnType<typeof useAgentFileRef>,
  outside: ReturnType<typeof useOutsideFile>,
) {
  const labelText = textOf(props.children)
  if (file) {
    const customLabel = shouldPreserveFileLinkLabel(labelText, {
      path: file.path,
      rawHref: href,
    }) ? (
      <InsideLink value>{props.children}</InsideLink>
    ) : undefined
    return <FileLink file={file} label={customLabel} {...gap} />
  }
  if (own) {
    const customLabel = shouldPreserveFileLinkLabel(labelText, {
      path: own.path,
      rawHref: local ?? raw,
    }) ? (
      <InsideLink value>{props.children}</InsideLink>
    ) : undefined
    return <AgentFileLink file={own} label={customLabel} {...gap} />
  }
  if (outside) {
    const customLabel = shouldPreserveFileLinkLabel(labelText, {
      path: outside.path,
      rawHref: href,
    }) ? (
      <InsideLink value>{props.children}</InsideLink>
    ) : undefined
    return <OutsideFileLink file={outside} label={customLabel} {...gap} />
  }
  // Any other local path has nowhere to go, and main opens nothing but web links.
  if (local !== null) {
    return (
      <span title={local}>
        <InsideLink value>{props.children}</InsideLink>
      </span>
    )
  }
  const unopened = unopenedTarget(raw)
  const artifact = unopened !== null ? parseArtifactLink(unopened) : null
  if (artifact) {
    return (
      <ArtifactLink location={artifact} {...gap}>
        {props.children}
      </ArtifactLink>
    )
  }
  const threadRef = unopened !== null ? parseThreadRefLink(unopened) : null
  if (threadRef) {
    const bare = isBareThreadRefLabel(labelText, threadRef)
    return (
      <SessionRef
        target={threadRef}
        label={bare ? undefined : props.children}
        fallback={<UnlistedRef>{labelText.trim() ? props.children : threadRef.id}</UnlistedRef>}
        {...gap}
      />
    )
  }
  if (unopened !== null) {
    return (
      <span title={unopened}>
        <InsideLink value>{props.children}</InsideLink>
      </span>
    )
  }
  // A link still streaming in, drawn as a link that opens nothing.
  if (raw === INCOMPLETE_LINK) {
    return (
      <span className="thread-link">
        <InsideLink value>{props.children}</InsideLink>
      </span>
    )
  }
  const bare = bareReferenceNumber(raw)
  if (bare !== null) {
    return (
      <BareReference number={bare} {...gap}>
        {props.children}
      </BareReference>
    )
  }
  if (!isWebLink(raw)) {
    return (
      <span title={raw}>
        <InsideLink value>{props.children}</InsideLink>
      </span>
    )
  }
  return (
    <ConfirmedLink url={raw} preserveText={hasCodeElement(props.node)} {...gap}>
      {props.children}
    </ConfirmedLink>
  )
}

function LocalLinkFallback({
  props,
  raw,
  gap,
  local,
  href,
}: {
  props: ComponentProps<'a'> & ExtraProps & IconGapProps
  raw: string
  gap: IconGapProps
  local: string
  href: string
}) {
  const own = useAgentFileRef(local)
  const outside = useOutsideFile(own ? null : local, true)
  return renderLinkBody(props, raw, gap, local, href, null, own, outside)
}

function StandaloneLink(props: ComponentProps<'a'> & ExtraProps & IconGapProps) {
  const raw = typeof props.href === 'string' ? props.href : ''
  const gap = iconGapProps(props)
  const local = localTarget(raw)
  const href = local ?? raw
  const file = useFileRef(href, true)
  if (!file && local !== null && mightBeOutsideOrAgentPath(local)) {
    return <LocalLinkFallback props={props} raw={raw} gap={gap} local={local} href={href} />
  }
  return renderLinkBody(props, raw, gap, local, href, file, null, null)
}

/** A link: a project file, or a web link with its site's icon. */
export function Link(props: ComponentProps<'a'> & ExtraProps & IconGapProps) {
  const snapshot = useContext(FileRefsSnapshotContext)
  if (snapshot === UNPROVIDED_FILE_REFS) {
    return <StandaloneLink {...props} />
  }
  const raw = typeof props.href === 'string' ? props.href : ''
  const gap = iconGapProps(props)
  const local = localTarget(raw)
  const href = local ?? raw
  const lookup = resolveFileRefInSnapshot(href, true, snapshot)
  const pending = lookup.unindexedInlineRoots !== '' || lookup.pendingLinkChecks !== ''
  const body =
    !lookup.ref && local !== null && mightBeOutsideOrAgentPath(local) ? (
      <LocalLinkFallback props={props} raw={raw} gap={gap} local={local} href={href} />
    ) : (
      renderLinkBody(props, raw, gap, local, href, lookup.ref, null, null)
    )
  if (!pending) return body
  return (
    <>
      <FileRefPendingEffect
        unindexedInlineRoots={lookup.unindexedInlineRoots}
        pendingLinkChecks={lookup.pendingLinkChecks}
      />
      {body}
    </>
  )
}

/**
 * An image: a local file from the media scheme, in the Files pane's preview a project file found
 * from the previewed file's folder, a remote one as a box to load it from, or among words as a link
 * named by its alt text, since the CSP loads nothing remote, one written into the text (inline-images.ts), or a `blob:` picture as
 * it comes. Anything else, such as `//host/x.png`, would resolve against the page, so it stays text.
 */
function MarkdownImage(props: ComponentProps<'img'> & ExtraProps) {
  const preview = useContext(PreviewFileContext)
  const session = useContext(SessionIdContext)
  const src = typeof props.src === 'string' ? props.src : ''
  const local = localImageTarget(src)
  const width = parseImageDimension(props.width)
  const height = parseImageDimension(props.height)
  const heightPx = height?.unit === 'px' ? height : null
  if (local !== null && preview) {
    return (
      <PreviewImage
        key={local}
        file={preview}
        written={local}
        alt={props.alt ?? ''}
        width={width}
        height={heightPx}
      />
    )
  }
  if (local !== null) {
    return (
      <LocalMedia
        key={local}
        path={local}
        origin="image"
        alt={props.alt ?? ''}
        imageWidth={width}
        imageHeight={heightPx?.value}
      />
    )
  }
  const remote = remoteImageLabel(src, props.alt)
  if (remote !== null) {
    if (session !== null && WEB_IMAGE_ATTR in props) {
      return (
        <WebImage
          key={src}
          sessionId={session}
          url={src}
          alt={props.alt?.trim() ?? ''}
          maxWidth={width}
          maxHeight={heightPx?.value}
        />
      )
    }
    // No card of its page, since reading one asks the site for the picture.
    return (
      <ConfirmedLink url={src} preview={false}>
        {remote}
      </ConfirmedLink>
    )
  }
  if (src === TOO_LARGE_IMAGE || src.startsWith('data:')) {
    return (
      <InlineImage
        key={src}
        src={src === TOO_LARGE_IMAGE ? null : src}
        alt={props.alt ?? ''}
        title={props.title}
        width={width}
        height={heightPx}
      />
    )
  }
  if (/^blob:/i.test(src)) return <DefaultImage {...props} />
  return <span title={src}>{props.alt}</span>
}

// An explicit path on one line, the only inline code with spaces that can name a file.
const SPACED_PATH = /^(?:\/|~[\\/]|[a-z]:[\\/]|file:)[^\r\n]*$/i

function canBeInlineCodeRef(text: string): boolean {
  const trimmed = text.trim()
  if (
    trimmed === '' ||
    trimmed.includes('\0') ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('//')
  ) {
    return false
  }
  return !/\s/.test(trimmed) || SPACED_PATH.test(trimmed)
}

function PlainCode({ raw, className }: { raw: string; className?: string }) {
  const inTable = useContext(InTable)
  return (
    <code className={className} data-streamdown="inline-code">
      {inTable ? <CellCode text={raw} /> : raw}
    </code>
  )
}

function renderPlainInlineCode(raw: string, className?: string) {
  const webUrl = parseInlineCodeWebUrl(raw)
  if (webUrl !== null) {
    return (
      <ConfirmedLink url={webUrl} preserveText>
        {raw.trim()}
      </ConfirmedLink>
    )
  }
  const code = <PlainCode raw={raw} className={className} />
  const threadRef = parseInlineThreadRef(raw)
  return threadRef ? <SessionRef target={threadRef} fallback={code} /> : code
}

function OutsideInlineCodeRef({ raw, className }: { raw: string; className?: string }) {
  const outside = useOutsideFile(raw)
  if (outside) return <OutsideFileLink file={outside} />
  return renderPlainInlineCode(raw, className)
}

function StandaloneInlineCodeRef({ raw, className }: { raw: string; className?: string }) {
  const file = useFileRef(raw)
  if (file) return <FileLink file={file} />
  if (mightBeOutsideOrAgentPath(raw)) {
    return <OutsideInlineCodeRef raw={raw} className={className} />
  }
  return renderPlainInlineCode(raw, className)
}

function InlineCodeRef({ raw, className }: { raw: string; className?: string }) {
  const snapshot = useContext(FileRefsSnapshotContext)
  if (snapshot === UNPROVIDED_FILE_REFS) {
    return <StandaloneInlineCodeRef raw={raw} className={className} />
  }
  const lookup = resolveFileRefInSnapshot(raw, false, snapshot)
  const pending = lookup.unindexedInlineRoots !== '' || lookup.pendingLinkChecks !== ''
  const body = lookup.ref ? (
    <FileLink file={lookup.ref} />
  ) : mightBeOutsideOrAgentPath(raw) ? (
    <OutsideInlineCodeRef raw={raw} className={className} />
  ) : (
    renderPlainInlineCode(raw, className)
  )
  if (!pending) return body
  return (
    <>
      <FileRefPendingEffect
        unindexedInlineRoots={lookup.unindexedInlineRoots}
        pendingLinkChecks={lookup.pendingLinkChecks}
      />
      {body}
    </>
  )
}

/**
 * Inline code: a formula, a project file chip, a full-span web URL, the id of a session or request
 * this window lists, or plain code (plain inside links).
 */
export function InlineCode({
  className,
  children,
  'data-reveal': reveal,
}: ComponentProps<'code'> & ExtraProps & { 'data-reveal'?: string }) {
  const insideLink = useContext(InsideLink)
  const math = !!className?.includes('language-math')
  if (math) {
    const tex = textOf(children)
    return (
      <PartBoundary fallback={<code data-streamdown="inline-code">{tex}</code>}>
        <InlineMath tex={tex} reveal={reveal} />
      </PartBoundary>
    )
  }
  if (!insideLink && typeof children === 'string' && canBeInlineCodeRef(children)) {
    return <InlineCodeRef raw={children} className={className} />
  }
  return (
    <code className={className} data-streamdown="inline-code">
      {children}
    </code>
  )
}

/**
 * The media files a block's file references name, shown under it, each once per message and only
 * under the first block that names it.
 */
function MediaUnder({ node }: ExtraProps) {
  const named = useContext(NamedMediaContext)
  const projectPath = useContext(ProjectPathContext)
  const sessionId = useContext(SessionIdContext)
  if (!projectPath || !sessionId || !named) return null
  const paths = namedMedia(node, projectPath)
  if (paths.length === 0) return null
  return <MediaUnderClaim named={named} keyStr={paths.join('\0')} />
}

function MediaUnderClaim({ named, keyStr }: { named: NamedMedia; keyStr: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const [claim, setClaim] = useState<MediaClaim<Element> | null>(null)
  useSyncExternalStore(named.subscribe, named.getVersion)
  useLayoutEffect(() => {
    const at = ref.current
    if (!at || keyStr === '') return
    const next = { at, paths: keyStr.split('\0') }
    setClaim(next)
    return named.claim(next)
  }, [named, keyStr])
  const shown = claim ? named.shown(claim) : []
  const near = useNearView(ref, shown.length > 0)
  return (
    // Empty, a box of no height, until the host finds a file it names (globals.css).
    <div ref={ref} data-media-block="" className="flex flex-col items-start gap-3">
      <MediaRows paths={shown} near={near} />
    </div>
  )
}

function Paragraph(props: ComponentProps<'p'> & ExtraProps) {
  const projectPath = useContext(ProjectPathContext)
  const sessionId = useContext(SessionIdContext)
  // Outside a session the pictures cannot be read, so they stay their alt text.
  const pictures = projectPath && sessionId ? pictureRun(props.node, projectPath) : null
  if (pictures) {
    return (
      <div data-media-block="">
        <MediaGrid paths={pictures} images />
      </div>
    )
  }
  const { node, ...rest } = props
  return (
    <>
      {/* Streamdown's own leaves out the paragraph around a single image, and one on the web may
          be a line of text: the link to it, and why it did not load. */}
      {node?.children.some(isWebImage) ? <p {...rest} /> : <DefaultParagraph {...props} />}
      <MediaUnder node={node} />
    </>
  )
}

function ListItem({ children, ...props }: ComponentProps<'li'> & ExtraProps) {
  const taskChecked = props.node?.children?.some(
    (child) =>
      child.type === 'element' &&
      child.tagName === 'input' &&
      child.properties?.type === 'checkbox' &&
      Boolean(child.properties?.checked),
  )
  return (
    <DefaultListItem {...props} data-task-checked={taskChecked ? 'true' : undefined}>
      {children}
      <MediaUnder node={props.node} />
    </DefaultListItem>
  )
}

function Table(props: ComponentProps<'table'> & ExtraProps) {
  const reply = useContext(ReplyContext)
  return (
    <>
      {reply !== null ? (
        <ReplyMarkdownTable {...props} sessionId={reply} />
      ) : (
        <MarkdownTable {...props} />
      )}
      <MediaUnder node={props.node} />
    </>
  )
}

/** A task list's box: checked or not as the agent wrote it, and never something to click. */
function TaskCheckbox({ type, checked }: ComponentProps<'input'> & ExtraProps) {
  if (type !== 'checkbox') return null
  return (
    <span data-task-box="" role="checkbox" aria-checked={!!checked} aria-disabled>
      {checked && <HugeiconsIcon icon={Tick02Icon} strokeWidth={1.9} aria-hidden />}
    </span>
  )
}

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children)
  return ''
}

function Emphasis({ children, className }: ComponentProps<'em'> & ExtraProps) {
  return (
    <em className={className} data-cjk-emphasis={HAN.test(textOf(children)) ? '' : undefined}>
      {children}
    </em>
  )
}

/** A key from `<kbd>`, as the interface draws its shortcuts, sized to the prose. */
function Key({ children }: ComponentProps<'kbd'> & ExtraProps) {
  return (
    <Kbd className="pointer-events-auto h-auto min-h-[1.5em] min-w-[1.5em] px-[0.45em] text-[0.8667em] select-text">
      {children}
    </Kbd>
  )
}

function MarkedLongId({ children }: Record<string, unknown>) {
  return <LongId id={textOf(children as ReactNode)} />
}

// What can stand finished in a block that is still written draws again only when it says something
// new.
const components: Components = {
  a: memo(Link, sameByNode),
  img: memo(MarkdownImage, sameByNode),
  p: memo(Paragraph, sameByNode),
  li: memo(ListItem, sameByNode),
  tr: memo(defaultComponents.tr, sameByNode),
  th: memo(defaultComponents.th, sameByNode),
  td: memo(defaultComponents.td, sameByNode),
  table: Table,
  blockquote: Blockquote,
  code: BlockCode,
  inlineCode: InlineCode,
  input: TaskCheckbox,
  em: Emphasis,
  kbd: Key,
  [LONG_ID_TAG]: MarkedLongId,
}

// Sentinel masking `[` inside an unclosed streaming `\[...` tail while remend's link handler runs,
// so remend does not append `](streamdown:incomplete-link)` (which would also synthesize `\]` when
// the first `\` of a closing `\]` streams in).
const UNCLOSED_BRACKET_MATH_MASK = '\uE003'

function unclosedBracketMathIndex(text: string): number {
  let lastOpen = -1
  let unclosedBrackets = 0
  let unclosedLinkParens = 0
  let tickRun = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === '`') {
      let run = 1
      while (text[i + run] === '`') run++
      if (tickRun === 0) tickRun = run
      else if (tickRun === run) tickRun = 0
      i += run - 1
      continue
    }
    if (tickRun > 0) continue
    if (ch === '\\') {
      const next = text[i + 1]
      if (next === '[') {
        if (lastOpen === -1 && unclosedBrackets === 0 && unclosedLinkParens === 0) lastOpen = i
        i++
        continue
      }
      if (next === ']') {
        lastOpen = -1
        i++
        continue
      }
      if (next !== undefined) i++
      continue
    }
    if (lastOpen === -1) {
      if (ch === '[') unclosedBrackets++
      else if (ch === ']') {
        if (unclosedBrackets > 0) unclosedBrackets--
        if (text[i + 1] === '(') {
          unclosedLinkParens++
          i++
        }
      } else if (unclosedLinkParens > 0) {
        if (ch === '(') unclosedLinkParens++
        else if (ch === ')') unclosedLinkParens--
      }
    }
  }
  return lastOpen >= 0 && unclosedBrackets === 0 && unclosedLinkParens === 0 ? lastOpen : -1
}

// Leave unclosed `$$` and `\[` alone while streaming so partial display/inline formulas stay raw
// source instead of flashing back and forth between KaTeX and source on every token.
const REMEND: NonNullable<ComponentProps<typeof Streamdown>['remend']> = {
  katex: false,
  handlers: [
    {
      name: 'protect-unclosed-bracket-math',
      priority: 19,
      handle(text: string): string {
        if (!text.includes('\\[') || text.includes(UNCLOSED_BRACKET_MATH_MASK)) return text
        const at = unclosedBracketMathIndex(text)
        if (at < 0) return text
        return text.slice(0, at) + text.slice(at).replaceAll('[', UNCLOSED_BRACKET_MATH_MASK)
      },
    },
    {
      name: 'restore-unclosed-bracket-math',
      priority: 100,
      handle(text: string): string {
        return text.includes(UNCLOSED_BRACKET_MATH_MASK)
          ? text.replaceAll(UNCLOSED_BRACKET_MATH_MASK, '[')
          : text
      },
    },
  ],
}

// The link component opens links itself (web-link.tsx), so Streamdown's own check stays off.
const linkSafety = { enabled: false }

// The blocks and tables draw their own actions (code-frame.tsx, markdown-table.tsx).
const controls = false

/**
 * A finished text that is nothing but JSON as a code block, else null. One that finishes while
 * shown changes in a second pass before the paint, for its place in the thread to be read first.
 */
function useBareJson(
  markdown: string,
  finished: boolean,
  root: RefObject<HTMLElement | null>,
): string | null {
  const fenced = useMemo(() => (finished ? fenceBareJson(markdown) : null), [markdown, finished])
  const isJson = fenced !== null
  const [shown, setShown] = useState(isJson)
  const putBack = useRef<(() => void) | null>(null)
  if (shown && !isJson) setShown(false)
  useLayoutEffect(() => {
    if (!isJson) return
    if (!shown) {
      putBack.current = root.current && holdCutOffElement(root.current)
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the place is read from the DOM
      setShown(true)
      return
    }
    putBack.current?.()
    putBack.current = null
  }, [isJson, shown, root])
  return shown ? fenced : null
}

interface CachedPreprocess {
  output: string
  needsValidator: boolean
  validated: boolean
}

// Bounded cross-switch LRU caches for settled (non-live) Markdown transforms so unmounting and
// re-entering a session skips regex preprocessing, chunk splitting, and block parsing in O(1).
const settledPreprocessCache = new BoundedTextLruCache<CachedPreprocess>({
  maxEntries: MARKDOWN_PREPROCESS_CACHE_ENTRIES,
  maxChars: MARKDOWN_PREPROCESS_CACHE_CHARS,
})
const settledChunksCache = new BoundedTextLruCache<string[]>({
  maxEntries: MARKDOWN_CHUNKS_CACHE_ENTRIES,
  maxChars: MARKDOWN_CHUNKS_CACHE_CHARS,
})
const settledSlicesHardCache = new BoundedTextLruCache<readonly SettledMarkdownSlice[]>({
  maxEntries: MARKDOWN_SLICES_CACHE_ENTRIES,
  maxChars: MARKDOWN_SLICES_CACHE_CHARS,
})
const settledSlicesSoftCache = new BoundedTextLruCache<readonly SettledMarkdownSlice[]>({
  maxEntries: MARKDOWN_SLICES_CACHE_ENTRIES,
  maxChars: MARKDOWN_SLICES_CACHE_CHARS,
})
const settledBlocksCache = new BoundedTextLruCache<string[]>({
  maxEntries: MARKDOWN_BLOCKS_CACHE_ENTRIES,
  maxChars: MARKDOWN_BLOCKS_CACHE_CHARS,
})
const settledSpacedImagesCache = new BoundedTextLruCache<string>({
  maxEntries: MARKDOWN_BLOCKS_CACHE_ENTRIES,
  maxChars: MARKDOWN_BLOCKS_CACHE_CHARS,
})

// Small bounded cross-remount caches for actively streaming replies, keyed by append-only
// `textLineage` token and cleared as soon as streaming ends, so LRU-evicted streaming sessions
// resume incrementally instead of rescanning from offset 0 on remount.
const MAX_LIVE_CACHE_ENTRIES = 12
const livePreprocessCache = new Map<symbol, { rawHtml: boolean; result: PreprocessedMarkdown }>()
const liveChunksCache = new Map<symbol, Chunks>()

function rememberLive<V>(cache: Map<symbol, V>, key: symbol, value: V): void {
  cache.delete(key)
  cache.set(key, value)
  if (cache.size > MAX_LIVE_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

function canResumeAppendPrefix(prev: string, next: string): boolean {
  if (next.length < prev.length) return false
  if (prev.length === 0) return true
  return (
    next.charCodeAt(0) === prev.charCodeAt(0) &&
    next.charCodeAt(prev.length - 1) === prev.charCodeAt(prev.length - 1)
  )
}

const computeSettledChunks = (text: string): string[] => splitIntoChunks(text).chunks
const computeSettledSlicesHard = (text: string): readonly SettledMarkdownSlice[] =>
  splitLongSettledChunk(text, { hardBreaks: true })
const computeSettledSlicesSoft = (text: string): readonly SettledMarkdownSlice[] =>
  splitLongSettledChunk(text, { hardBreaks: false })
const parseSettledMarkdownBlocks = (text: string): string[] =>
  settledBlocksCache.getOrCompute(text, parseMarkdownBlocks)

function getSettledPreprocessed(
  markdown: string,
  validator: DisplayTexValidator | undefined,
): CachedPreprocess {
  const cached = settledPreprocessCache.get(markdown)
  if (cached && (!cached.needsValidator || cached.validated || validator === undefined)) {
    return cached
  }
  const result = preprocessMarkdown(markdown, false, undefined, false, validator)
  const entry: CachedPreprocess = {
    output: result.output,
    needsValidator: result.bareMath.needsValidator,
    validated: validator !== undefined,
  }
  const weight =
    result.output === markdown ? markdown.length : markdown.length + result.output.length
  settledPreprocessCache.set(markdown, entry, weight)
  return entry
}

/** Preprocessed markdown (`fenceInlineSvg` + `fenceBracketMath` + `fenceBareMath`), reusing settled prefixes while streaming and LRU-caching settled text across mounts. */
function usePreprocessedMarkdown(
  markdown: string,
  live: boolean,
  appendEpoch: number,
  rawHtml: boolean,
  textLineage?: symbol,
): { output: string; appendEpoch: number } {
  const [validator, setValidator] = useState<DisplayTexValidator | null>(loadedDisplayTexValidator)
  const activeValidator = validator ?? undefined
  const [liveState, setLiveState] = useState(() => {
    if (!live || !rawHtml) return null
    const cached = textLineage ? livePreprocessCache.get(textLineage) : undefined
    const canResume =
      cached !== undefined &&
      cached.rawHtml === rawHtml &&
      cached.result.live === true &&
      cached.result.bareMath.validate === activeValidator &&
      canResumeAppendPrefix(cached.result.markdown, markdown)
    return {
      inputEpoch: appendEpoch,
      outputEpoch: 0,
      rawHtml,
      result: preprocessMarkdown(
        markdown,
        true,
        canResume ? cached.result : undefined,
        canResume,
        activeValidator,
      ),
    }
  })

  let output = markdown
  let outputEpoch = appendEpoch
  let bareMathNeedsValidator = false
  let latestLiveResult: PreprocessedMarkdown | null = null

  if (rawHtml && !live) {
    const settled = getSettledPreprocessed(markdown, activeValidator)
    output = settled.output
    outputEpoch = 0
    bareMathNeedsValidator = settled.needsValidator
  } else if (rawHtml && live) {
    let current = liveState
    if (
      current === null ||
      !current.rawHtml ||
      current.result.markdown !== markdown ||
      current.result.live !== true ||
      current.inputEpoch !== appendEpoch ||
      current.result.bareMath.validate !== activeValidator
    ) {
      const prevResult = current?.result ?? null
      const validatorChanged = !prevResult || prevResult.bareMath.validate !== activeValidator
      const trustedAppend =
        current !== null &&
        prevResult !== null &&
        !validatorChanged &&
        current.rawHtml &&
        current.inputEpoch === appendEpoch &&
        markdown.length >= prevResult.markdown.length
      const result = preprocessMarkdown(
        markdown,
        true,
        trustedAppend ? prevResult : undefined,
        trustedAppend,
        activeValidator,
      )
      const nextOutputEpoch =
        current === null
          ? 0
          : trustedAppend &&
              !result.svg.active &&
              !result.math.active &&
              !result.bareMath.active &&
              !result.tableMath.active &&
              !prevResult.svg.active &&
              !prevResult.math.active &&
              !prevResult.bareMath.active &&
              !prevResult.tableMath.active
            ? current.outputEpoch
            : current.outputEpoch + 1
      current = { inputEpoch: appendEpoch, outputEpoch: nextOutputEpoch, rawHtml, result }
      setLiveState(current)
    }
    output = current.result.output
    outputEpoch = current.outputEpoch
    bareMathNeedsValidator = current.result.bareMath.needsValidator
    latestLiveResult = current.result
  }

  useEffect(() => {
    if (!textLineage) return
    if (live && rawHtml && latestLiveResult) {
      rememberLive(livePreprocessCache, textLineage, { rawHtml, result: latestLiveResult })
    } else if (!live) {
      livePreprocessCache.delete(textLineage)
    }
  }, [textLineage, live, rawHtml, latestLiveResult])

  const needsValidator = rawHtml && bareMathNeedsValidator && validator === null
  useEffect(() => {
    if (!needsValidator) return
    let mounted = true
    void loadDisplayTexValidator()
      .then((loaded) => {
        if (mounted) setValidator(() => loaded)
      })
      .catch(() => {})
    return () => {
      mounted = false
    }
  }, [needsValidator])
  return { output, appendEpoch: outputEpoch }
}

/** The text's chunks, LRU-cached when settled and reused incrementally while streaming. */
function useChunks(
  markdown: string,
  appendEpoch: number,
  live: boolean,
  textLineage?: symbol,
): string[] {
  const [split, setSplit] = useState(() => {
    if (!live) return null
    const cached = textLineage ? liveChunksCache.get(textLineage) : undefined
    // Verify settled prefixes via `trustedAppend = false` on cross-mount resume so any active
    // preprocessing fence rewrite at the tail stays safe while settled chunks reuse in O(n) memcmp.
    return { markdown, appendEpoch, ...splitIntoChunks(markdown, cached, false) }
  })
  let currentSplit = split
  if (
    live &&
    (currentSplit === null ||
      currentSplit.markdown !== markdown ||
      currentSplit.appendEpoch !== appendEpoch)
  ) {
    const trustedAppend =
      currentSplit !== null &&
      currentSplit.appendEpoch === appendEpoch &&
      markdown.length >= currentSplit.markdown.length
    currentSplit = {
      markdown,
      appendEpoch,
      ...splitIntoChunks(markdown, currentSplit ?? undefined, trustedAppend),
    }
    setSplit(currentSplit)
  }
  useEffect(() => {
    if (!textLineage) return
    if (live && currentSplit) {
      rememberLive(liveChunksCache, textLineage, currentSplit)
    } else if (!live) {
      liveChunksCache.delete(textLineage)
    }
  }, [textLineage, live, currentSplit])
  if (!live) {
    return settledChunksCache.getOrCompute(markdown, computeSettledChunks)
  }
  return currentSplit!.chunks
}

// Display math blocks increment a message-wide CSS `equation` counter; `content-visibility: auto`
// implies `contain: style`, which scopes counters to the chunk, so chunks with display math stay
// uncontained to preserve sequential equation numbering.
const DISPLAY_MATH_RE = /\$\$|(?:`{3,}|~{3,})\s*math\b/

/**
 * Agent prose. Raw HTML goes through the sanitizer, and an inline `<svg>` is first written as an
 * `svg` code block (`inline-svg.ts`) and a `\[...\]` on lines of its own as a `$$` block
 * (`maths.ts`). A long text renders in chunks (`chunks.ts`), so a streamed update re-renders,
 * lays out and paints the live tail instead of the whole message. Streaming mode splits each
 * chunk into memoized blocks, and the mode never changes: static mode renders one tree, so
 * switching when a message finishes would rebuild all of it. Finishing only turns off
 * incomplete-markdown repair.
 */
function MarkdownImpl({
  markdown,
  streaming = false,
  textLineage,
  className,
  components: customComponents,
  remarkPlugins: customRemarkPlugins,
  hardBreaks = true,
  rawHtml = true,
  bareJson = false,
  progressive = false,
  windowed = false,
}: MarkdownProps) {
  const reducedMotion = usePrefersReducedMotion()
  // Bursty text goes on in small, even batches, to keep layout and reveal steady.
  const {
    text: smoothText,
    draining,
    appendEpoch,
    handover,
  } = useSmoothStream(markdown, streaming, { textLineage, reducedMotion })
  const activeStreaming = streaming || draining
  // Finishing re-renders every code block and table to enable their controls; deferring it lets
  // React split that work across frames instead of blocking one.
  const live = useDeferredValue(activeStreaming)
  const projectPath = useContext(ProjectPathContext)
  const rootRef = useRef<HTMLDivElement>(null)
  const json = useBareJson(smoothText, bareJson && !activeStreaming && !live, rootRef)
  // The block does not continue the text it replaces, so nothing kept from that is reused.
  const activeLineage = json === null ? textLineage : undefined
  const preprocessed = usePreprocessedMarkdown(
    json ?? smoothText,
    live,
    json === null ? appendEpoch : -1 - appendEpoch,
    rawHtml,
    activeLineage,
  )
  const rawChunks = useChunks(preprocessed.output, preprocessed.appendEpoch, live, activeLineage)
  const progressiveEnabled = progressive !== false
  const chunks = useMemo<readonly SettledMarkdownSlice[]>(() => {
    if (live || !progressiveEnabled) {
      return rawChunks.map((text) => ({ text, continued: false }))
    }
    const sliceCache = hardBreaks ? settledSlicesHardCache : settledSlicesSoftCache
    const computeSlice = hardBreaks ? computeSettledSlicesHard : computeSettledSlicesSoft
    const out: SettledMarkdownSlice[] = []
    for (const chunk of rawChunks) {
      const split = sliceCache.getOrCompute(chunk, computeSlice)
      for (const slice of split) out.push(slice)
    }
    return out
  }, [rawChunks, live, progressiveEnabled, hardBreaks])
  const shouldProgressivelyMount =
    progressiveEnabled && !live && chunks.length > INITIAL_PROGRESSIVE_MARKDOWN_CHUNKS
  const [progressiveState, setProgressiveState] = useState<{
    source: string
    mounted: number
  }>(() => ({
    source: preprocessed.output,
    mounted: shouldProgressivelyMount
      ? INITIAL_PROGRESSIVE_MARKDOWN_CHUNKS
      : Number.POSITIVE_INFINITY,
  }))
  if (shouldProgressivelyMount && progressiveState.source !== preprocessed.output) {
    setProgressiveState({
      source: preprocessed.output,
      mounted: INITIAL_PROGRESSIVE_MARKDOWN_CHUNKS,
    })
  }
  const mountedChunks = !shouldProgressivelyMount
    ? chunks.length
    : progressiveState.source === preprocessed.output
      ? Math.min(chunks.length, progressiveState.mounted)
      : INITIAL_PROGRESSIVE_MARKDOWN_CHUNKS
  useEffect(() => {
    if (progressive !== true || !shouldProgressivelyMount || mountedChunks >= chunks.length) return
    let cancelled = false
    const frame = requestAnimationFrame(() => {
      if (cancelled) return
      startTransition(() => {
        setProgressiveState((prev) => {
          const base =
            prev.source === preprocessed.output ? prev.mounted : INITIAL_PROGRESSIVE_MARKDOWN_CHUNKS
          const next = nextProgressiveChunkCount(base, chunks.length)
          return prev.source === preprocessed.output && next === prev.mounted
            ? prev
            : { source: preprocessed.output, mounted: next }
        })
      })
    })
    return () => {
      cancelled = true
      cancelAnimationFrame(frame)
    }
  }, [progressive, shouldProgressivelyMount, mountedChunks, chunks.length, preprocessed.output])
  const visibleChunks = mountedChunks < chunks.length ? chunks.slice(0, mountedChunks) : chunks
  const away = useChunkWindow(rootRef, visibleChunks, windowed)
  const themes = useCodeThemes()
  const plugins = useMemo(() => pluginsFor(themes), [themes])
  const [named] = useState(() => new NamedMedia(undefined, projectPath))
  useLayoutEffect(() => {
    named.setWorkspaceRoot(projectPath)
  }, [named, projectPath])
  const reveals = useReveals(live && !reducedMotion, handover)
  const containCutoff = resolveMarkdownContainCutoff(visibleChunks.length, live)
  // Toggle containment and last-chunk markers on the DOM directly so settled chunks do not
  // re-render as the tail grows.
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    syncMarkdownChunkAttributes(root.children, containCutoff)
  }, [containCutoff, visibleChunks.length, away])
  useLayoutEffect(() => {
    if (reveals) playReveals(rootRef.current?.lastElementChild)
  }, [reveals, smoothText])
  return (
    <div
      ref={rootRef}
      className={cn('markdown', className)}
      data-bare-json={json === null ? undefined : ''}
    >
      <WritingContext value={live}>
        <NamedMediaContext value={named}>
          {visibleChunks.map((chunk, i) => {
            const isTail = i === chunks.length - 1
            const space = away.get(i)
            if (space !== undefined) {
              return (
                <div
                  key={`away-${i}`}
                  className="markdown-chunk"
                  data-chunk-away=""
                  style={{ height: space }}
                />
              )
            }
            return (
              // By position: when the tail settles, the chunk in its place keeps its rendered blocks.
              <Chunk
                key={json === null ? i : `json-${i}`}
                markdown={chunk.text}
                continued={chunk.continued}
                live={live && isTail}
                handover={reveals && isTail ? handover : null}
                plugins={plugins}
                components={customComponents}
                remarkPlugins={customRemarkPlugins}
                hardBreaks={hardBreaks}
              />
            )
          })}
        </NamedMediaContext>
      </WritingContext>
    </div>
  )
}

/** Whether new text appears bit by bit: while the reply is written and until its end has appeared. */
function useReveals(live: boolean, handover: RefObject<Handover>): boolean {
  const [playing, setPlaying] = useState(live)
  if (live && !playing) setPlaying(true)
  useEffect(() => {
    if (live || !playing) return
    const { start, over } = handover.current
    const left = start + over + REVEAL_FADE_MS - performance.now()
    const timer = window.setTimeout(() => setPlaying(false), Math.max(0, left))
    return () => clearTimeout(timer)
  }, [live, playing, handover])
  return live || playing
}

/** Whether the chunk still shows the text it mounted with, which was there before it. */
const MountedTextContext = createContext(false)
/** The chunk's hand-over while its new text appears bit by bit, and null for a settled one. */
const HandoverContext = createContext<RefObject<Handover> | null>(null)

/**
 * Streamdown's block, with the marks that let new text appear (`reveal-marks.ts`). Text that was
 * already there, a chunk's when it mounts or a block's when the reveal starts on it, counts as
 * shown, so entering a session mid-reply reveals only what comes after.
 */
const RevealBlock = memo(function RevealBlock(props: BlockProps) {
  const handover = useContext(HandoverContext)
  const mountedText = useContext(MountedTextContext)
  const [held, setHeld] = useState<{
    handover: RefObject<Handover> | null
    marks: RevealMarks | null
  } | null>(null)
  let marks = held?.marks ?? null
  if (!held || held.handover !== handover) {
    marks = handover && createRevealMarks(handover)
    if (held || mountedText) marks?.seed()
    setHeld({ handover, marks })
  }
  const { rehypePlugins: plugins } = props
  const rehypePluginsWithMarks = useMemo(
    () => (marks ? [...(plugins ?? []), marks.rehypePlugin] : plugins),
    [plugins, marks],
  )
  return <Block {...props} animatePlugin={marks} rehypePlugins={rehypePluginsWithMarks} />
})

/** `handover`: set for the chunk the stream is writing, whose new text appears bit by bit. */
const Chunk = memo(function Chunk({
  markdown,
  continued,
  live,
  handover,
  plugins,
  components: customComponents,
  remarkPlugins: customRemarkPlugins,
  hardBreaks = true,
}: Pick<MarkdownProps, 'components' | 'remarkPlugins' | 'hardBreaks'> & {
  markdown: string
  continued: boolean
  live: boolean
  handover: RefObject<Handover> | null
  plugins: Plugins
}) {
  const mergedComponents = useMemo(
    () => (customComponents ? { ...components, ...customComponents } : components),
    [customComponents],
  )
  const baseRemarkPlugins = hardBreaks ? remarkPlugins : remarkDocumentPlugins
  const mergedRemarkPlugins = useMemo(
    () =>
      customRemarkPlugins ? [...baseRemarkPlugins, ...customRemarkPlugins] : baseRemarkPlugins,
    [baseRemarkPlugins, customRemarkPlugins],
  )
  const source = useMemo(
    () =>
      live ? spacedImages(markdown) : settledSpacedImagesCache.getOrCompute(markdown, spacedImages),
    [markdown, live],
  )
  const hasDisplayMath = useMemo(() => DISPLAY_MATH_RE.test(markdown), [markdown])
  const [mountedWith, setMountedWith] = useState<string | null>(() => (handover ? markdown : null))
  if (mountedWith !== null && (!handover || mountedWith !== markdown)) {
    setMountedWith(null)
  }
  return (
    <LiveContext value={live}>
      {/* The last-block rules in globals.css name the chunks by this class and data-chunk-last. */}
      <MountedTextContext value={mountedWith !== null && markdown === mountedWith}>
        <HandoverContext value={handover}>
          <Streamdown
            className="markdown-chunk"
            data-chunk-continued={continued ? '' : undefined}
            data-has-display-math={hasDisplayMath ? '' : undefined}
            mode="streaming"
            parseIncompleteMarkdown={live}
            remend={REMEND}
            parseMarkdownIntoBlocksFn={live ? parseMarkdownBlocks : parseSettledMarkdownBlocks}
            isAnimating={live}
            BlockComponent={RevealBlock}
            skipHtml
            plugins={plugins}
            remarkPlugins={mergedRemarkPlugins}
            rehypePlugins={rehypePlugins}
            components={mergedComponents}
            linkSafety={linkSafety}
            controls={controls}
            codeBlockMaxHeight={0}
            tableMaxHeight={0}
            lineNumbers={false}
          >
            {source}
          </Streamdown>
        </HandoverContext>
      </MountedTextContext>
    </LiveContext>
  )
})

export default memo(MarkdownImpl)
