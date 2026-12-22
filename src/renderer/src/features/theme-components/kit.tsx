// The ready-made shapes of templates: `<k-ring value="…"/>` and the like.

import type { CSSProperties, ReactElement } from 'react'
import { HugeiconsIcon } from '@hugeicons/react'
import type { KitTag } from '@shared/theme-components/template'
import { text } from '@shared/theme-components/expression'
import { useNamedIcon } from './icons'

interface ShapeProps {
  values: Readonly<Record<string, unknown>>
  rest: Record<string, unknown>
}

const number = (value: unknown, otherwise: number, least = 0, most = Infinity): number => {
  const read = value === undefined || value === '' ? Number.NaN : Number(value)
  return Math.min(most, Math.max(least, Number.isFinite(read) ? read : otherwise))
}
const share = (value: unknown): number => number(value, 0, 0, 1)

/** What every shape puts on its element: its class, its level and its measures. */
const shape = (
  name: KitTag,
  { values, rest }: ShapeProps,
  sizes: Readonly<Record<string, number>>,
) => ({
  ...rest,
  className: `${name} ${text(rest['className'])}`.trim(),
  'data-level': text(values['level']) || (rest['data-level'] as string | undefined),
  style: { ...sizes, ...(rest['style'] as CSSProperties | undefined) } as CSSProperties,
})

function Icon({ values, rest }: ShapeProps): ReactElement {
  const icon = useNamedIcon(text(values['name']))
  const size = number(values['size'], 16, 1, 512)
  const props = shape('k-icon', { values, rest }, { '--k-size': size })
  if (!icon) return <span aria-hidden {...props} />
  return (
    <HugeiconsIcon
      aria-hidden
      icon={icon}
      size={size}
      strokeWidth={number(values['width'], 1.8, 0.1, 6)}
      {...props}
    />
  )
}

function Ring({ values, rest }: ShapeProps): ReactElement {
  const size = number(values['size'], 14, 4, 512)
  const width = number(values['width'], Math.max(2, size / 8), 0.5, size / 2)
  const open = number(values['gap'], 0, 0, 0.9)
  const r = (size - width) / 2
  const around = 2 * Math.PI * r
  const room = around * (1 - open)
  const at = { cx: size / 2, cy: size / 2, r, strokeWidth: width }
  const turn = `rotate(${open > 0 ? 90 + open * 180 : -90} ${size / 2} ${size / 2})`
  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      aria-hidden
      {...shape('k-ring', { values, rest }, { '--k-size': size })}
    >
      <circle className="k-track" {...at} strokeDasharray={`${room} ${around}`} transform={turn} />
      {share(values['value']) > 0 && (
        <circle
          className="k-value"
          {...at}
          strokeDasharray={`${room * share(values['value'])} ${around}`}
          transform={turn}
        />
      )}
    </svg>
  )
}

function Arc({ values, rest }: ShapeProps): ReactElement {
  const size = number(values['size'], 48, 8, 512)
  const width = number(values['width'], size / 10, 0.5, size / 2)
  const r = (size - width) / 2
  const path = `M${width / 2} ${size / 2}a${r} ${r} 0 0 1 ${2 * r} 0`
  const on = share(values['value']) * 100
  return (
    <svg
      viewBox={`0 0 ${size} ${size / 2 + width / 2}`}
      aria-hidden
      {...shape('k-arc', { values, rest }, { '--k-size': size })}
    >
      <path className="k-track" d={path} strokeWidth={width} />
      {on > 0 && (
        <path
          className="k-value"
          d={path}
          strokeWidth={width}
          pathLength={100}
          strokeDasharray={`${on} 100`}
        />
      )}
    </svg>
  )
}

function Bar({ values, rest }: ShapeProps): ReactElement {
  const width = number(values['width'], 0)
  const props = shape(
    'k-bar',
    { values, rest },
    { '--k-width': width, '--k-height': number(values['height'], 4, 0.5, 256) },
  )
  return (
    <span aria-hidden data-fill={width === 0 ? '' : undefined} {...props}>
      <i style={{ transform: `scaleX(${share(values['value'])})` }} />
    </span>
  )
}

function Steps({ values, rest }: ShapeProps): ReactElement {
  const count = Math.round(number(values['count'], 10, 1, 200))
  const on = Math.round(share(values['value']) * count)
  return (
    <span aria-hidden {...shape('k-steps', { values, rest }, {})}>
      {Array.from({ length: count }, (_, at) => (
        <i key={at} data-on={at < on ? '' : undefined} />
      ))}
    </span>
  )
}

function Spark({ values, rest }: ShapeProps): ReactElement {
  const width = number(values['width'], 48, 4, 2000)
  const height = number(values['height'], 16, 4, 1000)
  const list = (Array.isArray(values['values']) ? values['values'] : [])
    .slice(-500)
    .map((value: unknown) => number(value, 0, -Infinity))
  const least = Math.min(0, ...list)
  const span = Math.max(...list, 1e-9) - least || 1
  const points = list.map((value, at) => {
    const x = list.length > 1 ? (at / (list.length - 1)) * width : width / 2
    return `${x.toFixed(2)},${(height - ((value - least) / span) * height).toFixed(2)}`
  })
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      aria-hidden
      {...shape('k-spark', { values, rest }, { '--k-width': width, '--k-height': height })}
    >
      {points.length > 0 && <polyline points={points.join(' ')} strokeWidth={1.5} />}
    </svg>
  )
}

const Space = ({ values, rest }: ShapeProps): ReactElement => (
  <span aria-hidden {...shape('k-space', { values, rest }, {})} />
)

export const KIT = {
  'k-icon': Icon,
  'k-ring': Ring,
  'k-arc': Arc,
  'k-bar': Bar,
  'k-steps': Steps,
  'k-spark': Spark,
  'k-space': Space,
} as const satisfies Partial<Record<KitTag, (props: ShapeProps) => ReactElement>>
