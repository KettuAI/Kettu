// Public barrel for the reusable external migration engine (`#3451` and `#6809`).

export {
  defaultWorkbenchPaths,
  detectExternalWorkbenches,
  type DetectWorkbenchesOptions,
} from './detect'
export {
  MigratorCancelledError,
  MigratorIntegrityError,
  MigratorRunner,
  type EnsureMigratorResult,
  type MigratorRunnerOptions,
  type RunMigratorScanOptions,
  type RunMigratorScanResult,
} from './migrator-runner'
export {
  extractBotWorkspaceFilesFromTarget,
  inspectOfflineMigrationTarget,
  type OfflineImportInspectResult,
} from './offline-import'
export {
  isMigrationCredentialPath,
  sanitizeMigrationPlanSecrets,
  scanMigrationTextForSecrets,
} from './secret-scan'
export {
  createHostMigration,
  type HostMigrationBundle,
  type HostMigrationWiring,
} from './host-wiring'
export {
  createProjectChangeBatcher,
  MigrationService,
  type MigrationServiceAgentInfo,
  type MigrationServiceDeps,
  type ProjectChangeBatcher,
} from './service'
