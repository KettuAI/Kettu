import { useRef, type KeyboardEvent, type ReactNode } from 'react'
import { DragDropVerticalIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  DEFAULT_SETTINGS,
  DEFAULT_SIDEBAR_STYLE,
  readSidebarArrangement,
  SIDEBAR_PAGES,
  SIDEBAR_STYLES,
  isSidebarPage,
  type SidebarArrangement,
  type SidebarPage,
  type SidebarStyle,
} from '@shared/settings'
import { fullSidebarOrder, isDefaultSidebar } from '@shared/sidebar-pages'
import { Icon } from '@renderer/components/affect/app-shell'
import { SortableGroup, SortableList } from '@renderer/features/sidebar/sortable-list'
import { PluginHomeButton } from '@renderer/features/slots/slot-menu'
import { useSidebarPages, type SidebarPageEntry } from '@renderer/features/slots/sidebar-slot'
import { useHostScope } from '@renderer/stores/host-scope'
import { useOtherHosts } from '@renderer/stores/hosts'
import { ControlError, SetButton, SettingSwitch } from './controls'
import { rowText, type RowDef } from './model'
import { Row, RowGroup, RowShell, RowText } from './rows'
import { useApply } from './use-apply'

const useAppearance = () => useHostScope().useSettingsStore((s) => s.settings.appearance)

function pageOf(row: RowDef): SidebarPage | undefined {
  const page = row.id.startsWith('sidebar-') ? row.id.slice('sidebar-'.length) : null
  return isSidebarPage(page) ? page : undefined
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

const PREVIEW_MAIN = (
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
)

function PreviewRow({ kind, width }: { kind: 'bot' | 'folder' | 'host'; width: string }) {
  return (
    <span className="kettu-sidebar-preview__row" data-kind={kind}>
      <i className="kettu-sidebar-preview__ic" />
      <span
        className={
          kind === 'host'
            ? 'kettu-sidebar-preview__bar kettu-sidebar-preview__bar--head'
            : 'kettu-sidebar-preview__bar'
        }
        style={{ width }}
      />
    </span>
  )
}

/** Miniature of the sidebar with several computers: Flat, or one group per computer. */
function SidebarArrangementPreview({ arrangement }: { arrangement: SidebarArrangement }) {
  return (
    <span className="kettu-sidebar-preview kettu-sidebar-preview--arrange" aria-hidden="true">
      <span className="kettu-sidebar-preview__side kettu-sidebar-preview__side--wide">
        {arrangement === 'flat' ? (
          <>
            <span
              className="kettu-sidebar-preview__bar kettu-sidebar-preview__bar--head"
              style={{ width: '24%' }}
            />
            <PreviewRow kind="bot" width="62%" />
            <PreviewRow kind="bot" width="50%" />
            <PreviewRow kind="bot" width="58%" />
            <span
              className="kettu-sidebar-preview__bar kettu-sidebar-preview__bar--head"
              style={{ width: '30%' }}
            />
            <PreviewRow kind="folder" width="64%" />
            <PreviewRow kind="folder" width="52%" />
            <PreviewRow kind="folder" width="60%" />
            <PreviewRow kind="folder" width="46%" />
            <PreviewRow kind="folder" width="56%" />
          </>
        ) : (
          <>
            <PreviewRow kind="host" width="34%" />
            <PreviewRow kind="bot" width="58%" />
            <PreviewRow kind="folder" width="50%" />
            <PreviewRow kind="folder" width="62%" />
            <PreviewRow kind="host" width="40%" />
            <PreviewRow kind="bot" width="54%" />
            <PreviewRow kind="folder" width="60%" />
            <PreviewRow kind="host" width="30%" />
          </>
        )}
        <span className="kettu-sidebar-preview__foot" />
      </span>
      {PREVIEW_MAIN}
    </span>
  )
}

/** Two cards with a preview each, chosen like radios; arrows move between them. */
function PreviewPicker<T extends string>({
  rowId,
  label,
  options,
  value,
  disabled = false,
  preview,
  name,
  description,
  badge,
  onChange,
}: {
  rowId: string
  label: string
  options: readonly T[]
  value: T
  disabled?: boolean
  preview: (option: T) => ReactNode
  name: (option: T) => string
  description: (option: T) => string
  badge?: (option: T) => string | undefined
  onChange: (option: T) => void
}) {
  const buttonsRef = useRef<Partial<Record<T, HTMLButtonElement | null>>>({})

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, current: T) => {
    const idx = options.indexOf(current)
    let nextIdx: number | null = null
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIdx = (idx + 1) % options.length
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIdx = (idx - 1 + options.length) % options.length
    } else if (event.key === 'Home') {
      nextIdx = 0
    } else if (event.key === 'End') {
      nextIdx = options.length - 1
    }
    if (nextIdx === null) return
    event.preventDefault()
    const next = options[nextIdx]
    if (!next) return
    onChange(next)
    buttonsRef.current[next]?.focus()
  }

  return (
    <RowShell id={rowId}>
      <div className="k-themes-wrap">
        <div
          role="radiogroup"
          aria-label={label}
          aria-disabled={disabled || undefined}
          className="k-themes kettu-sidebar-styles"
        >
          {options.map((option) => {
            const selected = option === value
            const tag = badge?.(option)
            return (
              <div key={option} className="k-theme-cell">
                <button
                  ref={(el) => {
                    buttonsRef.current[option] = el
                  }}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  aria-pressed={selected}
                  disabled={disabled}
                  data-sidebar-style-option={option}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => {
                    if (!selected) onChange(option)
                  }}
                  onKeyDown={(event) => handleKeyDown(event, option)}
                  className="k-theme"
                >
                  <span className="k-theme__swatch" aria-hidden="true">
                    {preview(option)}
                  </span>
                  <span className="k-theme__name">
                    {selected && (
                      <span className="k-theme__check" aria-hidden="true">
                        <Icon icon={Tick02Icon} size={13} />
                      </span>
                    )}
                    <b>{name(option)}</b>
                    {tag && <span className="kettu-sidebar-styles__tag">{tag}</span>}
                  </span>
                  <small>{description(option)}</small>
                </button>
              </div>
            )
          })}
        </div>
      </div>
    </RowShell>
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
  return (
    <div className="k-plain">
      <PreviewPicker
        rowId="sidebar-style"
        label={t('appearance.sidebarStyle.name')}
        options={SIDEBAR_STYLES}
        value={value}
        preview={(style) => <SidebarStylePreview style={style} />}
        name={(style) => t(`appearance.sidebarStyle.${style}.name`)}
        description={(style) => t(`appearance.sidebarStyle.${style}.description`)}
        onChange={onChange}
      />
    </div>
  )
}

