import { useRef, type KeyboardEvent } from 'react'
import { DragDropVerticalIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  DEFAULT_SIDEBAR_STYLE,
  SIDEBAR_PAGES,
  SIDEBAR_STYLES,
  type SidebarPage,
  type SidebarStyle,
} from '@shared/settings'
import { Icon } from '@renderer/components/affect/app-shell'
import { SortableGroup, SortableList } from '@renderer/features/sidebar/sortable-list'
import { isDefaultPages, PAGE_ICON, pageRow } from '@renderer/features/sidebar/sidebar-pages'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError, SetButton, SettingSwitch } from './controls'
import { rowText, type RowDef } from './model'
import { Row, RowGroup, RowShell, RowText } from './rows'
import { useApply } from './use-apply'

const useAppearance = () => useHostScope().useSettingsStore((s) => s.settings.appearance)

function pageOf(row: RowDef): SidebarPage | undefined {
  return SIDEBAR_PAGES.find((page) => pageRow(page) === row.id)
}

const CLASSIC_PREVIEW_TOP_WIDTHS = ['70%', '60%', '50%', '62%', '48%', '56%', '44%'] as const
const ACTIVITY_PREVIEW_BOT_WIDTHS = ['62%', '54%', '60%'] as const
const ACTIVITY_PREVIEW_PROJECT_WIDTHS = ['66%', '50%', '46%'] as const

/** Miniature layout diagram for the Classic vs Activity bar sidebar style picker cards. */
function SidebarStylePreview({ style }: { style: SidebarStyle }) {
  if (style === 'classic') {
    return (
      <span className="kettu-sidebar-preview" aria-hidden="true">
        <span className="kettu-sidebar-preview__side">
          {CLASSIC_PREVIEW_TOP_WIDTHS.map((width, index) => (
            <span key={index} className="kettu-sidebar-preview__row">
              <i className="kettu-sidebar-preview__ic" />
              <span className="kettu-sidebar-preview__bar" style={{ width }} />
            </span>
          ))}
          <span className="kettu-sidebar-preview__sep" />
          <span className="kettu-sidebar-preview__row kettu-sidebar-preview__row--active">
            <i className="kettu-sidebar-preview__ic" />
            <span className="kettu-sidebar-preview__bar" style={{ width: '52%' }} />
          </span>
          <span className="kettu-sidebar-preview__row">
            <i className="kettu-sidebar-preview__ic" />
            <span className="kettu-sidebar-preview__bar" style={{ width: '66%' }} />
          </span>
        </span>
        <span className="kettu-sidebar-preview__main">
          <span
            className="kettu-sidebar-preview__bar kettu-sidebar-preview__bar--head"
            style={{ width: '55%' }}
          />
          <span
            className="kettu-sidebar-preview__bar kettu-sidebar-preview__bar--soft"
            style={{ width: '80%' }}
          />
          <span
            className="kettu-sidebar-preview__bar kettu-sidebar-preview__bar--soft"
            style={{ width: '64%' }}
          />
          <span className="kettu-sidebar-preview__composer" />
        </span>
      </span>
    )
  }

  return (
    <span className="kettu-sidebar-preview kettu-sidebar-preview--activity" aria-hidden="true">
      <span className="kettu-sidebar-preview__rail">
        <i className="kettu-sidebar-preview__tile" />
        <i className="kettu-sidebar-preview__tile">
          <b className="kettu-sidebar-preview__badge" />
        </i>
        <i className="kettu-sidebar-preview__tile" />
        <i className="kettu-sidebar-preview__tile" />
        <i className="kettu-sidebar-preview__tile">
          <b className="kettu-sidebar-preview__badge" />
        </i>
        <i className="kettu-sidebar-preview__tile" />
        <span className="kettu-sidebar-preview__rail-foot">
          <i className="kettu-sidebar-preview__tile" />
          <i className="kettu-sidebar-preview__tile" />
        </span>
      </span>
      <span className="kettu-sidebar-preview__rule" />
      <span className="kettu-sidebar-preview__side kettu-sidebar-preview__side--panel">
        <span
          className="kettu-sidebar-preview__bar kettu-sidebar-preview__bar--head"
          style={{ width: '40%' }}
        />
        {ACTIVITY_PREVIEW_BOT_WIDTHS.map((width, index) => (
          <span
            key={index}
            className={
              index === 0
                ? 'kettu-sidebar-preview__row kettu-sidebar-preview__row--active'
                : 'kettu-sidebar-preview__row'
            }
          >
            <i className="kettu-sidebar-preview__ic" />
            <span className="kettu-sidebar-preview__bar" style={{ width }} />
          </span>
        ))}
        <span className="kettu-sidebar-preview__sep" />
        <span
          className="kettu-sidebar-preview__bar kettu-sidebar-preview__bar--head"
          style={{ width: '44%' }}
        />
        {ACTIVITY_PREVIEW_PROJECT_WIDTHS.map((width, index) => (
          <span key={index} className="kettu-sidebar-preview__row">
            <i className="kettu-sidebar-preview__ic" />
            <span className="kettu-sidebar-preview__bar" style={{ width }} />
          </span>
        ))}
      </span>
      <span className="kettu-sidebar-preview__main">
        <span
          className="kettu-sidebar-preview__bar kettu-sidebar-preview__bar--head"
          style={{ width: '55%' }}
        />
        <span
          className="kettu-sidebar-preview__bar kettu-sidebar-preview__bar--soft"
          style={{ width: '80%' }}
        />
        <span
          className="kettu-sidebar-preview__bar kettu-sidebar-preview__bar--soft"
          style={{ width: '64%' }}
        />
        <span className="kettu-sidebar-preview__composer" />
      </span>
    </span>
  )
}

