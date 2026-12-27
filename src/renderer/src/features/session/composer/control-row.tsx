import { Fragment, useRef, useState, type ReactNode } from 'react'
import { ArrowDown01Icon, SlidersHorizontalIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { cn } from '@renderer/lib/utils'
import { Glyph } from '@renderer/features/shell/glyph'
import { splitName, type SelectOption } from './levels'
import { DESCRIBED_ROW, ItemText } from './menu-parts'
import { shownChoice } from './model-list'
import { MODE_GLYPH } from './modes'
import { useOptionFold } from './option-fold'
import { useOptionNames } from './option-names'
import { useSelectPick, type Select } from './use-pick'

/** The composer's options besides the mode, model and effort, and what a pick in them does. */
interface OptionControls {
  options: readonly SelectOption[]
  onSelect: Select
  scopeKey?: string
}

function choiceName(option: SelectOption, value: string | undefined): string {
  return shownChoice(option.choices, value)?.name ?? String(value)
}

function AsksIcon({ className }: ModeIconProps) {
  return <Glyph icon={MODE_GLYPH.asks} className={className} />
}
function EditsIcon({ className }: ModeIconProps) {
  return <Glyph icon={MODE_GLYPH.edits} className={className} />
}
function PlanIcon({ className }: ModeIconProps) {
  return <Glyph icon={MODE_GLYPH.plan} className={className} />
}
function AutoIcon({ className }: ModeIconProps) {
  return <Glyph icon={MODE_GLYPH.auto} className={className} />
}
function FullIcon({ className }: ModeIconProps) {
  return <Glyph icon={MODE_GLYPH.full} className={className} />
}

type ModeIconProps = { className?: string; 'aria-hidden'?: boolean }

/** Each permission mode's icon, for a surface that draws the modes itself. */
export const MODE_ICON = {
  asks: AsksIcon,
  edits: EditsIcon,
  plan: PlanIcon,
  auto: AutoIcon,
  full: FullIcon,
}

/** The options as a menu each. The composer shows them while each fits with its whole label. */
export function OptionMenus({
  options,
  align,
  ...rest
}: OptionControls & { align?: 'start' | 'end' }) {
  return options.map((option) => (
    <OptionMenu key={option.id} option={option} align={align} {...rest} />
  ))
}

/**
 * One menu with all of the options, which takes the place of their own menus while those do not
 * fit beside the mode and the model.
 */
export function FoldedOptions(props: OptionControls) {
  return props.options.length > 0 ? <FoldedMenu {...props} /> : null
}

function FoldedMenu({ options, ...rest }: OptionControls) {
  const { t } = useTranslation('composer')
  const button = useRef<HTMLButtonElement>(null)
  useOptionFold(button, options)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            ref={button}
            type="button"
            aria-label={t('controls.options')}
            title={t('controls.options')}
            className="ui-ccc__approval kettu-option kettu-option--rest"
          />
        }
      >
        <Glyph icon={SlidersHorizontalIcon} size={14} className="kettu-option__icon" />
        <span className="ui-ccc__approval-text">{t('controls.options')}</span>
        <Glyph icon={ArrowDown01Icon} size={14} className="kettu-option__chevron" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="top"
        align="start"
        sideOffset={8}
        aria-label={t('controls.options')}
        className="w-64"
      >
        {options.map((option) => (
          <FoldedOption key={option.id} option={option} alone={options.length === 1} {...rest} />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

interface OptionProps extends Omit<OptionControls, 'options'> {
  option: SelectOption
}

/** An option as a row that names it and its value, or its choices themselves when it is alone. */
function FoldedOption({ option, onSelect, scopeKey, alone }: OptionProps & { alone: boolean }) {
  const names = useOptionNames()
  const [value, pick] = useSelectPick(option, onSelect, { scopeKey })
  const choices = <OptionChoices option={option} value={value} onPick={pick} />
  if (alone) return choices
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <span className="min-w-0 flex-1 truncate">{names.option(option)}</span>
        <span className="max-w-1/2 min-w-0 truncate text-tertiary">
          {names.choice(choiceName(option, value))}
        </span>
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-64" aria-label={names.option(option)}>
        {choices}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}

/** An option's name over its choices, the one in use checked; groups choices when labeled. */
function OptionChoices({
  option,
  value,
  onPick,
}: {
  option: SelectOption
  value: string | undefined
  onPick: (value: string) => void
}) {
  const names = useOptionNames()
  const locked = option.locked === true
  const groups = groupOptionChoices(option.choices)
  const handlePick = (next: unknown): void => {
    if (locked) return
    onPick(String(next))
  }
  const renderChoice = (choice: SelectOption['choices'][number]) => (
    <CheckRow
      key={choice.value}
      value={choice.value}
      described={!!choice.description}
      disabled={locked}
    >
      <ItemText
        name={<ChoiceName name={names.choice(choice.name)} className="font-normal" />}
        description={choice.description}
      />
    </CheckRow>
  )
  return (
    <>
      {groups.length > 0 ? (
        <DropdownMenuRadioGroup value={value} onValueChange={handlePick}>
          {groups.map((section, index) => (
            <Fragment key={section.label || `group-${index}`}>
              {index > 0 && <DropdownMenuSeparator />}
              <DropdownMenuGroup>
                <DropdownMenuLabel>
                  {groups.length === 1 && section.label
                    ? `${names.option(option)} · ${section.label}`
                    : section.label || names.option(option)}
                </DropdownMenuLabel>
                {section.choices.map(renderChoice)}
              </DropdownMenuGroup>
            </Fragment>
          ))}
        </DropdownMenuRadioGroup>
      ) : (
        <DropdownMenuGroup>
          <DropdownMenuLabel>{names.option(option)}</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={value} onValueChange={handlePick}>
            {option.choices.map(renderChoice)}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      )}
      {locked && option.lockedReason && (
        <>
          <DropdownMenuSeparator />
          <p className="px-2 py-1.5 text-small leading-snug text-tertiary">{option.lockedReason}</p>
        </>
      )}
    </>
  )
}

function groupOptionChoices(
  choices: SelectOption['choices'],
): { label: string; choices: SelectOption['choices'] }[] {
  if (!choices.some((choice) => Boolean(choice.group?.trim()))) return []
  const byGroup = new Map<string, SelectOption['choices']>()
  for (const choice of choices) {
    const label = choice.group?.trim() ?? ''
    const list = byGroup.get(label)
    if (list) list.push(choice)
    else byGroup.set(label, [choice])
  }
  return [...byGroup.entries()].map(([label, grouped]) => ({ label, choices: grouped }))
}

/**
 * A menu for an option other than the mode, model and effort, which closes once a choice is made.
 * Its button is one of the composer's quiet controls.
 */
function OptionMenu({
  option,
  onSelect,
  scopeKey,
  align = 'start',
}: OptionProps & { align?: 'start' | 'end' }) {
  const { t } = useTranslation('composer')
  const names = useOptionNames()
  const [value, pick] = useSelectPick(option, onSelect, { scopeKey })
  const [open, setOpen] = useState(false)
  const shown = names.choice(choiceName(option, value))
  const optionTitle = t('controls.optionValue', { name: names.option(option), value: shown })
  const buttonTitle =
    option.locked && option.lockedReason ? `${optionTitle} — ${option.lockedReason}` : optionTitle
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            aria-label={optionTitle}
            title={buttonTitle}
            className="ui-ccc__approval kettu-option"
          />
        }
      >
        <span className="ui-ccc__approval-text">{shown}</span>
        <Glyph icon={ArrowDown01Icon} size={14} className="kettu-option__chevron" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="top"
        align={align}
        sideOffset={8}
        aria-label={names.option(option)}
        className="w-64"
      >
        <OptionChoices option={option} value={value} onPick={pick} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** A choice with its trailing check at the row's end. */
function CheckRow({
  value,
  described = false,
  disabled = false,
  children,
}: {
  value: string
  described?: boolean
  disabled?: boolean
  children: ReactNode
}) {
  return (
    <DropdownMenuRadioItem
      value={value}
      disabled={disabled}
      closeOnClick={!disabled}
      className={cn(described && DESCRIBED_ROW)}
    >
      {children}
    </DropdownMenuRadioItem>
  )
}

export function ChoiceName({ name, className }: { name: string; className?: string }) {
  const [prefix, rest] = splitName(name)
  return (
    <span className={cn('block min-w-0 truncate font-medium', className)}>
      {prefix && <span className="text-muted-foreground">{prefix}</span>}
      {rest}
    </span>
  )
}
