// 输入框提示词暂存与草稿箱（Prompt Stash）底栏轻控件：
// 有输入时展示一键暂存图标，有暂存条目时展示 0 条隐藏的草稿箱角标与弹出列表，
// 点击仅恢复到输入框，绝不自动发送。

import { useState } from 'react'
import {
  Archive02Icon,
  ArchiveArrowDownIcon,
  ArrowTurnBackwardIcon,
  AtIcon,
  Attachment01Icon,
  Delete02Icon,
  StackStarIcon,
} from '@hugeicons/core-free-icons'
import { Trans, useTranslation } from 'react-i18next'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { usePhoneWindow } from '@renderer/features/shell/narrow'
import { mediumAgo } from '@renderer/lib/format'
import { formatShortcut, menuCollisionPadding } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import {
  countStashedMentions,
  formatStashedPromptPreview,
  PROMPT_STASH_SHORTCUT,
  type StashedPrompt,
} from '@renderer/stores/prompt-stash'
import type { PromptStashController } from './use-prompt-stash'

/** 底栏轻量 Prompt Stash 控件：有输入时显示一键暂存图标，有暂存时显示 0 条隐藏的草稿箱角标。 */
export function PromptStashControls({ stash }: { stash: PromptStashController }) {
  const { t } = useTranslation('composer')
  const phone = usePhoneWindow()
  const [confirmClear, setConfirmClear] = useState(false)
  const shortcut = formatShortcut(PROMPT_STASH_SHORTCUT)
  const count = stash.items.length
  const showStashButton = stash.canStash && !stash.disabled
  const showBadge = count > 0

  const handleOpenChange = (next: boolean) => {
    stash.setOpen(next)
    if (!next) setConfirmClear(false)
  }

  if (!showStashButton && !showBadge) return null

  return (
    <span className="kettu-stash-group" data-composer-own="">
      {showStashButton && (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                className="ui-ccc__icon-btn kettu-stash-btn"
                aria-label={t('stash.stashAction')}
                onClick={() => stash.stashCurrent()}
              />
            }
          >
            <Glyph icon={ArchiveArrowDownIcon} size={16} />
          </TooltipTrigger>
          <TooltipContent>
            {phone ? (
              t('stash.stashAction')
            ) : (
              <Trans
                t={t}
                i18nKey="stash.stashTooltip"
                values={{ shortcut }}
                components={{ shortcut: <span className="opacity-60" /> }}
              />
            )}
          </TooltipContent>
        </Tooltip>
      )}
      {showBadge && (
        <Popover open={stash.open} onOpenChange={handleOpenChange}>
          <Tooltip open={stash.open ? false : undefined}>
            <TooltipTrigger
              render={
                <PopoverTrigger
                  render={
                    <button
                      type="button"
                      className="kettu-stash-trigger"
                      aria-label={t('stash.badgeLabel', { count })}
                      data-stash-count={count}
                    />
                  }
                />
              }
            >
              <Glyph icon={Archive02Icon} size={15} className="kettu-stash-trigger__icon" />
              <span className="kettu-stash-count tabular">{count}</span>
            </TooltipTrigger>
            <TooltipContent>{t('stash.openTooltip', { count })}</TooltipContent>
          </Tooltip>
          <PopoverContent
            side="top"
            align="end"
            sideOffset={8}
            collisionPadding={menuCollisionPadding}
            className="w-[360px] max-w-(--available-width) gap-0 overflow-hidden p-0"
          >
            <div className="flex items-center justify-between gap-2 border-b border-subtle px-3 py-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <Glyph icon={Archive02Icon} size={14} className="shrink-0 text-secondary" />
                <span className="truncate text-control font-medium text-foreground">
                  {t('stash.title')}
                </span>
                <span className="text-small text-tertiary tabular-nums">{count}</span>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {showStashButton && (
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmClear(false)
                      stash.stashCurrent()
                    }}
                    className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-small font-medium text-secondary transition-colors duration-(--duration-fast) hover:bg-hover hover:text-foreground focus-ring"
                  >
                    <Glyph icon={ArchiveArrowDownIcon} size={13} />
                    <span>{t('stash.stashCurrent')}</span>
                  </button>
                )}
                {count > 1 && (
                  <button
                    type="button"
                    onClick={() => {
                      if (!confirmClear) {
                        setConfirmClear(true)
                        return
                      }
                      setConfirmClear(false)
                      stash.clearAll()
                    }}
                    onBlur={() => setConfirmClear(false)}
                    className={
                      confirmClear
                        ? 'inline-flex h-6 items-center rounded-md bg-danger-tint px-2 text-small font-medium text-danger transition-colors duration-(--duration-fast) focus-ring'
                        : 'inline-flex h-6 items-center rounded-md px-2 text-small text-tertiary transition-colors duration-(--duration-fast) hover:bg-hover hover:text-danger focus-ring'
                    }
                  >
                    {confirmClear ? t('stash.confirmClearAll') : t('stash.clearAll')}
                  </button>
                )}
              </div>
            </div>
            {stash.open && <StashedPromptList stash={stash} />}
            <div className="border-t border-subtle px-3 py-1.5 text-xs text-tertiary">
              {t('stash.footer', { shortcut })}
            </div>
          </PopoverContent>
        </Popover>
      )}
    </span>
  )
}

