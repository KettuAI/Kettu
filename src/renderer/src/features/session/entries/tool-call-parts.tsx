import { memo, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { singleLineCommandPreview } from '@shared/command-preview'
import { failedToolFallbackDetails, parseHookFailureEntry } from '@shared/hook-failure'
import { isBinaryMediaPlaceholder } from '@shared/media'
import { entryTextLineage, hasToolDigest, type ToolContent, type ToolEntry } from '@shared/thread'
import { emitAppEvent } from '@renderer/app/events'
import { ToolCallSection } from '@renderer/components/affect/tool-call-card'
import { Button } from '@renderer/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { Spinner } from '@renderer/components/ui/spinner'
import { copyOrTell } from '@renderer/lib/clipboard'
import { errorMessage } from '@renderer/lib/host'
import { useFindRevealNonce } from '@renderer/stores/find'
import { loadFullEntry } from '@renderer/stores/threads'
import { toolMedia } from '../media/named'
import { Clamp } from '../clamp'
import { useEntry } from '../use-thread'
import { DiffCounts } from './diff-counts'
import { toolLabel } from './helpers'
import { fenceBody, numberedRead } from './read-code'
import { extractCommandContent } from './shell'
import { ShellBlock } from './shell-block'
import { ThoughtSummaryView } from './thought-translation'
import { toolCallStatus, useToolCallLabels } from './tool-call-model'
import { ToolFileSection } from './tool-file-section'
import { ContentBlock, ToolMedia } from './tool-parts'
import { useDiffStats } from './use-diff-stats'
import { expandPrefsKey, shouldAutoExpandFull, useThreadExpandPrefs } from './use-opened'

type ContentPart = { item: ToolContent; index: number }

const isDiffPart = (
  part: ContentPart,
): part is ContentPart & { item: Extract<ToolContent, { type: 'diff' }> } =>
  part.item.type === 'diff'

/**
 * A tool call's details, as sections of its step's card: its command and what it printed, its text
 * result or the file it read, its changes, and its pictures.
 */
export const ToolBody = memo(function ToolBody({
  sessionId,
  entryId,
  projectPath,
}: {
  sessionId: string
  entryId: string
  projectPath: string
}) {
  const { t } = useTranslation(['session', 'common'])
  const labels = useToolCallLabels()
  const entry = useEntry(sessionId, entryId, 'tool')
  const needsFull = hasToolDigest(entry)
  const [loadError, setLoadError] = useState<{ attempt: number; message: string } | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!needsFull) return
    let active = true
    void loadFullEntry(sessionId, entryId).catch((error: unknown) => {
      if (active) setLoadError({ attempt, message: errorMessage(error) })
    })
    return () => {
      active = false
    }
  }, [needsFull, sessionId, entryId, attempt])
  const activeError = loadError?.attempt === attempt ? loadError.message : null
  const media = useMemo(() => (entry ? toolMedia(entry, projectPath) : []), [entry, projectPath])
  const prefs = useThreadExpandPrefs()
  const revealNonce = useFindRevealNonce(sessionId, entryId)
  const full = entry ? shouldAutoExpandFull(toolCallStatus(entry.status), prefs) : false
  const fullKey = expandPrefsKey(prefs)
  const toolKind = entry?.toolKind
  const title = entry?.title
  const locations = entry?.locations
  const rawInput = entry?.rawInput
  const command = useMemo(() => {
    if (!toolKind || title === undefined || !locations || needsFull) return null
    const label = toolLabel({ toolKind, title, locations, rawInput }, projectPath)
    return label.kind === 'command' ? label.target : null
  }, [toolKind, title, locations, rawInput, needsFull, projectPath])
  const entryContent = entry?.content
  // A command's output shows under it, in the same block, as a terminal prints it.
  const extracted = useMemo(
    () =>
      entryContent && !needsFull && command ? extractCommandContent(entryContent, command) : null,
    [entryContent, needsFull, command],
  )
  if (!entry) return null
  if (needsFull) {
    return activeError ? (
      <div className="flex items-center gap-2 px-2 py-1.5 text-xs text-muted-foreground">
        <span className="min-w-0 truncate" title={activeError}>
          {activeError}
        </span>
        <Button size="xs" variant="outline" onClick={() => setAttempt((n) => n + 1)}>
          {t('common:actions.retry')}
        </Button>
      </div>
    ) : (
      <div className="flex items-center justify-center py-3">
        <Spinner className="size-4 text-muted-foreground" />
      </div>
    )
  }
  const output = extracted?.output ?? null
  const content = extracted ? extracted.rest : entry.content.map((item, index) => ({ item, index }))
  const visibleContent =
    entry.toolKind === 'read' &&
    entry.status !== 'failed' &&
    media.length > 0 &&
    content.length === 1 &&
    content[0]!.item.type === 'markdown' &&
    isBinaryMediaPlaceholder(content[0]!.item.markdown)
      ? []
      : content
  const path = entry.locations[0]?.path
  const failureDetails = command ? null : failedToolFallbackDetails(entry)
  const fromHook = !command && parseHookFailureEntry(entry) !== null
  const heldBySide =
    typeof entry.permissionResult === 'object' && entry.permissionResult?.by === 'side'
  // The card's own row already names the file and its counts, so a diff alone needs no head.
  const onlyBlock =
    visibleContent.length === 1 &&
    media.length === 0 &&
    !command &&
    !Object.values(failureDetails ?? {}).some(Boolean)
  const diffs = visibleContent.filter(isDiffPart)
  const grouped = new Set(diffs.map((part) => part.item.path)).size > 1
  const running = toolCallStatus(entry.status) === 'running'
  // Nothing to show but what the call itself is, so the card says that nothing was printed.
  const bare =
    !fromHook &&
    !heldBySide &&
    visibleContent.length === 0 &&
    media.length === 0 &&
    !Object.values(failureDetails ?? {}).some(Boolean)
  const shell = command && (
    <ShellBlock
      sessionId={sessionId}
      projectPath={projectPath}
      command={command}
      output={output}
      status={entry.status}
      bare={bare}
      heldBySide={heldBySide}
      full={full}
      fullKey={fullKey}
      forceOpenNonce={revealNonce}
    />
  )
  // Until its input is there, a call goes by its tool's name, which is no command to run or copy.
  const unwritten = running && entry.rawInput === undefined
  return (
    <>
      {heldBySide && <p className="ks-hook-origin">{t('side.heldBackDetail')}</p>}
      {command && unwritten && shell}
      {command && !unwritten && (
        <ContextMenu>
          <ContextMenuTrigger render={<div className="min-w-0" />}>{shell}</ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem
              data-opens="pane:terminal"
              onClick={() => emitAppEvent({ kind: 'run-in-terminal', panel: sessionId, command })}
            >
              {t('tool.runInTerminal')}
            </ContextMenuItem>
            <ContextMenuItem onClick={() => void copyOrTell(command)}>
              {t('tool.copyCommand')}
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )}
      {!command && bare && (
        <p className="ks-shell-none">
          {t(running ? 'toolCall.waitingForOutput' : 'toolCall.noOutput')}
        </p>
      )}
      {fromHook && <p className="ks-hook-origin">{t('tool.hookOrigin')}</p>}
      {failureDetails?.command && (
        <ToolCallSection
          label={t('toolCall.section.command')}
          copy={failureDetails.command}
          labels={labels}
        >
          <Clamp
            maxHeight={200}
            more={t('tool.showAll')}
            defaultOpen={full}
            resetKey={fullKey}
            forceOpenNonce={revealNonce}
          >
            <pre className="ks-shell-command" data-selectable="" data-search-body="">
              {failureDetails.command}
            </pre>
          </Clamp>
        </ToolCallSection>
      )}
      {failureDetails?.titleDetail && (
        <ToolCallSection
          label={t('toolCall.section.details')}
          copy={failureDetails.titleDetail}
          labels={labels}
        >
          <pre className="ks-shell-command" data-selectable="" data-search-body="">
            {failureDetails.titleDetail}
          </pre>
        </ToolCallSection>
      )}
      {failureDetails?.rawInputDetail && (
        <ToolCallSection
          label={t('toolCall.section.details')}
          copy={failureDetails.rawInputDetail}
          labels={labels}
        >
          <Clamp
            maxHeight={200}
            more={t('tool.showAll')}
            defaultOpen={full}
            resetKey={fullKey}
            forceOpenNonce={revealNonce}
          >
            <pre className="ks-shell-command" data-selectable="" data-search-body="">
              {failureDetails.rawInputDetail}
            </pre>
          </Clamp>
        </ToolCallSection>
      )}
      {visibleContent.map(({ item: c, index }) => {
        const block = (shown: typeof c, at = index) => (
          <ContentBlock
            key={at}
            sessionId={sessionId}
            entryId={entryId}
            index={at}
            content={shown}
            projectPath={projectPath}
            full={full}
            fullKey={fullKey}
            forceOpenNonce={revealNonce}
          />
        )
        if (c.type === 'markdown') {
          const read = entry.toolKind === 'read' ? numberedRead(c.markdown, path) : null
          const markdown = read ?? c.markdown
          return (
            <ToolCallSection
              key={index}
              label={t(
                entry.toolKind === 'read' ? 'toolCall.section.content' : 'toolCall.section.result',
              )}
              copy={fenceBody(markdown)}
              labels={labels}
            >
              {block({ ...c, markdown })}
            </ToolCallSection>
          )
        }
        if (c.type === 'diff' && grouped) {
          // A file's hunks show together, where its first one stands.
          const own = diffs.filter((part) => part.item.path === c.path)
          if (own[0]!.index !== index) return null
          return (
            <ToolFileSection
              key={index}
              path={c.path}
              diffs={own.map((part) => part.item)}
              projectPath={projectPath}
            >
              {own.map((part) => block(part.item, part.index))}
            </ToolFileSection>
          )
        }
        if (c.type === 'diff' && !onlyBlock) {
          return (
            <ToolCallSection key={index} label={t('toolCall.section.changes')} labels={labels}>
              {block(c)}
            </ToolCallSection>
          )
        }
        return block(c)
      })}
      <ToolMedia sessionId={sessionId} entryId={entryId} media={media} />
    </>
  )
})

