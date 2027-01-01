import type { ReactNode } from 'react'
import { SlidersHorizontalIcon } from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type { DiagnosticsStatus, HostInfo } from '@shared/remote/host-admin'
import { useHostContext } from '@renderer/lib/host-features'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { DebugModeRow } from './debug-mode'
import { StorageGroup } from './storage-section'
import type { GroupDef, RowDef, SectionDef } from './model'
import {
  DataFolderActions,
  DataFolderText,
  DetailedRecords,
  LogsFolderActions,
  RecordPerformance,
  RecordSteps,
  ReportProblem,
  RestartApp,
  ScratchRootLocation,
  ScratchSessionSubdirs,
} from './data-controls'
import { HardwareAcceleration } from './graphics-row'
import { Proxy } from './proxy-control'
import { RemoveAll } from './browser-controls'

function group(id: string, label: string): GroupDef {
  return { id, label }
}

export interface AdvancedSectionInput {
  t: TFunction<'settings'>
  onHost: { context?: 'web'; host?: string }
  remote: boolean
  info: HostInfo | null
  diagnostics: DiagnosticsStatus | null
  hasCustomScratchRoot?: boolean
}

/** Builds Settings › Advanced, exposing host diagnostics to paired devices when supported. */
export function buildAdvancedSection({
  t,
  onHost,
  remote,
  info,
  diagnostics,
  hasCustomScratchRoot = false,
}: AdvancedSectionInput): SectionDef {
  const data = group('data', t('advanced.groups.data'))
  const supportsDiagnostics = !remote || info?.diagnostics === true
  const supportsStorage = !remote || info?.storage === true
  const showLogs = !remote || Boolean(info?.logsPath)
  const showRecordSteps = !remote || (supportsDiagnostics && diagnostics?.canRecord === true)
  const showRecordPerf = !remote || (supportsDiagnostics && diagnostics?.canPerfRecord === true)
  const showDetailedRecords = supportsDiagnostics
  const showDebugMode = !remote || (supportsDiagnostics && diagnostics !== null)
  const debugOn = diagnostics?.debug.on === true
  return {
    id: 'advanced',
    title: t('sections.advanced'),
    description: t('pages.advanced', onHost),
    icon: SlidersHorizontalIcon,
    rows: [
      {
        id: 'proxy',
        setting: 'advanced.proxy',
        group: group('network', t('advanced.groups.network')),
        layout: 'block',
        render: (text) => <Proxy label={text} />,
      },
      ...(remote
        ? []
        : [
            {
              id: 'hardware-acceleration',
              setting: 'advanced.hardware-acceleration',
              group: group('graphics', t('advanced.groups.graphics')),
              render: () => (
                <HardwareAcceleration label={t('advanced.hardwareAcceleration.name')} />
              ),
            } satisfies RowDef,
          ]),
      {
        id: 'report',
        setting: 'advanced.report',
        group: data,
        render: () => <ReportProblem />,
      },
      ...(showLogs
        ? [
            {
              id: 'logs',
              setting: 'advanced.logs',
              group: data,
              render: () => <LogsFolderActions />,
            } satisfies RowDef,
          ]
        : []),
      ...(showRecordSteps
        ? [
            {
              id: 'record-steps',
              setting: 'advanced.record-steps',
              group: data,
              render: () => <RecordSteps />,
            } satisfies RowDef,
          ]
        : []),
      ...(showRecordPerf
        ? [
            {
              id: 'record-perf',
              setting: 'advanced.record-perf',
              group: data,
              render: () => <RecordPerformance />,
            } satisfies RowDef,
          ]
        : []),
      ...(showDetailedRecords
        ? [
            {
              id: 'detailed-records',
              setting: 'advanced.detailed-records',
              group: data,
              render: () => <DetailedRecords label={t('advanced.detailedRecords.name')} />,
            } satisfies RowDef,
          ]
        : []),
      ...(showDebugMode
        ? [
            {
              id: 'debug-mode',
              setting: 'advanced.debug-mode',
              description: debugOn
                ? t('advanced.debugMode.descriptionOn')
                : t('advanced.debugMode.description'),
              group: data,
              layout: 'block' as const,
              render: (text: ReactNode) => (
                <DebugModeRow text={text} hostName={onHost.host ?? ''} />
              ),
            } satisfies RowDef,
          ]
        : []),
      ...(!remote
        ? [
            {
              id: 'restart',
              setting: 'advanced.restart',
              group: data,
              here: true,
              render: () => <RestartApp />,
            } satisfies RowDef,
          ]
        : []),
      {
        id: 'scratch-root',
        setting: 'advanced.scratch-root',
        group: data,
        layout: 'bare',
        render: (text) => <ScratchRootLocation text={text} />,
      },
      ...(hasCustomScratchRoot
        ? [
            {
              id: 'scratch-session-subdirs',
              setting: 'advanced.scratch-session-subdirs',
              group: data,
              layout: 'bare' as const,
              render: (text: ReactNode) => <ScratchSessionSubdirs text={text} />,
            } satisfies RowDef,
          ]
        : []),
      {
        id: 'data-folder',
        setting: 'advanced.data-folder',
        rich: <DataFolderText />,
        group: data,
        render: () => <DataFolderActions />,
      },
      ...(supportsStorage
        ? [
            {
              id: 'storage',
              setting: 'advanced.storage',
              group: {
                id: 'storage',
                label: t('advanced.groups.storage'),
                unlabeled: true,
                card: () => <StorageGroup />,
              },
              render: () => null,
            } satisfies RowDef,
          ]
        : []),
      {
        id: 'remove-sessions',
        setting: 'advanced.remove-sessions',
        group: group('danger', t('advanced.groups.danger')),
        render: () => <RemoveAll />,
      },
    ],
  }
}

export function useAdvancedSection(): SectionDef {
  const { t } = useTranslation('settings')
  const onHost = useHostContext()
  const scope = useHostScope()
  const remote = isWeb || scope.hostId !== null
  const info = scope.useInfoStore((s) => s.info)
  const diagnostics = scope.useDiagnosticsStore((s) => s.status)
  const hasCustomScratchRoot = scope.useSettingsStore((s) =>
    Boolean(s.settings?.general.scratchRoot),
  )
  return buildAdvancedSection({ t, onHost, remote, info, diagnostics, hasCustomScratchRoot })
}
