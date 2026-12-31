// Collapsible starter role template cards shown at the top of Settings › Roles › New role.

import { useId, useState } from 'react'
import { ArrowDown01Icon, ArrowRight01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@renderer/components/ui/collapsible'
import { readJson, writeJson } from '@renderer/lib/storage'
import { cn } from '@renderer/lib/utils'
import { Pill } from '../controls'
import {
  ROLE_STARTER_TEMPLATES,
  type RoleStarterTemplate,
  type RoleStarterTemplateKey,
} from './role-templates'

export const ROLE_TEMPLATES_OPEN_KEY = 'kettu.roles.templatesOpen'

const COLLAPSIBLE_PANEL =
  'h-(--collapsible-panel-height) overflow-hidden transition-[height] duration-(--duration-base) ease-out-expo data-ending-style:h-0 data-starting-style:h-0'

export function NewRoleTemplates({
  activeKey,
  isCopy = false,
  disabled = false,
  onSelect,
}: {
  activeKey: RoleStarterTemplateKey | null
  /** Start collapsed when duplicating or copying an existing role so copied fields stay front and center. */
  isCopy?: boolean
  disabled?: boolean
  onSelect: (key: RoleStarterTemplateKey) => void
}) {
  const { t } = useTranslation('settings')
  const [open, setOpen] = useState(() =>
    isCopy ? false : readJson<unknown>(ROLE_TEMPLATES_OPEN_KEY, true) !== false,
  )
  const activeTemplate = activeKey
    ? (ROLE_STARTER_TEMPLATES.find((entry) => entry.key === activeKey) ?? null)
    : null

  const handleOpenChange = (next: boolean) => {
    setOpen(next)
    if (!isCopy) writeJson(ROLE_TEMPLATES_OPEN_KEY, next)
  }

  return (
    <section className="kro-templates" aria-label={t('roles.templatesSection.heading')}>
      <Collapsible open={open} onOpenChange={handleOpenChange}>
        <CollapsibleTrigger className="kro-tpl-head">
          <span className="kro-tpl-head__top">
            <span className="kro-tpl-head__title">
              <Icon icon={ArrowDown01Icon} size={14} />
              <span className="kro-tpl-head__heading">{t('roles.templatesSection.heading')}</span>
              <span className="ui-as-section-head__count">{ROLE_STARTER_TEMPLATES.length}</span>
              {!open && activeTemplate && (
                <span className="kro-tpl-head__picked">
                  <span>{t(activeTemplate.titleKey)}</span>
                  <Icon icon={Tick02Icon} size={12} />
                </span>
              )}
            </span>
            <span aria-hidden className="kro-tpl-head__action">
              {t(open ? 'roles.templatesSection.collapse' : 'roles.templatesSection.expand')}
            </span>
          </span>
          {open && (
            <span className="kro-tpl-head__note">{t('roles.templatesSection.fillHint')}</span>
          )}
        </CollapsibleTrigger>
        <CollapsibleContent className={cn(COLLAPSIBLE_PANEL, 'kro-tpl-panel')}>
          <div className="kro-tpl-panel__body">
            <RoleTemplateCards activeKey={activeKey} disabled={disabled} onSelect={onSelect} />
          </div>
        </CollapsibleContent>
      </Collapsible>
    </section>
  )
}

export function RoleTemplateCards({
  activeKey = null,
  disabled = false,
  onSelect,
}: {
  activeKey?: RoleStarterTemplateKey | null
  disabled?: boolean
  onSelect: (key: RoleStarterTemplateKey) => void
}) {
  return (
    <div className="kro-tpl-grid">
      {ROLE_STARTER_TEMPLATES.map((template) => (
        <RoleTemplateCard
          key={template.key}
          template={template}
          selected={activeKey === template.key}
          disabled={disabled}
          onSelect={onSelect}
        />
      ))}
    </div>
  )
}

function RoleTemplateCard({
  template,
  selected,
  disabled,
  onSelect,
}: {
  template: RoleStarterTemplate
  selected: boolean
  disabled: boolean
  onSelect: (key: RoleStarterTemplateKey) => void
}) {
  const { t } = useTranslation('settings')
  const descriptionId = useId()
  const title = t(template.titleKey)
  return (
    <button
      type="button"
      disabled={disabled}
      data-selected={selected || undefined}
      aria-current={selected ? 'true' : undefined}
      aria-label={t('roles.templatesSection.fill', { name: title })}
      aria-describedby={descriptionId}
      onClick={() => onSelect(template.key)}
      className="ui-sg-card kro-tpl-card"
    >
      <b>{title}</b>
      <p id={descriptionId}>{t(template.descriptionKey)}</p>
      <span className="kro-tpl-card__foot">
        <Pill>{template.slug}</Pill>
        <span aria-hidden className="kro-tpl-card__use">
          {selected ? (
            <>
              {t('roles.templatesSection.selected')} <Icon icon={Tick02Icon} size={12} />
            </>
          ) : (
            <>
              {t('roles.templatesSection.use')} <Icon icon={ArrowRight01Icon} size={12} />
            </>
          )}
        </span>
      </span>
    </button>
  )
}
