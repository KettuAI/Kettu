// @ts-check
// Generates uniform dual-theme EN/ZH SVG sponsor cards for README.md and README.zh-CN.md.
// Each drawn card is 260x84 inside a 270x94 canvas (5px transparent outer margin on all sides)
// so adjacent cards always keep clean horizontal and vertical breathing room and 3 cards fit
// cleanly per row inside GitHub's ~830px README column (3x3 9-slot max without shrinking cards).
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const OUT_DIR = join(ROOT, 'assets', 'sponsors')
const CARD_W = 260
const CARD_H = 84
const PAD = 5
const OUTER_W = CARD_W + PAD * 2
const OUTER_H = CARD_H + PAD * 2

/**
 * @typedef {'light' | 'dark'} Theme
 * @typedef {'zh' | 'en'} Locale
 * @typedef {{
 *   slug: string
 *   name: Record<Locale, string>
 *   tag: Record<Locale, string>
 *   line1: Record<Locale, string>
 *   line2: Record<Locale, string>
 *   icon: (idSuffix: string) => string
 * }} SponsorCardSpec
 */

/** @type {readonly SponsorCardSpec[]} */
const SPONSORS = [
  {
    slug: 'yuyu-api',
    name: { zh: '鱼鱼API', en: 'YUYU.API' },
    tag: { zh: '双线 · 内置', en: 'Dual-route' },
    line1: {
      zh: 'Claude / GPT / Gemini 全协议统一 API',
      en: 'Unified Claude, GPT & Gemini API',
    },
    line2: {
      zh: '国内 & CF 双线切换 · 桌面一键预设',
      en: 'China & CF routes · one-click preset',
    },
    icon: () =>
      [
        '  <svg x="12" y="12" width="24" height="24" viewBox="0 0 64 64">',
        '    <rect width="64" height="64" rx="16" fill="#3662e3"/>',
        '    <path d="M17 44L27 18h10l10 26h-8l-2-6H27l-2 6h-8zm12-13h6l-3-9-3 9z" fill="#ffffff"/>',
        '    <path d="M48 18h-7v26h7V18z" fill="#c4d4fb"/>',
        '  </svg>',
      ].join('\n'),
  },
  {
    slug: 'infistar',
    name: { zh: '无限星河AI', en: 'Infistar.cc' },
    tag: { zh: '0.1 折 · 送 ¥5', en: '99% off · ¥5' },
    line1: {
      zh: 'Claude / GPT / Gemini 等 200+ 官方模型',
      en: '200+ official Claude, GPT & Gemini APIs',
    },
    line2: {
      zh: '官方纯血可验真 · 上千线路自动切换',
      en: 'Verifiable · 1,000+ routes · ¥5 credit',
    },
    icon: (idSuffix) =>
      [
        '  <svg x="12" y="12" width="24" height="24" viewBox="0 0 64 64">',
        '    <defs>',
        `      <linearGradient id="infi_${idSuffix}" x1="0%" y1="0%" x2="100%" y2="100%">`,
        '        <stop offset="0%" stop-color="#2e68ff"/>',
        '        <stop offset="52%" stop-color="#5b62fb"/>',
        '        <stop offset="100%" stop-color="#8055ff"/>',
        '      </linearGradient>',
        '    </defs>',
        `    <rect width="64" height="64" rx="16" fill="url(#infi_${idSuffix})"/>`,
        '    <circle cx="32" cy="32" r="11.1" fill="none" stroke="#ffffff" stroke-width="5.2"/>',
        '    <path d="M22.5 26.2A19.5 6.6 0 1 0 41.5 26.2" transform="rotate(-26 32 32)" fill="none" stroke="#ffffff" stroke-width="4.6" stroke-linecap="round"/>',
        '  </svg>',
      ].join('\n'),
  },
  {
    slug: 'hrouter',
    name: { zh: 'HRouter', en: 'HRouter' },
    tag: { zh: '零月费 · 可开票', en: 'PAYG · Invoice' },
    line1: {
      zh: 'Claude / GPT / Codex 等主力模型按量直连',
      en: 'One PAYG Key for Claude, GPT & Codex',
    },
    line2: {
      zh: '官方指纹验真 · 多号池容灾 · 余额不过期',
      en: '24h verified · Multi-pool · No expiry',
    },
    icon: (idSuffix) =>
      [
        '  <svg x="12" y="12" width="24" height="24" viewBox="16 16 480 480">',
        '    <defs>',
        `      <linearGradient id="hr_bg_${idSuffix}" x1="64" y1="36" x2="448" y2="480" gradientUnits="userSpaceOnUse">`,
        '        <stop offset="0" stop-color="#182330"/>',
        '        <stop offset="0.55" stop-color="#101822"/>',
        '        <stop offset="1" stop-color="#0A1017"/>',
        '      </linearGradient>',
        `      <radialGradient id="hr_glow_${idSuffix}" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(176 96) rotate(48) scale(340 360)">`,
        '        <stop offset="0" stop-color="#34D399" stop-opacity="0.16"/>',
        '        <stop offset="1" stop-color="#34D399" stop-opacity="0"/>',
        '      </radialGradient>',
        `      <linearGradient id="hr_rim_${idSuffix}" x1="48" y1="24" x2="464" y2="488" gradientUnits="userSpaceOnUse">`,
        '        <stop offset="0" stop-color="#6EE7B7" stop-opacity="0.52"/>',
        '        <stop offset="0.5" stop-color="#94A3B8" stop-opacity="0.28"/>',
        '        <stop offset="1" stop-color="#34D399" stop-opacity="0.44"/>',
        '      </linearGradient>',
        `      <linearGradient id="hr_brand_${idSuffix}" x1="146" y1="128" x2="366" y2="384" gradientUnits="userSpaceOnUse">`,
        '        <stop offset="0" stop-color="#6EF7AC"/>',
        '        <stop offset="1" stop-color="#22C96B"/>',
        '      </linearGradient>',
        '    </defs>',
        `    <rect x="16" y="16" width="480" height="480" rx="118" fill="url(#hr_bg_${idSuffix})"/>`,
        `    <rect x="16" y="16" width="480" height="480" rx="118" fill="url(#hr_glow_${idSuffix})"/>`,
        `    <rect x="20" y="20" width="472" height="472" rx="114" fill="none" stroke="url(#hr_rim_${idSuffix})" stroke-width="8"/>`,
        '    <g fill="#03170B" opacity="0.35" transform="translate(0 10)">',
        '      <rect x="146" y="128" width="64" height="256" rx="22"/>',
        '      <rect x="302" y="128" width="64" height="256" rx="22"/>',
        '      <rect x="146" y="224" width="220" height="64" rx="22"/>',
        '    </g>',
        `    <g fill="url(#hr_brand_${idSuffix})">`,
        '      <rect x="146" y="128" width="64" height="256" rx="22"/>',
        '      <rect x="302" y="128" width="64" height="256" rx="22"/>',
        '      <rect x="146" y="224" width="220" height="64" rx="22"/>',
        '    </g>',
        '  </svg>',
      ].join('\n'),
  },
]

