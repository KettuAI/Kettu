// An SSH command on its call's row: how it went on each server, from the outcome Kettu recorded.

import type { TFunction } from 'i18next'
import { sshExecStateOf, type SshExecState } from '@shared/ssh-exec-link'
import type { SshExecEntry, ToolEntry } from '@shared/thread'
import type { ToolCallStatus } from '@renderer/components/affect/tool-call-card'
import type { StepFacts } from './tool-call-model'

const STATUS: Record<SshExecState, ToolCallStatus> = {
  running: 'running',
  ok: 'success',
  failed: 'error',
  stopped: 'cancelled',
}

/** The row's status and time by the command's outcome, which outlives what this window saw. */
export function sshStepFacts<T extends Omit<StepFacts, 'glyph'>>(facts: T, exec: SshExecEntry): T {
  const status = STATUS[sshExecStateOf(exec)]
  if (status === 'running') {
    return { ...facts, status, duration: undefined, time: facts.startedAt !== undefined }
  }
  const outcome = exec.outcome
  const duration = outcome && 'nodes' in outcome ? outcome.durationMs : undefined
  return { ...facts, status, duration, time: duration !== undefined }
}

/** What the row adds after the command: the servers it went well and badly on, or why it ended. */
export function sshNote(
  t: TFunction<'session'>,
  exec: SshExecEntry,
  entry: ToolEntry,
): string | undefined {
  const outcome = exec.outcome
  if (!outcome) return undefined
  if (!('nodes' in outcome)) {
    if (outcome.kind === 'denied') return t('ssh.exec.settledDenied')
    if (outcome.kind === 'expired') return t('ssh.exec.settledTimeout')
    return t('ssh.exec.settledCancelled')
  }
  const notes: string[] = []
  if (outcome.nodes.length > 1) {
    const count = (...statuses: string[]): number =>
      outcome.nodes.filter((node) => statuses.includes(node.status)).length
    const succeeded = count('ok')
    const failed = count('failed', 'timeout')
    const skipped = count('skipped', 'cancelled')
    notes.push(
      failed === 0 && skipped === 0
        ? t('ssh.exec.rowOk', { count: succeeded })
        : skipped === 0
          ? t('ssh.exec.rowPartial', { succeeded, failed })
          : t('ssh.exec.rowSkipped', { succeeded, failed, skipped }),
    )
  }
  if (outcome.kind === 'canary_stopped') notes.push(t('ssh.exec.settledAbortedCanary'))
  else if (outcome.kind === 'cancelled') notes.push(t('ssh.exec.settledCancelled'))
  const answer = entry.permissionResult
  if (typeof answer === 'object' && answer !== null && !answer.by) {
    if (answer.kind === 'allow_once') notes.push(t('permission.answer.allowOnce'))
    else if (answer.kind === 'allow_always') notes.push(t('permission.answer.allowAlways'))
  }
  return notes.length > 0 ? notes.join(t('summary.separator')) : undefined
}
