// Which roles a workflow's steps name are missing on the computers the steps run on, looked up
// before a task starts.

import type { KettuRole } from '@shared/agent-host'
import type { MissingRole, RoleCheck, RoleCheckGap, UncheckedRoles } from '@shared/workflow'
import { listOf, t } from '../i18n'
import { findListedRole } from '../roles/service'

/** A computer steps run on, with its roles, or why it could not list them. */
export interface RoleHost {
  /** Null for the task's own computer. */
  hostId: string | null
  name: string | null
  roles: readonly KettuRole[] | RoleCheckGap
  agents: readonly { id: string; name: string }[]
}

export interface RoleUse {
  stepId: string
  role: string
  host: RoleHost
}

export function checkRoleUses(uses: readonly RoleUse[]): RoleCheck {
  const missing = new Map<string, RoleUse[]>()
  const unchecked = new Map<RoleHost, UncheckedRoles>()
  for (const use of uses) {
    const { host } = use
    if (typeof host.roles === 'string') {
      const held = unchecked.get(host) ?? { host: host.name, why: host.roles, steps: [] }
      held.steps.push(stepOf(use))
      unchecked.set(host, held)
    } else if (!findListedRole(use.role, host.roles)) {
      missing.set(use.role, [...(missing.get(use.role) ?? []), use])
    }
  }
  return {
    missing: [...missing].map(([role, held]) => missingRole(role, held)),
    unchecked: [...unchecked.values()],
  }
}

function stepOf(use: RoleUse): MissingRole['steps'][number] {
  return { id: use.stepId, hostId: use.host.hostId, host: use.host.name }
}

function missingRole(role: string, uses: readonly RoleUse[]): MissingRole {
  const hosts = [...new Set(uses.map((use) => use.host))]
  const [first, ...others] = hosts.map((host) => (typeof host.roles === 'string' ? [] : host.roles))
  const name = role.slice(role.indexOf(':') + 1).toLowerCase()
  const agent = hosts
    .flatMap((host) => host.agents)
    .find((item) => item.name.toLowerCase() === name || item.id.toLowerCase() === name)
  return {
    role,
    steps: uses.map(stepOf),
    roles: (first ?? [])
      .filter((item) => others.every((roles) => findListedRole(item.ref, roles)))
      .map(({ ref, title }) => ({ ref, title })),
    sameNameAgent: agent?.name ?? null,
  }
}

/** The missing roles in one sentence, for a start nobody is there to correct. */
export function missingRolesText(
  missing: readonly MissingRole[],
  stepName: (stepId: string) => string,
): string {
  const roles = missing.map(({ role, steps }) =>
    t('tasks.missingRole', {
      role,
      steps: listOf(
        steps.map(({ id, host }) =>
          host === null ? stepName(id) : t('tasks.missingRoleStepOn', { step: stepName(id), host }),
        ),
      ),
    }),
  )
  return t('tasks.missingRoles', { roles: listOf(roles) })
}
