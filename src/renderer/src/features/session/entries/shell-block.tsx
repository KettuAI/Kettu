import { memo, useMemo, useState } from 'react'
import { ArrowUp01Icon, ComputerTerminal01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { harnessOf, isAgentId } from '@shared/agents'
import type { ToolEntry } from '@shared/thread'
import { emitAppEvent } from '@renderer/app/events'
import { ToolCallAction, ToolCallSection } from '@renderer/components/affect/tool-call-card'
import { useTerminalAllowed } from '@renderer/stores/hosts'
import { useSessionsStore } from '@renderer/stores/sessions'
import { Clamp } from '../clamp'
import {
  ansiRuns,
  exitOf,
  getShellChunkRuns,
  updateShellOutputStream,
  type AnsiRun,
  type AnsiTone,
  type ShellOutputChunk,
  type ShellOutputStreamState,
} from './shell'
import { toolCallStatus, useToolCallLabels } from './tool-call-model'

const TONE = {
  red: 'text-code-danger',
  green: 'text-code-success',
  dim: 'text-(--syntax-comment)',
  bold: 'font-bold text-primary',
} as const

// Past this the row cuts a command short, so its section shows it whole.
const LONG_COMMAND = 60
// Ten lines of the command; a longer one folds behind "Show all".
const COMMAND_MAX_HEIGHT = 200

const PrintedRuns = memo(function PrintedRuns({ runs }: { runs: readonly AnsiRun[] }) {
  return runs.map((run, i) =>
    run.tone ? (
      <span key={i} className={TONE[run.tone]}>
        {run.text}
      </span>
    ) : (
      run.text
    ),
  )
})

const PrintedChunk = memo(function PrintedChunk({ chunk }: { chunk: ShellOutputChunk }) {
  const runs = useMemo(() => getShellChunkRuns(chunk), [chunk])
  return <PrintedRuns runs={runs} />
})

export const Printed = memo(function Printed({
  text,
  initialTone = null,
}: {
  text: string
  initialTone?: AnsiTone
}) {
  const runs = useMemo(() => ansiRuns(text, initialTone), [text, initialTone])
  return <PrintedRuns runs={runs} />
})

function useShellOutputStream(text: string, parseRuns: boolean): ShellOutputStreamState {
  const [state, setState] = useState(() => updateShellOutputStream(null, text, parseRuns))
  const next = updateShellOutputStream(state, text, parseRuns)
  if (next !== state) setState(next)
  return next
}

/**
 * A command and what it printed, as sections of its step's card: the command only when the row
 * cut it short, then the output's last 12 lines with the earlier ones a click away, and the exit
 * code beside it when the command failed. Only red, green and dim survive of the output's colors.
 * A `bare` command, whose card holds nothing else, says that it printed nothing, or nothing yet.
 */
export function ShellBlock({
  sessionId,
  projectPath,
  command,
  output,
  status,
  bare = false,
  heldBySide = false,
  full = false,
  fullKey,
  forceOpenNonce = 0,
}: {
  sessionId: string
  projectPath: string
  command: string
  output: string | null
  status: ToolEntry['status']
  bare?: boolean
  heldBySide?: boolean
  full?: boolean
  fullKey?: string
  forceOpenNonce?: number
}) {
  const { t } = useTranslation('session')
  const labels = useToolCallLabels()
  const [all, setAll] = useState(full || forceOpenNonce > 0)
  const [seenKey, setSeenKey] = useState(fullKey)
  const [seenFull, setSeenFull] = useState(full)
  const [seenForce, setSeenForce] = useState(forceOpenNonce)
  if (fullKey !== seenKey || full !== seenFull) {
    setSeenKey(fullKey)
    setSeenFull(full)
    setAll(full || forceOpenNonce > 0)
  }
  if (forceOpenNonce !== seenForce) {
    setSeenForce(forceOpenNonce)
    if (forceOpenNonce > 0) setAll(true)
  }
  const agentId = useSessionsStore((s) => s.byId[sessionId]?.agentId ?? null)
  const harness = agentId && isAgentId(agentId) ? harnessOf(agentId) : null
  const exit = useMemo(() => exitOf(output, status, harness), [output, status, harness])
  const printed = useMemo(
    () => (exit.output?.endsWith('\n') ? exit.output.slice(0, -1) : (exit.output ?? '')),
    [exit.output],
  )
  const stream = useShellOutputStream(printed, all)
  const terminal = useTerminalAllowed(projectPath)
  const whole = command.includes('\n') || command.length > LONG_COMMAND
  const failed = (exit.code !== null && exit.code !== 0) || status === 'failed'
  const waiting = printed === '' && toolCallStatus(status) === 'running'
  const showOutput = printed !== '' || (!heldBySide && (failed || bare))
  if (!whole && !showOutput) return null
  return (
    <div data-selectable="" className="ks-shell">
      {whole && (
        <ToolCallSection label={t('toolCall.section.command')} copy={command} labels={labels}>
          <Clamp
            maxHeight={COMMAND_MAX_HEIGHT}
            more={t('tool.showAll')}
            defaultOpen={full}
            resetKey={fullKey}
            forceOpenNonce={forceOpenNonce}
          >
            <pre className="ks-shell-command" data-search-body="">
              {command}
            </pre>
          </Clamp>
        </ToolCallSection>
      )}
      {showOutput && (
        <ToolCallSection
          label={t('toolCall.section.output')}
          extra={
            failed && (
              <span className="ks-shell-exit">
                ·{' '}
                {exit.code !== null && exit.code !== 0
                  ? t('toolCall.exitCode', { code: exit.code })
                  : t('status.failed')}
              </span>
            )
          }
          actions={
            terminal &&
            !waiting && (
              <ToolCallAction
                label={t('block.openInTerminal')}
                onClick={() => emitAppEvent({ kind: 'run-in-terminal', panel: sessionId, command })}
              >
                <HugeiconsIcon icon={ComputerTerminal01Icon} strokeWidth={1.9} aria-hidden />
              </ToolCallAction>
            )
          }
          copy={printed === '' ? undefined : printed}
          labels={labels}
        >
          {printed === '' ? (
            <p className="ks-shell-none">
              {t(waiting ? 'toolCall.waitingForOutput' : 'toolCall.noOutput')}
            </p>
          ) : (
            <div className="ks-shell-output">
              {stream.earlier > 0 && !all && (
                <button type="button" className="ks-shell-earlier" onClick={() => setAll(true)}>
                  <HugeiconsIcon icon={ArrowUp01Icon} strokeWidth={1.9} aria-hidden />
                  {t('toolCall.earlierLines', { count: stream.earlier })}
                </button>
              )}
              {all && stream.earlier > 0 && (
                <div className="ks-fold-in">
                  <div>
                    <pre data-search-body="">
                      {stream.frozenChunks.map((chunk) => (
                        <PrintedChunk key={`${stream.generation}:${chunk.id}`} chunk={chunk} />
                      ))}
                      {stream.activeEarlierRuns !== null && stream.activeEarlierRuns.length > 0 && (
                        <PrintedRuns runs={stream.activeEarlierRuns} />
                      )}
                    </pre>
                  </div>
                </div>
              )}
              <pre data-search-body="">
                <Printed text={stream.shown} initialTone={stream.shownStartTone} />
              </pre>
            </div>
          )}
        </ToolCallSection>
      )}
    </div>
  )
}