/** Two-column visual card selector for switching between Classic and Activity bar sidebar styles. */
function SidebarStylePicker({
  value,
  onChange,
}: {
  value: SidebarStyle
  onChange: (style: SidebarStyle) => void
}) {
  const { t } = useTranslation('settings')
  const buttonsRef = useRef<Partial<Record<SidebarStyle, HTMLButtonElement | null>>>({})

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, current: SidebarStyle) => {
    const idx = SIDEBAR_STYLES.indexOf(current)
    let nextIdx: number | null = null
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIdx = (idx + 1) % SIDEBAR_STYLES.length
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIdx = (idx - 1 + SIDEBAR_STYLES.length) % SIDEBAR_STYLES.length
    } else if (event.key === 'Home') {
      nextIdx = 0
    } else if (event.key === 'End') {
      nextIdx = SIDEBAR_STYLES.length - 1
    }
    if (nextIdx === null) return
    event.preventDefault()
    const next = SIDEBAR_STYLES[nextIdx]
    if (!next) return
    onChange(next)
    buttonsRef.current[next]?.focus()
  }

  return (
    <div className="k-plain">
      <RowShell id="sidebar-style">
        <div className="k-themes-wrap">
          <div
            role="radiogroup"
            aria-label={t('appearance.sidebarStyle.name')}
            className="k-themes kettu-sidebar-styles"
          >
            {SIDEBAR_STYLES.map((style) => {
              const selected = style === value
              return (
                <div key={style} className="k-theme-cell">
                  <button
                    ref={(el) => {
                      buttonsRef.current[style] = el
                    }}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    aria-pressed={selected}
                    data-sidebar-style-option={style}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => {
                      if (!selected) onChange(style)
                    }}
                    onKeyDown={(event) => handleKeyDown(event, style)}
                    className="k-theme"
                  >
                    <span className="k-theme__swatch" aria-hidden="true">
                      <SidebarStylePreview style={style} />
                    </span>
                    <span className="k-theme__name">
                      {selected && (
                        <span className="k-theme__check" aria-hidden="true">
                          <Icon icon={Tick02Icon} size={13} />
                        </span>
                      )}
                      <b>{t(`appearance.sidebarStyle.${style}.name`)}</b>
                    </span>
                    <small>{t(`appearance.sidebarStyle.${style}.description`)}</small>
                  </button>
                </div>
              )
            })}
          </div>
        </div>
      </RowShell>
    </div>
  )
}

/**
 * Settings > Appearance > Sidebar: the Classic / Activity bar style picker, the sidebar toggles,
 * and the shared page list (reordered by drag and shown/hidden by switch) with Restore default.
 */