function StashedPromptList({ stash }: { stash: PromptStashController }) {
  const { t } = useTranslation('composer')
  const now = useNow()
  return (
    <div
      role="list"
      aria-label={t('stash.title')}
      className="flex max-h-[min(320px,50svh)] flex-col gap-0.5 overflow-y-auto overscroll-contain p-1.5"
    >
      {stash.items.map((entry) => (
        <StashedPromptRow
          key={entry.id}
          entry={entry}
          now={now}
          disabled={stash.disabled}
          onRestore={() => stash.restoreEntry(entry.id)}
          onRemove={() => stash.removeEntry(entry.id)}
        />
      ))}
    </div>
  )
}

function StashedPromptRow({
  entry,
  now,
  disabled,
  onRestore,
  onRemove,
}: {
  entry: StashedPrompt
  now: number
  disabled: boolean
  onRestore: () => void
  onRemove: () => void
}) {
  const { t } = useTranslation('composer')
  const preview = formatStashedPromptPreview(entry)
  const mentionCount = countStashedMentions(entry)
  const attachmentCount = entry.attachments.length
  const extraRefsCount = entry.artifacts.length + entry.browserAnnotations.length
  const fallbackLabel =
    attachmentCount > 0
      ? t('stash.attachmentsOnly', { count: attachmentCount })
      : entry.artifacts.length > 0
        ? t('stash.artifactsOnly', { count: entry.artifacts.length })
        : t('stash.elementsOnly', { count: entry.browserAnnotations.length })

  return (
    <div
      role="listitem"
      className="group/stash-row flex items-start gap-1 rounded-lg px-1 py-1 transition-colors duration-(--duration-fast) hover:bg-hover focus-within:bg-hover"
    >
      <button
        type="button"
        disabled={disabled}
        onClick={onRestore}
        className="flex min-w-0 flex-1 flex-col gap-1 rounded-md px-1.5 py-0.5 text-left outline-none focus-ring disabled:cursor-default disabled:opacity-50"
      >
        <span
          className={
            preview
              ? 'line-clamp-2 text-control leading-snug break-words text-foreground'
              : 'line-clamp-1 text-control leading-snug text-secondary italic'
          }
          dir="auto"
        >
          {preview || fallbackLabel}
        </span>
        <span className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-tertiary tabular-nums">
          <span>{mediumAgo(entry.createdAt, now)}</span>
          {mentionCount > 0 && (
            <span className="inline-flex items-center gap-0.5">
              <Glyph icon={AtIcon} size={11} />
              <span>{mentionCount}</span>
            </span>
          )}
          {attachmentCount > 0 && (
            <span className="inline-flex items-center gap-0.5">
              <Glyph icon={Attachment01Icon} size={11} />
              <span>{attachmentCount}</span>
            </span>
          )}
          {extraRefsCount > 0 && (
            <span className="inline-flex items-center gap-0.5">
              <Glyph icon={StackStarIcon} size={11} />
              <span>{extraRefsCount}</span>
            </span>
          )}
        </span>
      </button>
      <div className="flex shrink-0 items-center gap-0.5 pt-0.5 opacity-0 transition-opacity duration-(--duration-fast) group-focus-within/stash-row:opacity-100 group-hover/stash-row:opacity-100 no-hover:opacity-100">
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                disabled={disabled}
                aria-label={t('stash.restoreHint')}
                onClick={onRestore}
                className="flex size-6 items-center justify-center rounded-md text-secondary transition-colors duration-(--duration-fast) hover:bg-selected hover:text-foreground focus-ring disabled:opacity-40"
              />
            }
          >
            <Glyph icon={ArrowTurnBackwardIcon} size={14} />
          </TooltipTrigger>
          <TooltipContent>{t('stash.restoreHint')}</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label={t('stash.delete')}
                onClick={(event) => {
                  event.stopPropagation()
                  onRemove()
                }}
                className="flex size-6 items-center justify-center rounded-md text-tertiary transition-colors duration-(--duration-fast) hover:bg-danger-tint hover:text-danger focus-ring"
              />
            }
          >
            <Glyph icon={Delete02Icon} size={14} />
          </TooltipTrigger>
          <TooltipContent>{t('stash.delete')}</TooltipContent>
        </Tooltip>
      </div>
    </div>
  )
}
