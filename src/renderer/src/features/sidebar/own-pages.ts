// Kettu's own pages of the sidebar, as entries of the slot plugins add theirs to.

import {
  KanbanIcon,
  PieChartIcon,
  StackStarIcon,
  Store01Icon,
  TimeScheduleIcon,
} from '@hugeicons/core-free-icons'
import type { OwnPage } from '@renderer/features/slots/own-types'
import { i18n } from '@renderer/lib/i18n'
import {
  openArtifacts,
  openMarketplace,
  openOverview,
  openRoutines,
  openUsage,
} from '@renderer/stores/view'

export const KETTU_PAGES: readonly OwnPage[] = [
  {
    key: 'overview',
    icon: KanbanIcon,
    label: () => i18n.t('sidebar:nav.overview'),
    open: openOverview,
    shows: (main) => main.kind === 'overview',
  },
  {
    key: 'artifacts',
    icon: StackStarIcon,
    label: () => i18n.t('sidebar:nav.artifacts'),
    open: openArtifacts,
    shows: (main) =>
      main.kind === 'artifacts' || (main.kind === 'artifact' && main.back.kind === 'artifacts'),
  },
  {
    key: 'routines',
    icon: TimeScheduleIcon,
    label: () => i18n.t('sidebar:nav.routines'),
    open: openRoutines,
    shows: (main) => main.kind === 'routines' || main.kind === 'routine',
  },
  {
    key: 'marketplace',
    icon: Store01Icon,
    label: () => i18n.t('sidebar:nav.marketplace'),
    open: () => openMarketplace(),
    shows: (main) => main.kind === 'marketplace',
  },
  {
    key: 'usage',
    icon: PieChartIcon,
    label: () => i18n.t('usage:nav.usage'),
    open: openUsage,
    shows: (main) => main.kind === 'usage',
  },
]
