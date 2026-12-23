import type { PluginValue, PluginValueStyle } from '@shared/plugin-page'
import { fullTime, mediumAgo } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { valueText } from './value-text'

function Ago({ at }: { at: number }) {
  const now = useNow()
  return (
    <time dateTime={new Date(at).toISOString()} title={fullTime(at)}>
      {mediumAgo(at, now)}
    </time>
  )
}

/** A value as its style says; how long ago something was counts on by itself. */
export function Value({ value, style }: { value: PluginValue; style: PluginValueStyle }) {
  if (typeof value === 'number' && style.format === 'ago') return <Ago at={value} />
  return <>{valueText(value, style)}</>
}
