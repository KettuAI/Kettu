import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react'
import { Cancel01Icon, ImageUploadIcon, Search01Icon, Undo02Icon } from '@hugeicons/core-free-icons'
import { cn } from 'cn'
import { useTranslation } from 'react-i18next'
import {
  extractSingleProjectEmoji,
  type DetectedProjectIcon,
  type ProjectIcon,
  type ProjectIconColor,
  type ProjectIconName,
} from '@shared/project-icon'
import { Button } from '@renderer/components/ui/button'
import { Input } from '@renderer/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import {
  CURATED_PROJECT_EMOJIS,
  PROJECT_COLOR_SWATCHES,
  filterProjectIcons,
  projectIconColorVar,
} from '@renderer/features/shell/project-icons'
import { host } from '@renderer/lib/host'
import {
  prepareProjectIconFromDetected,
  prepareProjectIconFromFile,
  type ProjectIconImageError,
} from './project-icon-image'

type PickerTab = 'icons' | 'emoji' | 'image'

const ACCEPT_PROJECT_ICON_FILES =
  '.png,.svg,.ico,.webp,image/png,image/svg+xml,image/x-icon,image/vnd.microsoft.icon,image/webp'

function initialTabFor(value: ProjectIcon | null): PickerTab {
  if (value?.kind === 'image') return 'image'
  if (value?.kind === 'emoji') return 'emoji'
  return 'icons'
}

function candidateFormatLabel(candidate: DetectedProjectIcon): string {
  if (candidate.width && candidate.height) {
    return `${candidate.width}×${candidate.height}`
  }
  switch (candidate.mimeType) {
    case 'image/svg+xml':
      return 'SVG'
    case 'image/png':
      return 'PNG'
    case 'image/webp':
      return 'WebP'
    case 'image/x-icon':
      return 'ICO'
  }
}

/**
 * Popover picker for a project's sidebar icon inside the Edit project dialog.
 * Supports built-in linear icons with theme-adapted preset colors, curated or custom single emoji,
 * custom or repo-detected images (PNG / SVG / ICO / WebP), and one-click reset back to the default
 * folder mark.
 */
