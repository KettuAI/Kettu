import { useTranslation } from 'react-i18next'
import { EXTERNAL_COLORS, isExternalColor, type ExternalColor } from '@shared/external-bots'
import { RadioGroup, RadioGroupItem } from '@renderer/components/ui/radio-group'

/** The six grounds a service's mark can have, to tell its accounts apart. */
export function ColorSwatches({
  value,
  label,
  onChange,
}: {
  value: ExternalColor | null
  label: string
  onChange: (color: ExternalColor) => void
}) {
  const { t } = useTranslation('settings')
  return (
    <RadioGroup
      value={value}
      aria-label={label}
      className="kxb-swatches"
      onValueChange={(next) => {
        if (isExternalColor(next)) onChange(next)
      }}
    >
      {EXTERNAL_COLORS.map((color) => (
        <RadioGroupItem
          key={color}
          value={color}
          aria-label={t(`agents.color.${color}`)}
          title={t(`agents.color.${color}`)}
          style={{ backgroundColor: `var(--agent-${color})` }}
          className="size-4 shadow-none before:hidden data-checked:border-0 data-checked:shadow-[0_0_0_2px_var(--bg-surface),0_0_0_3.5px_var(--control-on)]"
        />
      ))}
    </RadioGroup>
  )
}