const ARRANGEMENT_ORDER = ['flat', 'byHost'] as const satisfies readonly SidebarArrangement[]

/**
 * The one switch for how several computers are laid out. With one computer both look the same,
 * so it stays visible but off, saying why.
 */
function SidebarArrangementPicker({
  value,
  onChange,
}: {
  value: SidebarArrangement
  onChange: (next: SidebarArrangement) => void
}) {
  const { t } = useTranslation('settings')
  const single = useOtherHosts().length === 0
  const label = t('appearance.sidebarArrangement.name')
  return (
    <div className="k-plain kettu-sidebar-arrangement" data-single={single || undefined}>
      <div className="kettu-sidebar-arrangement__text">
        <b>{label}</b>
        <span>
          {single
            ? t('appearance.sidebarArrangement.single')
            : t('appearance.sidebarArrangement.description')}
        </span>
      </div>
      <PreviewPicker
        rowId="sidebar-arrangement"
        label={label}
        options={ARRANGEMENT_ORDER}
        value={value}
        disabled={single}
        preview={(arrangement) => <SidebarArrangementPreview arrangement={arrangement} />}
        name={(arrangement) => t(`appearance.sidebarArrangement.${arrangement}.name`)}
        description={(arrangement) => t(`appearance.sidebarArrangement.${arrangement}.description`)}
        badge={(arrangement) =>
          arrangement === DEFAULT_SETTINGS.appearance.sidebarArrangement
            ? t('appearance.sidebarArrangement.default')
            : undefined
        }
        onChange={onChange}
      />
    </div>
  )
}

/**
 * Settings > Appearance > Sidebar: the Classic / Activity bar style picker, the sidebar toggles,
 * and the shared page list (reordered by drag and shown/hidden by switch) with Restore default.
 */
export function SidebarCard({ rows }: { rows: RowDef[] }) {
  const { t } = useTranslation('settings')
  const {
    sidebarStyle: rawStyle,
    sidebarArrangement,
    sidebarOrder: stored,
    sidebarHidden: hidden,
  } = useAppearance()
  const sidebarStyle: SidebarStyle = rawStyle ?? DEFAULT_SIDEBAR_STYLE
  const [apply, error] = useApply()
  const showStylePicker = rows.some((row) => row.id === 'sidebar-style')
  const showArrangementPicker = rows.some((row) => row.id === 'sidebar-arrangement')
  const toggles = rows.filter(
    (row) => row.id !== 'sidebar-style' && row.id !== 'sidebar-arrangement' && !pageOf(row),
  )
  const there = useSidebarPages()
  const order = fullSidebarOrder(
    stored,
    there.map(({ key }) => key),
  )
  const pages = rows.flatMap((row) => {
    const page = pageOf(row)
    const entry = there.find(({ key }) => key === page)
    return page && entry ? [{ row, page, entry }] : []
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

      {showArrangementPicker && (
        <SidebarArrangementPicker
          value={readSidebarArrangement(sidebarArrangement)}
          onChange={(next) => apply({ appearance: { sidebarArrangement: next } })}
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
            {pages.map(({ row, page, entry }, index) => (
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
                      entry={entry}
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
                disabled={isDefaultSidebar(stored, hidden)}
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
  entry,
  shown,
  handleRef,
  onShow,
}: {
  name: string
  entry: SidebarPageEntry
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
        <Icon icon={entry.icon} size={16} />
      </span>
      <span className="ui-sg-label">
        <b>
          {name}
          {entry.plugin && entry.plugin.title !== entry.label && (
            <span className="k-sort-from">{entry.plugin.title}</span>
          )}
        </b>
      </span>
      <span className="ui-sg-control">
        {entry.plugin && <PluginHomeButton plugin={entry.plugin} />}
        <SettingSwitch label={name} checked={shown} onChange={onShow} />
      </span>
    </div>
  )
}
