import { useId } from 'react'
import type { MarkBodyProps } from './index'

// Google Antigravity mark: ACP Registry, https://github.com/agentclientprotocol/registry (Apache-2.0).
// Full-color artwork: https://antigravity.google/press.
const SWOOSH =
  'M14.1452 14.6818C14.9937 15.3182 16.2664 14.894 15.0997 13.7273C11.5998 10.3333 12.3421 1 7.99366 1C3.64518 1 4.3876 10.3333 0.887603 13.7273C-0.385123 15 0.993664 15.3182 1.84215 14.6818C5.13002 12.4545 4.9179 8.5303 7.99366 8.5303C11.0694 8.5303 10.8573 12.4545 14.1452 14.6818Z'

// Pure-vector radial gradients matching the blurred color stops of the original mark without
// runtime <feGaussianBlur> filter passes, keeping all --brand-antigravity-* tokens intact.
const BLOBS = [
  {
    color: 'var(--brand-antigravity-yellow)',
    cx: 59.62,
    cy: 5.05,
    rx: 51.6,
    ry: 58.1,
    rot: 96.48,
    stops: [
      ['0%', 1],
      ['25%', 1],
      ['50%', 0.972],
      ['72%', 0.494],
      ['88%', 0.078],
      ['100%', 0],
    ],
  },
  {
    color: 'var(--brand-antigravity-red)',
    cx: 155.16,
    cy: 54.93,
    rx: 120,
    ry: 121,
    rot: 76.92,
    stops: [
      ['0%', 0.716],
      ['25%', 0.554],
      ['50%', 0.24],
      ['72%', 0.064],
      ['88%', 0.016],
      ['100%', 0],
    ],
  },
  {
    color: 'var(--brand-antigravity-green)',
    cx: 14.6,
    cy: 65.44,
    rx: 111.2,
    ry: 125.9,
    rot: 74.13,
    stops: [
      ['0%', 0.993],
      ['25%', 0.948],
      ['50%', 0.612],
      ['72%', 0.187],
      ['88%', 0.044],
      ['100%', 0],
    ],
  },
  {
    color: 'var(--brand-antigravity-green)',
    cx: 18.12,
    cy: 67.41,
    rx: 110.3,
    ry: 115.1,
    rot: 45.61,
    stops: [
      ['0%', 0.861],
      ['25%', 0.7],
      ['50%', 0.324],
      ['72%', 0.084],
      ['88%', 0.02],
      ['100%', 0],
    ],
  },
  {
    color: 'var(--brand-antigravity-blue)',
    cx: 121.84,
    cy: 166.95,
    rx: 105.2,
    ry: 103.5,
    rot: 76.92,
    stops: [
      ['0%', 0.828],
      ['25%', 0.662],
      ['50%', 0.3],
      ['72%', 0.078],
      ['88%', 0.019],
      ['100%', 0],
    ],
  },
  {
    color: 'var(--brand-antigravity-amber)',
    cx: 88.81,
    cy: 0.02,
    rx: 107.1,
    ry: 110,
    rot: 114.18,
    stops: [
      ['0%', 0.957],
      ['25%', 0.837],
      ['50%', 0.438],
      ['72%', 0.116],
      ['88%', 0.025],
      ['100%', 0],
    ],
  },
  {
    color: 'var(--brand-antigravity-blue)',
    cx: 92,
    cy: 148,
    rx: 109.4,
    ry: 142.4,
    rot: 35,
    stops: [
      ['0%', 1],
      ['25%', 0.988],
      ['50%', 0.755],
      ['72%', 0.24],
      ['88%', 0.042],
      ['100%', 0],
    ],
  },
  {
    color: 'var(--brand-antigravity-violet)',
    cx: 151.4,
    cy: 93.1,
    rx: 86.4,
    ry: 64.4,
    rot: 40.6,
    stops: [
      ['0%', 0.856],
      ['25%', 0.693],
      ['50%', 0.32],
      ['72%', 0.083],
      ['88%', 0.02],
      ['100%', 0],
    ],
  },
  {
    color: 'var(--brand-antigravity-red)',
    cx: 148.93,
    cy: 36.73,
    rx: 107,
    ry: 80.1,
    rot: 34.08,
    stops: [
      ['0%', 1],
      ['25%', 0.985],
      ['50%', 0.739],
      ['72%', 0.23],
      ['88%', 0.041],
      ['100%', 0],
    ],
  },
  {
    color: 'var(--brand-antigravity-pale-yellow)',
    cx: 37.85,
    cy: 46.03,
    rx: 82.5,
    ry: 66.5,
    rot: 112.52,
    stops: [
      ['0%', 0.759],
      ['25%', 0.593],
      ['50%', 0.26],
      ['72%', 0.069],
      ['88%', 0.017],
      ['100%', 0],
    ],
  },
] as const

export const viewBox = '0 0 16 16'

export function Body({ mono }: MarkBodyProps) {
  const id = useId()
  if (mono) return <path fill="currentColor" d={SWOOSH} />
  return (
    <>
      <defs>
        <clipPath id={`${id}-clip`}>
          <path d={SWOOSH} />
        </clipPath>
        {BLOBS.map((blob, index) => (
          <radialGradient key={index} id={`${id}-g${index}`} cx="50%" cy="50%" r="50%">
            {blob.stops.map(([offset, opacity]) => (
              <stop key={offset} offset={offset} stopColor={blob.color} stopOpacity={opacity} />
            ))}
          </radialGradient>
        ))}
      </defs>
      <path fill="var(--brand-antigravity-blue)" d={SWOOSH} />
      <g clipPath={`url(#${id}-clip)`}>
        <g transform="translate(-2.17333 -2.18182) scale(.113131)">
          {BLOBS.map((blob, index) => (
            <ellipse
              key={index}
              cx={blob.cx}
              cy={blob.cy}
              rx={blob.rx}
              ry={blob.ry}
              transform={`rotate(${blob.rot} ${blob.cx} ${blob.cy})`}
              fill={`url(#${id}-g${index})`}
            />
          ))}
        </g>
      </g>
    </>
  )
}