/** @param {string} value */
function escapeXml(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

/** @param {string} text */
function estimatePillWidth(text) {
  let width = 0
  for (const ch of text) {
    width += ch.charCodeAt(0) > 127 ? 10.6 : 5.9
  }
  return Math.round(width + 14)
}

/**
 * @param {SponsorCardSpec} sponsor
 * @param {Locale} locale
 * @param {Theme} theme
 */
function renderCardSvg(sponsor, locale, theme) {
  const dark = theme === 'dark'
  const bg = dark ? '#161b22' : '#ffffff'
  const border = dark ? '#30363d' : '#d1d9e0'
  const ink = dark ? '#f0f6fc' : '#1f2328'
  const body = dark ? '#c9d1d9' : '#3d444d'
  const muted = dark ? '#8b949e' : '#59636e'
  const pillBg = dark ? '#1b2d47' : '#edf4fe'
  const pillInk = dark ? '#79b3ff' : '#1b5ec2'
  const arrowInk = dark ? '#6e7681' : '#8c959f'

  const font =
    locale === 'zh'
      ? "-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Noto Sans CJK SC',Helvetica,Arial,sans-serif"
      : "-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif"

  const name = sponsor.name[locale]
  const tag = sponsor.tag[locale]
  const line1 = sponsor.line1[locale]
  const line2 = sponsor.line2[locale]
  const pillW = estimatePillWidth(tag)
  const pillX = CARD_W - 12 - pillW
  const pillCenterX = pillX + pillW / 2
  const arrowX = CARD_W - 20
  const iconMarkup = sponsor
    .icon(`${locale}_${theme}`)
    .split('\n')
    .map((line) => `  ${line}`)
    .join('\n')

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${OUTER_W}" height="${OUTER_H}" viewBox="0 0 ${OUTER_W} ${OUTER_H}" role="img" aria-label="${escapeXml(`${name} — ${line1}`)}">`,
    `  <g transform="translate(${PAD} ${PAD})">`,
    `    <rect x="0.5" y="0.5" width="${CARD_W - 1}" height="${CARD_H - 1}" rx="10" fill="${bg}" stroke="${border}"/>`,
    iconMarkup,
    `    <text x="43" y="24.5" fill="${ink}" font-family="${font}" font-size="13" font-weight="700" dominant-baseline="central">${escapeXml(name)}</text>`,
    `    <rect x="${pillX}" y="14" width="${pillW}" height="20" rx="5" fill="${pillBg}"/>`,
    `    <text x="${pillCenterX}" y="24.5" text-anchor="middle" fill="${pillInk}" font-family="${font}" font-size="10.2" font-weight="600" dominant-baseline="central">${escapeXml(tag)}</text>`,
    `    <text x="12" y="51" fill="${body}" font-family="${font}" font-size="10.9" font-weight="500" dominant-baseline="central">${escapeXml(line1)}</text>`,
    `    <text x="12" y="68" fill="${muted}" font-family="${font}" font-size="10.3" font-weight="400" dominant-baseline="central">${escapeXml(line2)}</text>`,
    `    <path d="M${arrowX} 64 L${arrowX + 4} 68 L${arrowX} 72" fill="none" stroke="${arrowInk}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`,
    '  </g>',
    '</svg>',
    '',
  ].join('\n')
}

mkdirSync(OUT_DIR, { recursive: true })

/** @type {readonly Locale[]} */
const LOCALES = ['zh', 'en']
/** @type {readonly Theme[]} */
const THEMES = ['light', 'dark']

let count = 0
for (const sponsor of SPONSORS) {
  for (const locale of LOCALES) {
    for (const theme of THEMES) {
      const filename = `${sponsor.slug}-card-${locale}-${theme}.svg`
      writeFileSync(join(OUT_DIR, filename), renderCardSvg(sponsor, locale, theme), 'utf8')
      count += 1
    }
  }
}

console.log(`Generated ${count} sponsor cards in ${OUT_DIR}`)
