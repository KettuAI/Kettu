// The menus that narrow the archived list.

import { useState } from 'react'
import { ArrowDown01Icon, Search01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentId } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { attachGlideFill, supportsFineHover, type GlideFillOptions } from '@renderer/lib/glide-fill'
import { cn } from '@renderer/lib/utils'
import type { FacetOption } from './archived-model'

const ARCHIVED_FILTER_GLIDE: GlideFillOptions = {
  resolve: (target) => {
    const row = target.closest('.k-ar-mi')
    if (row) return row.matches(':disabled') ? null : row
    if (target.closest('.k-ar-pop__empty')) return null
    return undefined
  },
  followFocus: true,
}

function attachArchivedFilterGlide(el: HTMLDivElement | null): (() => void) | void {
  if (!el || !supportsFineHover()) return
  return attachGlideFill(el, ARCHIVED_FILTER_GLIDE)
}

export function ProjectFilterMenu({
  value,
  selectedLabel,
  total,
  options,
  onChange,
}: {
  value: string | null
  selectedLabel: string | null
  total: number
  options: readonly FacetOption[]
  onChange: (next: string | null) => void
}) {
  const { t } = useTranslation('settings')
  const [open, setOpen] = useState(false)
  const [find, setFind] = useState('')
  const needle = find.trim().toLowerCase()
  const shown = needle ? options.filter((o) => o.label.toLowerCase().includes(needle)) : options

  const pick = (next: string | null) => {
    onChange(next)
    setOpen(false)
    setFind('')
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) setFind('')
      }}
    >
      <PopoverTrigger
        render={
          <button
            type="button"
            className={cn('k-ar-fb', value !== null && 'is-set')}
            aria-label={t('archived.filterProject')}
          />
        }
      >
        <span className="k-ar-fb__label">
          {t('archived.project')}
          {selectedLabel !== null && (
            <>
              {': '}
              <span className="k-ar-fb__val">{selectedLabel}</span>
            </>
          )}
        </span>
        <Icon icon={ArrowDown01Icon} size={12} />
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={6} className="k-ar-pop">
        {options.length > 1 && (
          <label className="k-ar-pop__search">
            <Icon icon={Search01Icon} size={14} />
            <input
              type="text"
              value={find}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              placeholder={t('archived.findProject')}
              aria-label={t('archived.findProject')}
              onChange={(e) => setFind(e.target.value)}
            />
          </label>
        )}
        <div
          ref={attachArchivedFilterGlide}
          className="k-ar-pop__list"
          role="listbox"
          aria-label={t('archived.filterProject')}
        >
          {needle === '' && (
            <>
              <button
                type="button"
                role="option"
                aria-selected={value === null}
                className={cn('k-ar-mi', value === null && 'is-on')}
                onClick={() => pick(null)}
              >
                <span className="k-ar-mi__t">{t('archived.allProjects')}</span>
                <span className="k-ar-mi__k k-num">{total}</span>
                {value === null && (
                  <span className="k-ar-mi__ck">
                    <Icon icon={Tick02Icon} size={14} />
                  </span>
                )}
              </button>
              {options.length > 0 && <div className="k-ar-pop__div" />}
            </>
          )}
          {shown.map((opt) => (
            <button
              key={opt.id}
              type="button"
              role="option"
              aria-selected={value === opt.id}
              className={cn('k-ar-mi', value === opt.id && 'is-on')}
              onClick={() => pick(opt.id)}
            >
              <span className="k-ar-mi__ico" aria-hidden="true">
                <ProjectMark icon={opt.icon} size={14} fallback="folder-glyph" />
              </span>
              <span className="k-ar-mi__t">{opt.label}</span>
              <span className="k-ar-mi__k k-num">{opt.count}</span>
              {value === opt.id && (
                <span className="k-ar-mi__ck">
                  <Icon icon={Tick02Icon} size={14} />
                </span>
              )}
            </button>
          ))}
          {shown.length === 0 && (
            <div className="k-ar-pop__empty">{t('archived.noProjectMatch')}</div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}

export function AgentFilterMenu({
  value,
  selectedLabel,
  total,
  options,
  hostId,
  onChange,
}: {
  value: AgentId | null
  selectedLabel: string | null
  total: number
  options: readonly (FacetOption & { agentId: AgentId })[]
  hostId: string | null
  onChange: (next: AgentId | null) => void
}) {
  const { t } = useTranslation('settings')
  const [open, setOpen] = useState(false)

  const pick = (next: AgentId | null) => {
    onChange(next)
    setOpen(false)
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            className={cn('k-ar-fb', value !== null && 'is-set')}
            aria-label={t('archived.filterAgent')}
          />
        }
      >
        <span className="k-ar-fb__label">
          {t('archived.agent')}
          {selectedLabel !== null && (
            <>
              {': '}
              <span className="k-ar-fb__val">{selectedLabel}</span>
            </>
          )}
        </span>
        <Icon icon={ArrowDown01Icon} size={12} />
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={6} className="k-ar-pop">
        <div
          ref={attachArchivedFilterGlide}
          className="k-ar-pop__list"
          role="listbox"
          aria-label={t('archived.filterAgent')}
        >
          <button
            type="button"
            role="option"
            aria-selected={value === null}
            className={cn('k-ar-mi', value === null && 'is-on')}
            onClick={() => pick(null)}
          >
            <span className="k-ar-mi__t">{t('archived.allAgents')}</span>
            <span className="k-ar-mi__k k-num">{total}</span>
            {value === null && (
              <span className="k-ar-mi__ck">
                <Icon icon={Tick02Icon} size={14} />
              </span>
            )}
          </button>
          {options.length > 0 && <div className="k-ar-pop__div" />}
          {options.map((opt) => (
            <button
              key={opt.id}
              type="button"
              role="option"
              aria-selected={value === opt.agentId}
              className={cn('k-ar-mi', value === opt.agentId && 'is-on')}
              onClick={() => pick(opt.agentId)}
            >
              <span className="k-ar-mi__ico" aria-hidden="true">
                <AgentMark agent={opt.agentId} size={15} hostId={hostId} />
              </span>
              <span className="k-ar-mi__t">{opt.label}</span>
              <span className="k-ar-mi__k k-num">{opt.count}</span>
              {value === opt.agentId && (
                <span className="k-ar-mi__ck">
                  <Icon icon={Tick02Icon} size={14} />
                </span>
              )}
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  )
}
