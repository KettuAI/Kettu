// Settings, Archived as data.

import { Archive03Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { ArchivedSection } from './archived-section'
import type { SectionDef } from './model'

export function useArchivedSection(): SectionDef {
  const { t } = useTranslation('settings')
  return {
    id: 'archived',
    title: t('sections.archived'),
    description: t('pages.archived'),
    icon: Archive03Icon,
    rows: [
      {
        id: 'archived',
        setting: 'archived.sessions',
        searchOnly: true,
        render: () => null,
      },
    ],
    footer: <ArchivedSection />,
  }
}