export function ProjectIconPicker({
  value,
  onChange,
  projectPath,
  repo = false,
  disabled = false,
}: {
  value: ProjectIcon | null
  onChange: (next: ProjectIcon | null) => void
  /** Primary folder path used to auto-detect common repository logos and favicons. */
  projectPath?: string
  /** Whether the project is a Git repository, matching the default folder mark badge. */
  repo?: boolean
  disabled?: boolean
}) {
  const { t } = useTranslation('sidebar')
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<PickerTab>(() => initialTabFor(value))
  const [query, setQuery] = useState('')
  const [selectedColor, setSelectedColor] = useState<ProjectIconColor | null>(() =>
    value?.kind === 'icon' ? (value.color ?? null) : null,
  )
  const [customEmoji, setCustomEmoji] = useState('')
  const [emojiError, setEmojiError] = useState<string | null>(null)
  const [detected, setDetected] = useState<DetectedProjectIcon[]>([])
  const [detectedForPath, setDetectedForPath] = useState<string | null>(null)
  const [selectedCandidatePath, setSelectedCandidatePath] = useState<string | null>(null)
  const [processingImage, setProcessingImage] = useState(false)
  const [imageError, setImageError] = useState<string | null>(null)
  const detecting =
    open && tab === 'image' && Boolean(projectPath) && detectedForPath !== projectPath

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen)
    if (nextOpen) {
      setTab(initialTabFor(value))
      setSelectedColor(value?.kind === 'icon' ? (value.color ?? null) : null)
      setQuery('')
      setCustomEmoji('')
      setEmojiError(null)
      setImageError(null)
      setDetectedForPath(null)
    }
  }

  useEffect(() => {
    if (!open || tab !== 'image' || !projectPath) return
    if (detectedForPath === projectPath) return
    let cancelled = false
    host('projects.detectIcons', { path: projectPath })
      .then((items) => {
        if (cancelled) return
        setDetected(items)
        setDetectedForPath(projectPath)
      })
      .catch(() => {
        if (cancelled) return
        setDetected([])
        setDetectedForPath(projectPath)
      })
    return () => {
      cancelled = true
    }
  }, [open, tab, projectPath, detectedForPath])

  const activeColor: ProjectIconColor | null =
    value?.kind === 'icon' ? (value.color ?? null) : selectedColor

  const filteredIcons = filterProjectIcons(query)

  const formatImageError = (error: ProjectIconImageError): string => {
    switch (error) {
      case 'tooLarge':
        return t('project.edit.iconImageErrorTooLarge')
      case 'unsupportedFormat':
        return t('project.edit.iconImageErrorUnsupported')
      case 'invalidImage':
        return t('project.edit.iconImageErrorInvalid')
    }
  }

  const pickBuiltInIcon = (name: ProjectIconName) => {
    setSelectedCandidatePath(null)
    setImageError(null)
    onChange(
      activeColor
        ? { kind: 'icon', value: name, color: activeColor }
        : { kind: 'icon', value: name },
    )
  }

  const pickColor = (color: ProjectIconColor | null) => {
    setSelectedColor(color)
    setSelectedCandidatePath(null)
    setImageError(null)
    const targetName: ProjectIconName = value?.kind === 'icon' ? value.value : 'folder'
    onChange(
      color ? { kind: 'icon', value: targetName, color } : { kind: 'icon', value: targetName },
    )
  }

  const pickEmoji = (emoji: string) => {
    setEmojiError(null)
    setSelectedCandidatePath(null)
    setImageError(null)
    onChange({ kind: 'emoji', value: emoji })
  }

  const applyCustomEmoji = () => {
    const parsed = extractSingleProjectEmoji(customEmoji)
    if (!parsed) {
      setEmojiError(t('project.edit.iconEmojiError'))
      return
    }
    setEmojiError(null)
    setSelectedCandidatePath(null)
    setImageError(null)
    setCustomEmoji('')
    onChange({ kind: 'emoji', value: parsed })
  }

  const pickDetectedCandidate = async (candidate: DetectedProjectIcon) => {
    if (processingImage) return
    setProcessingImage(true)
    setImageError(null)
    try {
      const result = await prepareProjectIconFromDetected(candidate)
      if (!result.ok) {
        setImageError(formatImageError(result.error))
        return
      }
      setSelectedCandidatePath(candidate.relativePath)
      onChange(result.icon)
    } catch {
      setImageError(t('project.edit.iconImageErrorInvalid'))
    } finally {
      setProcessingImage(false)
    }
  }

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || processingImage) return
    setProcessingImage(true)
    setImageError(null)
    try {
      const result = await prepareProjectIconFromFile(file)
      if (!result.ok) {
        setImageError(formatImageError(result.error))
        return
      }
      setSelectedCandidatePath(null)
      onChange(result.icon)
    } catch {
      setImageError(t('project.edit.iconImageErrorInvalid'))
    } finally {
      setProcessingImage(false)
    }
  }

  const resetToDefault = () => {
    setSelectedColor(null)
    setSelectedCandidatePath(null)
    setEmojiError(null)
    setImageError(null)
    setCustomEmoji('')
    onChange(null)
  }

  const stopFormSubmitOnEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
    }
  }

  const onCustomEmojiKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      applyCustomEmoji()
    }
  }

  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        accept={ACCEPT_PROJECT_ICON_FILES}
        aria-hidden="true"
        tabIndex={-1}
        className="hidden"
        onChange={(event) => void handleFileChange(event)}
      />

      <Popover open={open} onOpenChange={handleOpenChange}>
        <Tooltip>
          <TooltipTrigger
            render={
              <PopoverTrigger
                type="button"
                disabled={disabled}
                aria-label={t('project.edit.iconButton')}
                data-project-icon-trigger=""
                className={cn(
                  'flex h-full w-10 shrink-0 items-center justify-center rounded-l-[9px] border-r border-input/70 text-secondary transition-colors hover:bg-hover hover:text-primary focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/40 disabled:pointer-events-none disabled:opacity-50',
                  open && 'bg-selected text-primary',
                )}
              />
            }
          >
            <ProjectMark icon={value} repo={repo} size={16} folderSize={18} />
          </TooltipTrigger>
          <TooltipContent side="bottom">{t('project.edit.iconButton')}</TooltipContent>
        </Tooltip>

        <PopoverContent
          align="start"
          sideOffset={6}
          className="w-80 gap-0 overflow-hidden p-0"
          data-project-icon-picker=""
        >
          <Tabs
            value={tab}
            onValueChange={(next) => {
              setTab(next as PickerTab)
              setEmojiError(null)
              setImageError(null)
            }}
            className="gap-0"
          >
            <div className="flex items-center justify-between gap-2 border-b border-border/70 px-2.5 py-2">
              <TabsList className="h-7">
                <TabsTrigger value="icons" className="px-2 text-small">
                  {t('project.edit.iconTabIcons')}
                </TabsTrigger>
                <TabsTrigger value="emoji" className="px-2 text-small">
                  {t('project.edit.iconTabEmoji')}
                </TabsTrigger>
                <TabsTrigger value="image" className="px-2 text-small">
                  {t('project.edit.iconTabImage')}
                </TabsTrigger>
              </TabsList>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={value === null}
                onClick={resetToDefault}
                className="gap-1 text-small text-secondary hover:text-primary"
              >
                <Glyph icon={Undo02Icon} size={13} />
                {t('project.edit.iconReset')}
              </Button>
            </div>

            <TabsContent value="icons" className="flex flex-col">
              <div className="px-2.5 pt-2.5 pb-2">
                <div className="relative flex items-center">
                  <Glyph
                    icon={Search01Icon}
                    size={13}
                    className="pointer-events-none absolute left-2.5 text-tertiary"
                  />
                  <Input
                    value={query}
                    placeholder={t('project.edit.iconSearchPlaceholder')}
                    aria-label={t('project.edit.iconSearchPlaceholder')}
                    spellCheck={false}
                    autoComplete="off"
                    className="h-7.5 pr-7 pl-7.5 text-small"
                    onChange={(event) => setQuery(event.target.value)}
                    onKeyDown={stopFormSubmitOnEnter}
                  />
                  {query && (
                    <button
                      type="button"
                      aria-label={t('project.edit.iconClearSearch')}
                      onClick={() => setQuery('')}
                      className="absolute right-1.5 flex size-5 items-center justify-center rounded text-tertiary hover:bg-hover hover:text-primary"
                    >
                      <Glyph icon={Cancel01Icon} size={12} />
                    </button>
                  )}
                </div>
              </div>

              <div className="max-h-49 overflow-y-auto px-2.5 pb-2.5">
                {filteredIcons.length === 0 ? (
                  <p className="py-6 text-center text-small text-tertiary">
                    {t('project.edit.iconNoMatch')}
                  </p>
                ) : (
                  <div
                    role="listbox"
                    aria-label={t('project.edit.iconTabIcons')}
                    className="grid grid-cols-7 gap-1"
                  >
                    {filteredIcons.map((entry) => {
                      const selected = value?.kind === 'icon' && value.value === entry.name
                      return (
                        <button
                          key={entry.name}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          aria-label={t(`project.edit.iconNames.${entry.name}`, {
                            defaultValue: entry.name,
                          })}
                          title={t(`project.edit.iconNames.${entry.name}`, {
                            defaultValue: entry.name,
                          })}
                          onClick={() => pickBuiltInIcon(entry.name)}
                          style={
                            activeColor ? { color: projectIconColorVar(activeColor) } : undefined
                          }
                          className={cn(
                            'flex size-8 items-center justify-center rounded-md text-icon transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/40',
                            selected && 'bg-control-on-tint ring-1 ring-control-on/40',
                          )}
                        >
                          <Glyph icon={entry.glyph} size={16} />
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>

              <div
                role="group"
                aria-label={t('project.edit.iconColorLabel')}
                className="flex items-center justify-between gap-1.5 border-t border-border/70 px-3 py-2.5"
              >
                {PROJECT_COLOR_SWATCHES.map((swatch) => {
                  const selected = activeColor === swatch.color
                  const label = swatch.color
                    ? t(`project.edit.iconColors.${swatch.color}`)
                    : t('project.edit.iconColors.default')
                  return (
                    <button
                      key={swatch.color ?? 'default'}
                      type="button"
                      aria-label={label}
                      aria-pressed={selected}
                      title={label}
                      onClick={() => pickColor(swatch.color)}
                      className={cn(
                        'flex size-5.5 items-center justify-center rounded-full transition-transform hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/50',
                        selected && 'ring-2 ring-border-strong ring-offset-2 ring-offset-popover',
                      )}
                    >
                      {swatch.cssVar ? (
                        <span
                          aria-hidden="true"
                          style={{ backgroundColor: swatch.cssVar }}
                          className="size-4.5 rounded-full"
                        />
                      ) : (
                        <span
                          aria-hidden="true"
                          className="size-4.5 rounded-full border-2 border-strong bg-transparent"
                        />
                      )}
                    </button>
                  )
                })}
              </div>
            </TabsContent>

            <TabsContent value="emoji" className="flex flex-col">
              <div className="px-2.5 pt-2.5 pb-2">
                <div className="flex items-center gap-1.5">
                  <Input
                    value={customEmoji}
                    placeholder={t('project.edit.iconEmojiPlaceholder')}
                    aria-label={t('project.edit.iconEmojiPlaceholder')}
                    spellCheck={false}
                    autoComplete="off"
                    className="h-7.5 min-w-0 flex-1 text-small"
                    onChange={(event) => {
                      setCustomEmoji(event.target.value)
                      setEmojiError(null)
                    }}
                    onKeyDown={onCustomEmojiKeyDown}
                  />
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={customEmoji.trim() === ''}
                    onClick={applyCustomEmoji}
                  >
                    {t('project.edit.iconEmojiApply')}
                  </Button>
                </div>
                {emojiError && (
                  <p
                    role="alert"
                    className="mt-1.5 text-[calc(11.5px*var(--ui-scale))] leading-snug text-danger"
                  >
                    {emojiError}
                  </p>
                )}
              </div>

              <div className="max-h-56 overflow-y-auto px-2.5 pb-2.5">
                <div
                  role="listbox"
                  aria-label={t('project.edit.iconTabEmoji')}
                  className="grid grid-cols-8 gap-1"
                >
                  {CURATED_PROJECT_EMOJIS.map((emoji) => {
                    const selected = value?.kind === 'emoji' && value.value === emoji
                    return (
                      <button
                        key={emoji}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        aria-label={emoji}
                        onClick={() => pickEmoji(emoji)}
                        className={cn(
                          'flex size-8 items-center justify-center rounded-md text-[calc(17px*var(--ui-scale))] leading-none transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/40',
                          selected && 'bg-control-on-tint ring-1 ring-control-on/40',
                        )}
                      >
                        {emoji}
                      </button>
                    )
                  })}
                </div>
              </div>
            </TabsContent>

            <TabsContent value="image" className="flex flex-col">
              <div className="px-2.5 pt-2.5 pb-2">
                <div className="flex items-center gap-2.5 rounded-lg border border-border/70 bg-subtle/40 px-2.5 py-2">
                  <div className="flex size-8.5 shrink-0 items-center justify-center rounded-md border border-border/60 bg-card">
                    <ProjectMark
                      icon={value?.kind === 'image' ? value : null}
                      repo={repo}
                      size={20}
                      folderSize={20}
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-small font-medium text-primary">
                      {t('project.edit.iconImageTitle')}
                    </p>
                    <p className="truncate text-[calc(11px*var(--ui-scale))] leading-snug text-tertiary">
                      {t('project.edit.iconImageHint')}
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={disabled || processingImage}
                    onClick={() => fileInputRef.current?.click()}
                    className="shrink-0 gap-1"
                  >
                    <Glyph icon={ImageUploadIcon} size={13} />
                    {processingImage
                      ? t('project.edit.iconImageChoosing')
                      : t('project.edit.iconImageChoose')}
                  </Button>
                </div>
                {imageError && (
                  <p
                    role="alert"
                    className="mt-1.5 text-[calc(11.5px*var(--ui-scale))] leading-snug text-danger"
                  >
                    {imageError}
                  </p>
                )}
              </div>

              {projectPath && (
                <div className="border-t border-border/70 px-2.5 pt-2 pb-2.5">
                  <p className="mb-1.5 text-[calc(11px*var(--ui-scale))] font-medium text-tertiary">
                    {detecting
                      ? t('project.edit.iconImageDetecting')
                      : t('project.edit.iconImageDetected')}
                  </p>
                  {detecting && detected.length === 0 ? (
                    <div className="grid grid-cols-2 gap-1.5">
                      <Skeleton className="h-10 rounded-lg" />
                      <Skeleton className="h-10 rounded-lg" />
                      <Skeleton className="h-10 rounded-lg" />
                      <Skeleton className="h-10 rounded-lg" />
                    </div>
                  ) : detected.length === 0 ? (
                    <p className="rounded-lg border border-dashed border-border/70 px-3 py-4 text-center text-small text-tertiary">
                      {t('project.edit.iconImageEmpty')}
                    </p>
                  ) : (
                    <div
                      role="listbox"
                      aria-label={t('project.edit.iconImageDetected')}
                      className="grid max-h-44 grid-cols-2 gap-1.5 overflow-y-auto"
                    >
                      {detected.map((candidate) => {
                        const selected =
                          value?.kind === 'image' &&
                          selectedCandidatePath === candidate.relativePath
                        return (
                          <button
                            key={candidate.relativePath}
                            type="button"
                            role="option"
                            aria-selected={selected}
                            disabled={disabled || processingImage}
                            title={candidate.relativePath}
                            onClick={() => void pickDetectedCandidate(candidate)}
                            className={cn(
                              'flex min-w-0 items-center gap-2 rounded-lg border border-border/60 bg-card px-2 py-1.5 text-left transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/40 disabled:pointer-events-none disabled:opacity-50',
                              selected &&
                                'border-control-on/40 bg-control-on-tint ring-1 ring-control-on/40',
                            )}
                          >
                            <span className="flex size-6.5 shrink-0 items-center justify-center overflow-hidden rounded border border-border/50 bg-subtle/50">
                              <img
                                src={candidate.dataUrl}
                                alt=""
                                width={18}
                                height={18}
                                draggable={false}
                                decoding="async"
                                className="size-4.5 object-contain"
                              />
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="block truncate font-mono text-[calc(11px*var(--ui-scale))] leading-tight text-primary">
                                {candidate.relativePath}
                              </span>
                              <span className="block text-[calc(10px*var(--ui-scale))] leading-tight text-tertiary">
                                {candidateFormatLabel(candidate)}
                              </span>
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
              )}
            </TabsContent>
          </Tabs>
        </PopoverContent>
      </Popover>
    </>
  )
}
