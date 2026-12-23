// What a plugin sees of a session without reading its conversation. All of it is what the host has
// worked out for the session's row already; nothing is looked up for a plugin. What was written in
// the session, the title of a running tool and the text of a plan's step included, is added only
// for a plugin that may read conversations, and a folder's path only for one that may see paths.

import type { SessionSummary } from '@shared/agent-host'
import type { AgentId, ToolKind } from '@shared/thread'
import { NO_PROJECT, type PluginProjectRef, type PluginProjectRefs } from './project-refs'

export const CONTENT_PERMISSION = 'sessions.content'
export const PATHS_PERMISSION = 'projects.paths'
/** The most of a running tool's title and detail, or of a plan step's text. */
const LINE_CHARS = 1_000

export interface PluginSessionActivity {
  /** The tool call's id, which `session.output` and `sessions.read` name too. */
  entry: string
  kind: ToolKind
  startedAt: number
  title?: string
  detail?: string
}

export interface PluginSessionPlan {
  done: number
  total: number
  /** The number of the step under way, counted from 1; null when none is. */
  current: number | null
  step?: string
}

export interface PluginSessionBackground {
  commands: number
  subagents: number
  monitors: number
  workflows: number
  scheduled: number
  /** Something runs that the agent does not name. */
  other: boolean
  /** The agent starts a turn of its own once the work ends. */
  reportsBack: boolean
}

export interface PluginSessionPullRequest {
  url: string
  owner: string
  repo: string
  number: number
  state: string | null
  failing: boolean
}

export interface PluginSessionLastTurn {
  outcome: NonNullable<SessionSummary['lastTurn']>['reason']
  endedAt: number
  durationMs: number | null
  changedFiles: number | null
}

/** What a plugin sees of a session. */
export interface PluginSessionInfo extends PluginProjectRef {
  id: string
  title: string | null
  /** The project's folder, or the session's scratch folder; kept for the plugins that read it. */
  project: string
  projectPath?: string
  agent: AgentId
  state: SessionSummary['status']
  /** What its running turn does now, as the turn's phases name it; null between turns. */
  doing: NonNullable<SessionSummary['phase']> | null
  parentId: string | null
  createdAt: number
  updatedAt: number
  archived: boolean
  origin: SessionSummary['origin']
  model: string | null
  effort: string | null
  mode: string | null
  branch: string | null
  pullRequests: PluginSessionPullRequest[]
  attention: SessionSummary['attention']
  /** How many requests and questions wait for the user. */
  waiting: number
  activity: PluginSessionActivity | null
  plan: PluginSessionPlan | null
  background: PluginSessionBackground | null
  turnStartedAt: number | null
  lastTurn: PluginSessionLastTurn | null
}

/** `owner/repo` from a pull request's address, for the one a host gives without them. */
function repoOf(url: string): { owner: string; repo: string } {
  const [, owner = '', repo = ''] = /^https?:\/\/[^/]+\/([^/]+)\/([^/]+)\//.exec(url) ?? []
  return { owner, repo }
}

function pullRequests(summary: SessionSummary): PluginSessionPullRequest[] {
  if (summary.prs && summary.prs.length > 0) {
    return summary.prs.map(({ url, owner, repo, number, state, failing }) => ({
      url,
      owner,
      repo,
      number,
      state,
      failing,
    }))
  }
  const { pr } = summary
  if (!pr) return []
  return [{ url: pr.url, ...repoOf(pr.url), number: pr.number, state: pr.state, failing: false }]
}

function background(summary: SessionSummary): PluginSessionBackground | null {
  const still = summary.stillRunning
  if (!still) return null
  return {
    commands: still.commands,
    subagents: still.subagents,
    monitors: still.monitors ?? 0,
    workflows: still.workflows ?? 0,
    scheduled: still.scheduled ?? 0,
    other: still.unnamed === true,
    reportsBack: still.reportsBack,
  }
}

/** The part that does not wait for anything, as the session is at the moment of the call. */
export function sessionInfo(
  summary: SessionSummary,
  permissions: readonly string[],
  mode: string | null = null,
): Omit<PluginSessionInfo, keyof PluginProjectRef> {
  const content = permissions.includes(CONTENT_PERMISSION)
  const { activity, plan, lastTurn } = summary
  return {
    id: summary.id,
    title: summary.title,
    project: summary.projectPath,
    ...(permissions.includes(PATHS_PERMISSION) ? { projectPath: summary.projectPath } : {}),
    agent: summary.agentId,
    state: summary.status,
    doing: summary.phase ?? null,
    parentId: summary.parentId,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    archived: summary.archivedAt !== null,
    origin: summary.origin,
    model: summary.model ?? null,
    effort: summary.effort ?? null,
    mode,
    branch: summary.branch ?? null,
    pullRequests: pullRequests(summary),
    attention: summary.attention ?? 'none',
    waiting: summary.permissionCount ?? 0,
    activity: activity
      ? {
          entry: activity.entryId,
          kind: activity.toolKind,
          startedAt: activity.startedAt,
          ...(content
            ? {
                title: activity.title.slice(0, LINE_CHARS),
                ...(activity.detail ? { detail: activity.detail.slice(0, LINE_CHARS) } : {}),
              }
            : {}),
        }
      : null,
    plan: plan
      ? {
          done: plan.done,
          total: plan.total,
          current: plan.current ? plan.current.index + 1 : null,
          ...(content && plan.current ? { step: plan.current.text.slice(0, LINE_CHARS) } : {}),
        }
      : null,
    background: background(summary),
    turnStartedAt: summary.turnStartedAt ?? null,
    lastTurn: lastTurn
      ? {
          outcome: lastTurn.reason,
          endedAt: lastTurn.endedAt,
          durationMs: lastTurn.workedMs ?? null,
          changedFiles: lastTurn.changedFiles ?? null,
        }
      : null,
  }
}

export interface PluginSessionInfosDeps {
  refs: Pick<PluginProjectRefs, 'of'>
  /** The id of the permission mode the session is in; null for an agent without modes. */
  mode(sessionId: string): string | null
}

/** Sessions as the plugin that asks may see them. */
export class PluginSessionInfos {
  constructor(private readonly deps: PluginSessionInfosDeps) {}

  /** The sessions as they are now, though the answer waits for their projects' keys. */
  async of(
    summaries: readonly SessionSummary[],
    permissions: readonly string[],
  ): Promise<PluginSessionInfo[]> {
    const infos = summaries.map((summary) =>
      sessionInfo(summary, permissions, this.deps.mode(summary.id)),
    )
    const refs = await this.deps.refs.of(
      summaries.map((summary) =>
        summary.scratch ? null : (summary.projectOwner ?? summary.projectPath),
      ),
    )
    return infos.map((info, index) => ({ ...info, ...(refs[index] ?? NO_PROJECT) }))
  }

  async one(summary: SessionSummary, permissions: readonly string[]): Promise<PluginSessionInfo> {
    return (await this.of([summary], permissions))[0]!
  }
}
