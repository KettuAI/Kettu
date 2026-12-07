// 设置 › SSH 服务器模块统一封装的下拉选择组件，基于 Kettu 通用 Select（Portal 定位、键盘导航与深浅色主题适配）。

import { useMemo } from 'react'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { cn } from '@renderer/lib/utils'

// Base UI Select 会将空字符串视作未选中并附加 data-placeholder 样式；
// 通过双射编码将显式空值（如「暂不绑定」「直连」）映射为非空内部值，同时避免与任意业务值冲突。
const EMPTY_OPTION_VALUE = 'e'
const VALUE_PREFIX = 'v:'

function encodeOptionValue(value: string): string {
  return value === '' ? EMPTY_OPTION_VALUE : `${VALUE_PREFIX}${value}`
}

function decodeOptionValue(encoded: string): string {
  if (encoded === EMPTY_OPTION_VALUE) return ''
  return encoded.startsWith(VALUE_PREFIX) ? encoded.slice(VALUE_PREFIX.length) : encoded
}

export interface SshSelectOption<T extends string = string> {
  value: T
  label: string
  disabled?: boolean
}

export function SshSelect<T extends string>({
  id,
  value,
  options,
  onValueChange,
  ariaLabel,
  placeholder,
  disabled,
  align = 'start',
  triggerClassName,
  contentClassName,
}: {
  id?: string
  value: T
  options: readonly SshSelectOption<T>[]
  onValueChange: (value: T) => void
  ariaLabel?: string
  placeholder?: string
  disabled?: boolean
  align?: 'start' | 'center' | 'end'
  triggerClassName?: string
  contentClassName?: string
}) {
  const { encodedOptions, selectItems, labelByEncoded, rawByEncoded } = useMemo(() => {
    const encoded = options.map((opt) => ({
      encodedValue: encodeOptionValue(opt.value),
      rawValue: opt.value,
      label: opt.label,
      disabled: opt.disabled,
    }))
    const items = encoded.map((item) => ({ value: item.encodedValue, label: item.label }))
    const labels = new Map(encoded.map((item) => [item.encodedValue, item.label]))
    const raws = new Map(encoded.map((item) => [item.encodedValue, item.rawValue]))
    return {
      encodedOptions: encoded,
      selectItems: items,
      labelByEncoded: labels,
      rawByEncoded: raws,
    }
  }, [options])

  const encodedCurrent = encodeOptionValue(value)
  const hasMatchedOption = rawByEncoded.has(encodedCurrent)
  // 当受控值不在候选项中且提供了占位符时，交由 Base UI 渲染占位态；否则保留原值文本展示。
  const selectValue = hasMatchedOption
    ? encodedCurrent
    : placeholder !== undefined
      ? null
      : encodedCurrent
  const selectedLabel =
    selectValue === null
      ? placeholder
      : (labelByEncoded.get(selectValue) ?? decodeOptionValue(selectValue))

  return (
    <Select
      value={selectValue}
      items={selectItems}
      disabled={disabled}
      onValueChange={(next) => {
        if (next === null) return
        const matched = rawByEncoded.get(next)
        if (matched !== undefined && matched !== value) {
          onValueChange(matched)
        }
      }}
    >
      <SelectTrigger
        id={id}
        aria-label={ariaLabel}
        title={selectedLabel}
        className={cn('min-w-0', triggerClassName)}
      >
        <SelectValue placeholder={placeholder} className="min-w-0">
          {(current: string | null) => {
            if (current === null) return placeholder ?? ''
            const text = labelByEncoded.get(current) ?? decodeOptionValue(current)
            return <span className="truncate">{text}</span>
          }}
        </SelectValue>
      </SelectTrigger>
      <SelectContent align={align} className={cn('max-w-88', contentClassName)}>
        <SelectGroup>
          {encodedOptions.map((item) => (
            <SelectItem
              key={item.encodedValue}
              value={item.encodedValue}
              disabled={item.disabled}
              title={item.label}
              className="[&>span:first-child]:min-w-0 [&>span:first-child]:shrink"
            >
              <span className="truncate">{item.label}</span>
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  )
}
