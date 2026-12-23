// A server in an SSH card: the name the user gave it, with its address beside it, since a name alone
// can be another server's too.

import { sshServerDisplayName } from '@shared/ssh-vault'
import type { SshEntryTarget } from '@shared/thread'

/** A long name is cut and a long address wraps, so the address always shows whole. */
export function SshTargetLabel({ target }: { target: Omit<SshEntryTarget, 'id' | 'tier'> }) {
  const name = sshServerDisplayName(target)
  return (
    <>
      <span
        dir="auto"
        title={name}
        className="max-w-56 min-w-0 truncate font-medium text-foreground"
      >
        {name}
      </span>
      <span dir="ltr" className="min-w-0 font-mono [overflow-wrap:anywhere] text-secondary">
        {target.endpoint}
      </span>
    </>
  )
}
