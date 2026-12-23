import { sshServerDisplayName } from '@shared/ssh-vault'
import type { SshEntryTarget } from '@shared/thread'

const SHORT_NAME_CHARS = 20

/** The name cut short, for a menu or button that cannot cut it itself. */
export function shortSshTargetName(target: Pick<SshEntryTarget, 'name' | 'alias'>): string {
  const name = Array.from(sshServerDisplayName(target))
  return name.length > SHORT_NAME_CHARS
    ? `${name
        .slice(0, SHORT_NAME_CHARS - 1)
        .join('')
        .trimEnd()}\u2026`
    : name.join('')
}
