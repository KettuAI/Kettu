// Stops and settles DeepSeek Harness background shell jobs via the session process tree.
import type { Platform } from '@shared/platform'
import { AgentRequestError } from '../connection'
import { t } from '../i18n'
import { processControl, stopCommandInTree, type ProcessControl } from '../process-tree'
import type { MapperOutput } from '../session-updates'
import type { SessionMapper } from './mapper'

export type DshJobOptions = { processControl?: ProcessControl }
type Proc = { child: { pid?: number }; hasExited: boolean; startedAt: number } | null
type RootSession = { id: string; mapper: SessionMapper; proc: Proc; closed: boolean }
type Children = ReadonlyMap<string, { rootId: string; mapper: SessionMapper }>
type Targets = ReadonlyMap<string, { apply(out: MapperOutput): void }>
type Args = {
  sessions: ReadonlyMap<string, RootSession>
  children: Children
  id: string
  taskId: string
  ctx: { def: { name: string }; platform?: Platform }
}
const fail = (msg: string, kind: 'agent_error' | 'closed' = 'agent_error'): never => {
  throw new AgentRequestError(kind, msg)
}
export async function stopDshJob(
  { sessions, children, id, taskId, ctx }: Args,
  opts: { isOpen: () => boolean; control?: ProcessControl },
  emit: (out: MapperOutput) => void,
): Promise<void> {
  const { isOpen, control } = opts
  if (!isOpen()) return fail('DeepSeek Harness stopped', 'closed')
  const child = children.get(id)
  const rootId = child?.rootId ?? id
  const session = sessions.get(rootId)
  if (session?.closed || (child && !session)) return fail('DeepSeek Harness stopped', 'closed')
  const mapper = child?.mapper ?? session?.mapper ?? null
  const job = mapper?.jobById(taskId)
  if (!session || !mapper || !job) return fail(t('session.noBackgroundTask'))
  if (!job.command) return fail(t('session.backgroundTaskNotStoppable', { agent: ctx.def.name }))
  if (job.status !== 'running') return
  const finish = (msg: string, userStop = false): void => {
    const out = mapper.settleJobs(msg, taskId, userStop)
    if (out) emit(out)
  }
  const exited = t('session.backgroundTaskAlreadyExited')
  const proc = session.proc
  if (!proc || proc.hasExited || typeof proc.child.pid !== 'number') return finish(exited)
  const conflict =
    session.mapper.hasRunningCommand(job) ||
    [...children.values()].some((c) => c.rootId === rootId && c.mapper.hasRunningCommand(job))
  if (conflict) return fail(t('session.backgroundTaskProcessAmbiguous'))
  const ctrl = control ?? processControl(ctx.platform ?? (process.platform as Platform))
  const root = { pid: proc.child.pid, startedAt: proc.startedAt }
  const res = await stopCommandInTree(ctrl, root, job.command, job.startedAt)
  if (!isOpen() || session.closed || sessions.get(rootId) !== session)
    return fail('DeepSeek Harness stopped', 'closed')
  switch (res.status) {
    case 'stopped':
      return finish(t('session.backgroundTaskStoppedByUser'), true)
    case 'exited':
    case 'missing':
      return finish(exited)
    case 'ambiguous':
      return fail(t('session.backgroundTaskProcessAmbiguous'))
    case 'failed':
      return fail(res.failures[0]?.error || t('session.backgroundTaskProcessMissing'))
    default: {
      const unreachable: never = res
      return unreachable
    }
  }
}
export function settleDshJobsOnExit(
  root: { id: string; mapper: SessionMapper },
  children: Children,
  targets: Targets,
  hold: (id: string, fn: () => MapperOutput | null) => void,
): void {
  const exited = t('session.backgroundTaskAlreadyExited')
  const run = (id: string, m: SessionMapper): void => {
    const target = targets.get(id)
    if (!target) return hold(id, () => m.settleJobs(exited))
    const out = m.settleJobs(exited)
    if (out) target.apply(out)
  }
  run(root.id, root.mapper)
  for (const [id, c] of children) if (c.rootId === root.id) run(id, c.mapper)
}