export function SidebarCard({ rows }: { rows: RowDef[] }) {
  const { t } = useTranslation('settings')
  const { sidebarStyle: rawStyle, sidebarOrder: order, sidebarHidden: hidden } = useAppearance()
  const sidebarStyle: SidebarStyle = rawStyle ?? DEFAULT_SIDEBAR_STYLE
  const [apply, error] = useApply()
  const showStylePicker = rows.some((row) => row.id === 'sidebar-style')
  const toggles = rows.filter((row) => row.id !== 'sidebar-style' && !pageOf(row))
  const pages = rows.flatMap((row) => {
    const page = pageOf(row)
    return page ? [{ row, page }] : []
  })
  const move = (from: number, to: number) => {
    const moving = pages[from]?.page
    const target = pages[to]?.page
    if (!moving || !target || moving === target) return
    const next = [...order]
    const fromIdx = next.indexOf(moving)
    if (fromIdx < 0) return
    next.splice(fromIdx, 1)
    const toIdx = next.indexOf(target)
    if (toIdx < 0) return
    next.splice(from < to ? toIdx + 1 : toIdx, 0, moving)
    apply({ appearance: { sidebarOrder: next } })
  }
  const pagesHeading = t(
    sidebarStyle === 'activity'
      ? 'appearance.sidebarPages.headingActivity'
      : 'appearance.sidebarPages.headingClassic',
  )
  const pagesDescription = t(
    sidebarStyle === 'activity'
      ? 'appearance.sidebarPages.descriptionActivity'
      : 'appearance.sidebarPages.descriptionClassic',
  )

  return (
    <div className="kettu-sidebar-settings">
      {showStylePicker && (
        <SidebarStylePicker
          value={sidebarStyle}
          onChange={(next) => apply({ appearance: { sidebarStyle: next } })}
        />
      )}

      {toggles.length > 0 && (
        <RowGroup>
          {toggles.map((row) => (
            <Row key={row.id} row={row} />
          ))}
        </RowGroup>
      )}

      {pages.length > 0 && (
        <RowGroup>
          <RowShell>
            <div className="ui-sg-row">
              <RowText name={pagesHeading} description={pagesDescription} />
            </div>
          </RowShell>
          <SortableList className="k-sort-rows" onMove={move}>
            {pages.map(({ row, page }, index) => (
              <SortableGroup
                key={row.id}
                id={page}
                index={index}
                disabled={false}
                className="k-sort-row"
              >
                {(handleRef) => (
                  <RowShell id={row.id}>
                    <PageLine
                      name={rowText(row).name}
                      page={page}
                      shown={!hidden.includes(page)}
                      handleRef={handleRef}
                      onShow={(shown) =>
                        apply({
                          appearance: {
                            sidebarHidden: shown
                              ? hidden.filter((p) => p !== page)
                              : [...hidden, page],
                          },
                        })
                      }
                    />
                  </RowShell>
                )}
              </SortableGroup>
            ))}
          </SortableList>
          <RowShell>
            <div className="ui-sg-row k-sort-restore">
              <SetButton
                disabled={isDefaultPages(order, hidden)}
                onClick={() =>
                  apply({ appearance: { sidebarOrder: [...SIDEBAR_PAGES], sidebarHidden: [] } })
                }
              >
                {t('appearance.sidebarPages.restore')}
              </SetButton>
              <ControlError error={error} />
            </div>
          </RowShell>
        </RowGroup>
      )}
    </div>
  )
}

function PageLine({
  name,
  page,
  shown,
  handleRef,
  onShow,
}: {
  name: string
  page: SidebarPage
  shown: boolean
  handleRef: (element: Element | null) => void
  onShow: (shown: boolean) => void
}) {
  const { t } = useTranslation('settings')
  const move = t('appearance.sidebarPages.move', { name })
  return (
    <div className="ui-sg-row k-sort-line">
      <button
        ref={handleRef}
        type="button"
        className="k-sort-handle"
        aria-label={move}
        title={move}
      >
        <Icon icon={DragDropVerticalIcon} size={16} />
      </button>
      <span className="k-sort-icon" aria-hidden>
        <Icon icon={PAGE_ICON[page]} size={16} />
      </span>
      <span className="ui-sg-label">
        <b>{name}</b>
      </span>
      <span className="ui-sg-control">
        <SettingSwitch label={name} checked={shown} onChange={onShow} />
      </span>
    </div>
  )
}
