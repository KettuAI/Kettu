import type { StandaloneModelVendorId } from '@shared/model-vendor'
import type { AgentMarkModule, MarkBodyProps } from '@renderer/components/agents/marks'

// Xiaomi squircle & monogram: Simple Icons (CC0), https://simpleicons.org/.
const XIAOMI_SQUIRCLE =
  'M12 0C8.016 0 4.756.255 2.493 2.516.23 4.776 0 8.033 0 12.012c0 3.98.23 7.235 2.494 9.497C4.757 23.77 8.017 24 12 24c3.983 0 7.243-.23 9.506-2.491C23.77 19.247 24 15.99 24 12.012c0-3.984-.233-7.243-2.502-9.504C19.234.252 15.978 0 12 0z'
const XIAOMI_MI =
  'M4.906 7.405h5.624c1.47 0 3.007.068 3.764.827.746.746.827 2.233.83 3.676v4.54a.15.15 0 0 1-.152.147h-1.947a.15.15 0 0 1-.152-.148V11.83c-.002-.806-.048-1.634-.464-2.051-.358-.36-1.026-.441-1.72-.458H7.158a.15.15 0 0 0-.151.147v6.98a.15.15 0 0 1-.152.148H4.906a.15.15 0 0 1-.15-.148V7.554a.15.15 0 0 1 .15-.149zM17.037 7.405h1.949a.15.15 0 0 1 .15.15v8.892a.15.15 0 0 1-.15.148h-1.949a.15.15 0 0 1-.151-.148V7.554a.15.15 0 0 1 .151-.149zM8.92 10.948h2.046c.083 0 .15.066.15.147v5.352a.15.15 0 0 1-.15.148H8.92a.15.15 0 0 1-.152-.148v-5.352a.15.15 0 0 1 .152-.147Z'

// NVIDIA eye spiral: Simple Icons (CC0), https://simpleicons.org/.
const NVIDIA =
  'M8.948 8.798v-1.43a6.7 6.7 0 0 1 .424-.018c3.922-.124 6.493 3.374 6.493 3.374s-2.774 3.851-5.75 3.851c-.398 0-.787-.062-1.158-.185v-4.346c1.528.185 1.837.857 2.747 2.385l2.04-1.714s-1.492-1.952-4-1.952a6.016 6.016 0 0 0-.796.035m0-4.735v2.138l.424-.027c5.45-.185 9.01 4.47 9.01 4.47s-4.08 4.964-8.33 4.964c-.37 0-.733-.035-1.095-.097v1.325c.3.035.61.062.91.062 3.957 0 6.82-2.023 9.593-4.408.459.371 2.34 1.263 2.73 1.652-2.633 2.208-8.772 3.984-12.253 3.984-.335 0-.653-.018-.971-.053v1.864H24V4.063zm0 10.326v1.131c-3.657-.654-4.673-4.46-4.673-4.46s1.758-1.944 4.673-2.262v1.237H8.94c-1.528-.186-2.73 1.245-2.73 1.245s.68 2.412 2.739 3.11M2.456 10.9s2.164-3.197 6.5-3.533V6.201C4.153 6.59 0 10.653 0 10.653s2.35 6.802 8.948 7.42v-1.237c-4.84-.6-6.492-5.936-6.492-5.936z'

// Tencent Hunyuan swirl: Lobe Icons (MIT), https://github.com/lobehub/lobe-icons.
const HUNYUAN_ICE =
  'M12 0c.518 0 1.028.033 1.528.096A6.188 6.188 0 0112.12 12.28l-.12.001c-2.99 0-5.242 2.179-5.554 5.11-.223 2.086.353 4.412 2.242 6.146C3.672 22.1 0 17.479 0 12 0 5.373 5.373 0 12 0z'
const HUNYUAN_BLUE =
  'M5.286 5a2.438 2.438 0 01.682 3.38c-3.962 5.966-3.215 10.743 2.648 15.136C3.636 22.056 0 17.452 0 12c0-1.787.39-3.482 1.09-5.006.253-.435.525-.872.817-1.311A2.438 2.438 0 015.286 5z'
const HUNYUAN_CYAN =
  'M12.98.04c.272.021.543.053.81.093.583.106 1.117.254 1.538.44 6.638 2.927 8.07 10.052 1.748 15.642a4.125 4.125 0 01-5.822-.358c-1.51-1.706-1.3-4.184.357-5.822.858-.848 3.108-1.223 4.045-2.441 1.257-1.634 2.122-6.009-2.523-7.506L12.98.039z'
const HUNYUAN_SHEEN =
  'M13.528.096A6.187 6.187 0 0112 12.281a5.75 5.75 0 00-1.71.255c.147-.905.595-1.784 1.321-2.501.858-.848 3.108-1.223 4.045-2.441 1.27-1.651 2.14-6.104-2.676-7.554.184.014.367.033.548.056z'
