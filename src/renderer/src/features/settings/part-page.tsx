import { ArrowLeft01Icon } from '@hugeicons/core-free-icons'
import { Icon } from '@renderer/components/affect/app-shell'
import { openSettingsItem } from '@renderer/stores/view'
import type { SectionDef } from './model'
import { PageHeader, SectionBody } from './rows'

/** A part's page inside the section that took it in, with the way back to that section. */
export function PartPage({ page, part }: { page: SectionDef; part: SectionDef }) {
  return (
    <section aria-labelledby={`settings-${part.id}`}>
      <button type="button" onClick={() => openSettingsItem(page.id, null)} className="k-back">
        <Icon icon={ArrowLeft01Icon} size={14} />
        {page.title}
      </button>
      <PageHeader id={`settings-${part.id}`} title={part.title}>
        {part.description}
      </PageHeader>
      <SectionBody section={part} />
      {part.footer}
    </section>
  )
}