/** What the card says after the tool's name: its path or command, and an edit's counts. */
export function ToolSummary({
  entry,
  target,
  files,
  note,
}: {
  entry: ToolEntry
  target: string
  /** Every file of an edit whose target counts them, for the tooltip. */
  files?: string
  note?: string
}) {
  const stats = useDiffStats(entry.content)
  const line = singleLineCommandPreview(target)
  return (
    <span title={files ?? target}>
      <span className="ks-tool-target" data-counted={files && ''} data-search-body="">
        {line}
      </span>
      <DiffCounts stats={stats} />
      {note && <span className="ks-tool-note"> · {note}</span>}
    </span>
  )
}

/** A thought's text, muted, a few lines tall until shown whole. */
export const ThoughtBody = memo(function ThoughtBody({
  sessionId,
  entryId,
}: {
  sessionId: string
  entryId: string
}) {
  const entry = useEntry(sessionId, entryId, 'thought')
  const prefs = useThreadExpandPrefs()
  const revealNonce = useFindRevealNonce(sessionId, entryId)
  if (!entry) return null
  const fullThought = prefs.thoughtExpand === 'expanded' || prefs.autoExpandDepth === 'full'
  return (
    <ThoughtSummaryView
      sessionId={sessionId}
      entryId={entryId}
      markdown={entry.markdown}
      streaming={entry.streaming}
      textLineage={entryTextLineage(entry)}
      maxHeight={180}
      defaultOpen={fullThought}
      resetKey={expandPrefsKey(prefs)}
      forceOpenNonce={revealNonce}
      controlsPlacement="external"
    />
  )
})