const HUNYUAN_MONO =
  'M12 0c6.627 0 12 5.373 12 12s-5.373 12-12 12S0 18.627 0 12 5.373 0 12 0zm1.652 1.123l-.01-.001c.533.097 1.023.233 1.41.404 6.084 2.683 7.396 9.214 1.601 14.338a3.781 3.781 0 01-5.337-.328 3.654 3.654 0 01-.884-3.044c-1.934.6-3.295 2.305-3.524 4.45-.204 1.912.324 4.044 2.056 5.634l.245.067C10.1 22.876 11.036 23 12 23c6.075 0 11-4.925 11-11 0-5.513-4.056-10.08-9.348-10.877zM2.748 6.21c-.178.269-.348.536-.51.803l-.235.394.078-.167A10.957 10.957 0 001 12c0 4.919 3.228 9.083 7.682 10.49l.214.065C3.523 18.528 2.84 14.149 6.47 8.68A2.234 2.234 0 102.748 6.21zm10.157-5.172c4.408 1.33 3.61 5.41 2.447 6.924-.86 1.117-2.922 1.46-3.708 2.238-.666.657-1.077 1.462-1.212 2.291A5.303 5.303 0 0112 12.258a5.672 5.672 0 001.404-11.169 10.51 10.51 0 00-.5-.052z'

// Recursive Penrose triangle symbol: https://recursive.com/.
const RECURSIVE =
  'M27.994 15.379v3.859L9.234 30.043l-3.349-1.929V6.503l3.349-1.929ZM9.501 29.274 27.46 18.93v-2.936L12.05 24.828v-10.92l-2.549-1.55ZM6.687 6.657l15.411 8.877-9.515 5.48v2.893l14.609-8.374L9.234 5.19Zm5.896 13.741 5.363-3.089-5.363-3.089Z'

// Subquadratic 5-square mark: https://docs.subq.ai/logos/subq_symbol.svg.
const SUBQ_TILES = [
  { x: 0, y: 0, fill: 'var(--brand-subq-yellow)' },
  { x: 32, y: 0, fill: 'var(--brand-subq-blue)' },
  { x: 16, y: 16, fill: 'var(--brand-subq-gray)' },
  { x: 0, y: 32, fill: 'var(--brand-subq-orange)' },
  { x: 32, y: 32, fill: 'var(--brand-subq-green)' },
] as const

const xiaomi: AgentMarkModule = {
  viewBox: '0 0 24 24',
  Body({ mono }: MarkBodyProps) {
    if (mono) {
      return <path fill="currentColor" fillRule="evenodd" d={`${XIAOMI_SQUIRCLE} ${XIAOMI_MI}`} />
    }
    return (
      <>
        <path fill="var(--brand-xiaomi)" d={XIAOMI_SQUIRCLE} />
        <path fill="var(--brand-tile-ink)" d={XIAOMI_MI} />
      </>
    )
  },
}

const nvidia: AgentMarkModule = {
  viewBox: '0 0 24 24',
  Body({ mono }: MarkBodyProps) {
    return <path fill={mono ? 'currentColor' : 'var(--brand-nvidia)'} d={NVIDIA} />
  },
}

const tencent: AgentMarkModule = {
  viewBox: '0 0 24 24',
  Body({ mono }: MarkBodyProps) {
    if (mono) return <path fill="currentColor" fillRule="evenodd" d={HUNYUAN_MONO} />
    return (
      <>
        <circle cx="12" cy="12" r="12" fill="var(--brand-tencent-blue)" />
        <path fill="var(--brand-tencent-ice)" d={HUNYUAN_ICE} />
        <path fill="var(--brand-tencent-blue)" d={HUNYUAN_BLUE} />
        <path fill="var(--brand-tencent-cyan)" d={HUNYUAN_CYAN} />
        <path fill="var(--brand-tencent-sheen)" d={HUNYUAN_SHEEN} />
      </>
    )
  },
}

const recursive: AgentMarkModule = {
  viewBox: '3.94 4.31 26 26',
  Body() {
    return <path fill="currentColor" fillRule="evenodd" d={RECURSIVE} />
  },
}

const subquadratic: AgentMarkModule = {
  viewBox: '0 0 48 48',
  Body({ mono }: MarkBodyProps) {
    return (
      <>
        {SUBQ_TILES.map((tile) => (
          <rect
            key={`${tile.x}-${tile.y}`}
            x={tile.x}
            y={tile.y}
            width="16"
            height="16"
            fill={mono ? 'currentColor' : tile.fill}
          />
        ))}
      </>
    )
  },
}

/** Standalone brand marks for model vendors that are not coding-agent harnesses. */
export const MODEL_VENDOR_MARKS: Record<StandaloneModelVendorId, AgentMarkModule> = {
  xiaomi,
  nvidia,
  tencent,
  recursive,
  subquadratic,
}

/** Restrained neutral model cube for stealth or unknown third-party models under aggregators. */
export const NEUTRAL_MODEL_MARK: AgentMarkModule = {
  viewBox: '0 0 24 24',
  Body({ mono }: MarkBodyProps) {
    const stroke = mono ? 'currentColor' : 'var(--text-secondary)'
    return (
      <>
        {!mono && (
          <path
            d="M12 2.75 20 7.37 12 12 4 7.37Z"
            fill="var(--text-secondary)"
            fillOpacity="0.14"
          />
        )}
        <path
          d="M12 2.75 20 7.37v9.26L12 21.25 4 16.63V7.37L12 2.75Z"
          fill="none"
          stroke={stroke}
          strokeWidth="1.8"
          strokeLinejoin="round"
        />
        <path
          d="M4 7.37 12 12l8-4.63M12 12v9.25"
          fill="none"
          stroke={stroke}
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </>
    )
  },
}
