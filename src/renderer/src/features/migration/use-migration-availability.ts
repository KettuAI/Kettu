import { useEffect } from 'react'
import {
  detectMigration,
  migrationAvailability,
  migrationHostKey,
  useMigrationStore,
  type MigrationAvailability,
} from '@renderer/stores/migration'

/**
 * Whether `hostId` can migrate from another tool, asked while `active`. Everything that offers a
 * migration reads it here and offers one only when it is `available`.
 */
export function useMigrationAvailability(
  hostId: string | null,
  active: boolean,
): MigrationAvailability {
  const hostKey = migrationHostKey(hostId)
  useEffect(() => {
    if (active) void detectMigration(hostId)
  }, [active, hostId])
  return useMigrationStore((s) => migrationAvailability(s.byHost[hostKey]))
}
