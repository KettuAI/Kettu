// @ts-check
// Generates uniform dual-theme EN/ZH SVG sponsor cards for README.md and README.zh-CN.md.
// Each drawn card is 260x84 inside a 270x94 canvas (5px transparent outer margin on all sides)
// so adjacent cards always keep clean horizontal and vertical breathing room and 3 cards fit
// cleanly per row inside GitHub's ~830px README column (3x3 9-slot max without shrinking cards).
// A sponsor with a strip gets one across the whole row instead: a wide one and one for phones, the
// same in both themes.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const OUT_DIR = join(ROOT, 'assets', 'sponsors')
const PROVIDER_ASSETS = join(ROOT, 'src', 'renderer', 'src', 'assets', 'providers')

/** @param {string} raw @param {string} placementAttrs */
function rewriteEmbeddedSvgTag(raw, placementAttrs) {
  if (!raw.startsWith('<svg')) {
    throw new Error('Expected embedded SVG asset to start with <svg')
  }
  return raw.replace(/^<svg\b([^>]*)>/, (_match, rawAttrs) => {
    const preserved = rawAttrs
      .replace(/\s+(?:xmlns|x|y|width|height)=(?:"[^"]*"|'[^']*')/g, '')
      .trim()
    return `<svg ${placementAttrs}${preserved ? ` ${preserved}` : ''}>`
  })
}

/** @param {string} svg @param {string} filename */
function assertNoDuplicateTagAttributes(svg, filename) {
  for (const tagMatch of svg.matchAll(/<([a-zA-Z][\w:-]*)(\s[^>]*?)\/?>/g)) {
    const tagName = tagMatch[1]
    const attrs = tagMatch[2]
    if (!tagName || !attrs) continue
    /** @type {Set<string>} */
    const seen = new Set()
    for (const attrMatch of attrs.matchAll(/\s([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"[^"]*"|'[^']*')/g)) {
      const name = attrMatch[1]
      if (!name) continue
      if (seen.has(name)) {
        throw new Error(`${filename}: duplicate attribute "${name}" on <${tagName}>`)
      }
      seen.add(name)
    }
  }
}

/** @param {string} filename @param {string} idSuffix */
function embedProviderIcon(filename, idSuffix) {
  let raw = readFileSync(join(PROVIDER_ASSETS, filename), 'utf8').trim()
  const ids = [...raw.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1])
  for (const id of new Set(ids)) {
    raw = raw
      .replaceAll(`id="${id}"`, `id="${id}_${idSuffix}"`)
      .replaceAll(`url(#${id})`, `url(#${id}_${idSuffix})`)
  }
  return `  ${rewriteEmbeddedSvgTag(raw, 'x="12" y="12" width="24" height="24"')}`
}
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
    slug: 'modelgo',
    name: { zh: 'ModelGo', en: 'ModelGo' },
    tag: { zh: '首充赠 $25', en: 'Up to $25' },
    line1: {
      zh: '一个 API 接入全球主流大模型，最高省 70%',
      en: 'Leading AI models via one unified API',
    },
    line2: {
      zh: '首充最高赠 $25 · 可开票 · 邀请奖励 $5',
      en: 'Up to $25 bonus · Invoices · $5 referral',
    },
    icon: (idSuffix) => embedProviderIcon('modelgo.svg', idSuffix),
  },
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
  {
    slug: 'lcayun',
    name: { zh: '莱卡云', en: 'LCAYUN' },
    tag: { zh: '就近部署', en: 'Deploy Nearby' },
    line1: {
      zh: '国内及境外多地区云服务器',
      en: 'Mainland China & overseas cloud servers',
    },
    line2: {
      zh: 'BGP 多线、CN2 优化线路可选',
      en: 'Multi-carrier BGP & CN2 routing options',
    },
    icon: (idSuffix) => embedProviderIcon('lcayun.svg', idSuffix),
  },
  {
    slug: 'apophiscode',
    name: { zh: 'ApophisCode', en: 'ApophisCode' },
    tag: { zh: '开源项目领Token', en: 'Free for OSS' },
    line1: {
      zh: '多协议模型统一接入',
      en: 'Unified multi-protocol model access',
    },
    line2: {
      zh: '开源项目可申请免费订阅 · 企业级可开票',
      en: 'Free plans for OSS · Business invoices',
    },
    icon: (idSuffix) =>
      [
        '  <svg x="12" y="12" width="24" height="24" viewBox="0 0 512 512">',
        '    <defs>',
        `      <linearGradient id="ap_g_${idSuffix}" x1="100" y1="412" x2="412" y2="100" gradientUnits="userSpaceOnUse">`,
        '        <stop offset="0%" stop-color="#9731d0"/>',
        '        <stop offset="28%" stop-color="#d434b1"/>',
        '        <stop offset="52%" stop-color="#f4388d"/>',
        '        <stop offset="78%" stop-color="#fb555c"/>',
        '        <stop offset="100%" stop-color="#f86f38"/>',
        '      </linearGradient>',
        '    </defs>',
        '    <rect x="8" y="8" width="496" height="496" rx="116" fill="#ffffff" stroke="#e5e7eb" stroke-width="16"/>',
        `    <path d="M 240.8 65.6 c -8.3 1.3 -25.4 7.5 -33.8 12.3 -12.3 6.9 -17.2 11.4 -45.2 40.2 -13.1 13.6 -34.3 35.2 -46.9 48.2 -25.1 25.5 -32.3 35.1 -38.2 50.4 -10.2 26.3 -8.5 58.6 4.3 82.3 5.7 10.5 10 15.6 31.4 37.1 l 19.2 19.4 -0.6 -11.2 c -0.4 -8.3 -0.1 -12.9 1.2 -18.1 l 1.8 -7.2 -9.9 -10.6 c -10.9 -11.5 -17.9 -22.3 -21.7 -33 -3.7 -10.4 -3.7 -32 0 -42 3.7 -10 11.8 -23.9 13.9 -23.9 0.3 0 1.1 2.1 1.9 4.7 0.8 2.7 3 7.3 4.9 10.4 2.9 4.6 83.3 87.8 85.9 88.8 0.9 0.3 19 -18.5 19 -19.7 0 -0.4 -13.7 -14.7 -30.5 -31.6 -43.9 -44.5 -48.2 -49.1 -51.6 -56.2 -3.4 -6.8 -5.2 -19.6 -3.4 -24 0.9 -2.6 31 -34.5 55.2 -58.8 15 -15 23.7 -20.7 38.6 -25.2 9.3 -2.8 27.7 -2.6 37.2 0.4 14.6 4.6 20.6 9.2 44.4 33.2 25.2 25.5 26.9 28.1 27 40.4 0.1 10.4 -3.4 17.4 -14.1 28.6 -15.2 15.9 -36.3 37.7 -77.6 80.1 -54.9 56.2 -59.1 60.7 -65.5 69 l -5.5 7.2 3 3.4 c 1.8 1.8 5.7 6 8.7 9.3 l 5.6 6 48.7 -49.7 c 26.8 -27.3 54.2 -55.4 60.9 -62.5 6.8 -7.1 20.7 -21.4 31 -31.9 10.2 -10.4 19.7 -20.4 21.1 -22.2 3.4 -4.3 10.1 -17.4 10.1 -19.6 0.1 -5.8 2 -4.7 14 7.5 6.7 6.8 13.2 14.1 14.7 16.2 7.8 11.4 13.9 29.1 13.9 40.4 0 7.8 -3.8 22.1 -8.3 31.1 -3.7 7.6 -3.7 7.7 -2.2 14 1.9 8.2 1.9 20.3 0 28.6 -0.8 3.5 -1.2 6.4 -0.9 6.4 1.6 0 18.6 -19.2 23.2 -26 12.1 -17.8 16.5 -32.5 16.6 -54.7 0 -22.7 -4 -36.3 -16.2 -55.1 -5 -7.7 -15.2 -18.5 -54.2 -57.3 -26.4 -26.4 -51.3 -50.6 -55.3 -53.9 -9.3 -7.6 -21.5 -14.1 -33.6 -17.9 -7.7 -2.4 -12.2 -3 -24.1 -3.4 -8 -0.2 -16 -0.1 -17.9 0.1 z" fill="url(#ap_g_${idSuffix})"/>`,
        `    <path d="M 262.3 126.5 c -6.2 4.8 -4.9 13.4 3.1 21.3 2.8 2.7 5 5.3 5 5.7 0 0.4 -7.7 1 -17 1.2 l -17.1 0.3 -10.1 4.9 c -9.5 4.6 -11.2 5.9 -28.4 23.5 -10.1 10.2 -21.6 22.3 -25.6 26.8 l -7.3 8.2 9.4 9.5 9.3 9.4 25.3 -25.1 c 30.2 -30.1 31.7 -31.1 50.4 -31.8 l 11.8 -0.4 -5.7 6 c -6.4 6.7 -8 11.2 -6 17.1 1.6 4.7 3.9 6.2 9.9 6.2 4.3 0 5 -0.7 21.1 -17.9 9.2 -9.9 17.1 -19.2 17.7 -20.8 2.1 -6.5 0.3 -9.5 -18.1 -28.3 -15.3 -15.8 -18 -18 -21.1 -18 -1.9 0 -4.8 1 -6.4 2.2 z" fill="url(#ap_g_${idSuffix})"/>`,
        `    <path d="M 336.5 246.9 l -9.4 9.5 3.8 4.1 c 2.1 2.4 10 10.4 17.4 17.9 16.7 17 20 22.8 20.2 34.4 0 6.4 -0.7 9.3 -3 14.4 -3.8 8.2 -13.2 17.5 -21.8 21.6 -6.5 3.2 -6.6 3.2 -33 3.6 -14.7 0.2 -26.7 0 -26.7 -0.4 0 -0.6 2.2 -3.2 5 -6 6.9 -7.1 7.8 -12 3 -16.8 -2.4 -2.4 -4.5 -3.4 -6.9 -3.4 -3.1 0 -5.8 2.1 -20.2 16.4 -9.2 9 -16.9 17.5 -17.2 18.9 -1.1 4.6 1 7.6 16.9 23.9 14.9 15.3 15.7 15.9 19.9 15.9 4.8 -0.1 7.3 -1.5 9.3 -5.3 2.4 -4.4 1.5 -7.1 -4.4 -13.3 l -5.8 -6 29.6 0 c 32.7 0 37.1 -0.6 49.5 -6.8 9 -4.6 22.5 -18.1 27.3 -27.3 10.3 -19.8 9.1 -44.9 -3.1 -63.1 -3.4 -4.8 -38.8 -41.7 -40.2 -41.7 -0.3 0 -4.8 4.3 -10.1 9.5 z" fill="url(#ap_g_${idSuffix})"/>`,
        `    <path d="M 159.2 295 c -13.2 13.8 -18.6 23.7 -21.1 38.8 -1.8 10.9 2.1 26.8 9.1 37.1 5.7 8.5 53.6 56.1 61.6 61.3 31.2 20.2 72.6 19.3 101.9 -2.4 6.6 -4.8 11.1 -9.3 34.7 -34.4 8.3 -8.8 14.1 -15.7 12.9 -15.1 -6.8 2.8 -14.9 4 -26.5 4.4 l -13.2 0.2 -12.1 11.9 c -17.4 17 -28.7 22.2 -47.8 22.2 -11.8 0 -19 -1.8 -29.8 -7.4 -6 -3.2 -11.8 -8.3 -32 -28.8 -27.9 -28.1 -30 -31.2 -30 -43.3 0.1 -9.5 3.9 -16.9 14.1 -27.4 l 7.6 -8 -9.2 -9.2 c -5 -5 -9.7 -9.2 -10.3 -9.1 -0.7 0 -5 4.3 -9.9 9.3 z" fill="url(#ap_g_${idSuffix})"/>`,
        '  </svg>',
      ].join('\n'),
  },
  {
    slug: 'codecat',
    name: { zh: '安稳猫 API', en: 'Anwenmao API' },
    tag: { zh: '企业级 · 最高送 ¥6', en: 'Up to ¥6 Free' },
    line1: {
      zh: '满血 Claude / GPT / Gemini，高效少返工',
      en: 'Claude, GPT & Gemini Coding APIs',
    },
    line2: {
      zh: '企业级编程专线 · 按量计费 · 最高送 ¥6',
      en: 'Enterprise PAYG · Reliable · Up to ¥6',
    },
    icon: (idSuffix) =>
      [
        '  <svg x="12" y="12" width="24" height="24" viewBox="0 0 64 64">',
        '    <defs>',
        `      <linearGradient id="cc_night_${idSuffix}" x1="8" y1="0" x2="56" y2="64" gradientUnits="userSpaceOnUse">`,
        '        <stop stop-color="#2A2150"/>',
        '        <stop offset="1" stop-color="#0C0B14"/>',
        '      </linearGradient>',
        `      <radialGradient id="cc_moon_${idSuffix}" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(40 18) rotate(90) scale(18)">`,
        '        <stop stop-color="#F4F1FF"/>',
        '        <stop offset="1" stop-color="#B7A6F2"/>',
        '      </radialGradient>',
        '    </defs>',
        `    <rect width="64" height="64" rx="16" fill="url(#cc_night_${idSuffix})"/>`,
        `    <circle cx="41" cy="20" r="15" fill="url(#cc_moon_${idSuffix})"/>`,
        '    <path d="M14.5 55.5C11 52 10.5 46.5 10.8 40.5L12.6 19.2c.1-1.2 1.5-1.8 2.5-1.1l9.6 7.1c2.4-.6 4.8-.9 7.3-.9s4.9.3 7.3.9l9.6-7.1c1-.7 2.4-.1 2.5 1.1l1.8 21.3c.3 6-.2 11.5-3.7 15C46.3 59 39.9 60.6 32 60.6S17.7 59 14.5 55.5Z" fill="#0A0910" stroke="#9D86F0" stroke-opacity=".55" stroke-width="1.2"/>',
        '    <path d="M20.5 36.5 26.5 41l-6 4.5" fill="none" stroke="#D2F55A" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>',
        '    <rect x="33" y="43.6" width="10.5" height="3.2" rx="1.6" fill="#D2F55A"/>',
        '  </svg>',
      ].join('\n'),
  },
  {
    slug: 'nexa-api',
    name: { zh: 'Nexa API', en: 'Nexa API' },
    tag: { zh: '自营可开票', en: 'Invoices' },
    line1: {
      zh: '全协议多模型低至 0.11 倍 · 内置 4K 无限画布',
      en: 'Multi-protocol AI API from 0.11x rates',
    },
    line2: {
      zh: '自营商城支持 AI 会员直充 · 支持余额自动读取',
      en: '4K Infinite Canvas · AI membership top-ups',
    },
    icon: (idSuffix) => embedProviderIcon('nexa.svg', idSuffix),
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
    slug: 'hualong-ai',
    name: { zh: '华龙算力', en: 'HuaLongAI' },
    tag: { zh: '领$2 · 可开票', en: '$2 Free · Invoice' },
    line1: {
      zh: '华龙算力提供 GPT、DeepSeek 等模型',
      en: 'HuaLongAI: GPT, DeepSeek & more',
    },
    line2: {
      zh: '领 $2 体验金 · 支持对公开票 · 全协议接入',
      en: '$2 trial credit · Business invoices · Sub2API',
    },
    icon: (idSuffix) => embedProviderIcon('hualong.svg', idSuffix),
  },
  {
    slug: 'flymux',
    name: { zh: 'FlyMux', en: 'FlyMux' },
    tag: { zh: '送 ¥5', en: '¥5 Credit' },
    line1: {
      zh: '聚合 Claude、GPT、DeepSeek 多模型 API',
      en: 'Unified Claude, GPT & DeepSeek API',
    },
    line2: {
      zh: '多渠道自动容错 · 可开票对公 · 新人送 ¥5',
      en: 'Auto failover · B2B invoices · ¥5 credit',
    },
    icon: (idSuffix) => embedProviderIcon('flymux.svg', idSuffix),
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

  const font = fontOf(locale)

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

/**
 * @typedef {{
 *   slug: string
 *   name: string
 *   lockup: string
 *   text: Record<Locale, string>
 *   note: Record<Locale, string>
 *   facts: readonly { value: string, label: Record<Locale, string> }[]
 *   offer: Record<Locale, [string, string]>
 * }} SponsorStripSpec
 */

/** The strips' night sky, 1404x118. */
const SKY = readFileSync(join(PROVIDER_ASSETS, 'aurora.webp')).toString('base64')

/** @type {readonly SponsorStripSpec[]} */
const STRIPS = [
  {
    slug: 'packycode',
    name: 'PackyCode',
    lockup: 'packycode-lockup.svg',
    text: {
      zh: '一站接入主流大模型，智能容灾切换',
      en: 'Leading models in one place, with automatic failover',
    },
    note: {
      zh: 'Codex、Claude Code 专属高速通道 · 新用户送 $1 体验额度',
      en: 'Fast Codex and Claude Code routes · $1 in free credits',
    },
    facts: [
      { value: '97%', label: { zh: '可用性', en: 'Uptime' } },
      { value: '1:1', label: { zh: '人民币充值', en: 'RMB top-up' } },
    ],
    offer: { zh: ['最高省', '80%'], en: ['Save up to', '80%'] },
  },
]

/** @param {Locale} locale */
const fontOf = (locale) =>
  locale === 'zh'
    ? "-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Noto Sans CJK SC',Helvetica,Arial,sans-serif"
    : "-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif"

/**
 * @param {SponsorStripSpec} sponsor
 * @param {Locale} locale
 * @param {boolean} narrow
 */
function renderStripSvg(sponsor, locale, narrow) {
  const font = fontOf(locale)
  const w = narrow ? 360 : 808
  const h = narrow ? 92 : 68
  const skyW = Math.round((h * 1404) / 118)
  const lockup = readFileSync(join(PROVIDER_ASSETS, sponsor.lockup), 'utf8').trim()
  const lockupH = narrow ? 22 : 24
  const lockupW = Math.round((lockupH * 501) / 116.29)
  const lockupX = narrow ? 16 : 24
  const lockupY = narrow ? 14 : (h - lockupH) / 2
  const ticketW = locale === 'zh' ? 104 : 124
  const ticketX = w - ticketW - (narrow ? 14 : 20)
  const ticketY = narrow ? 12 : (h - 26) / 2
  const textX = narrow ? 16 : lockupX + lockupW + 41
  const lines = narrow ? [57, 76] : [25, 45]
  /** @param {number} x @param {number} y @param {number} size @param {string} body @param {string} [more] */
  const text = (x, y, size, body, more = '') =>
    `    <text x="${x}" y="${y}" fill="#ffffff" font-family="${font}" font-size="${size}" dominant-baseline="central"${more}>${body}</text>`
  const [before, figure] = sponsor.offer[locale]

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w + PAD * 2}" height="${h + PAD * 2}" viewBox="0 0 ${w + PAD * 2} ${h + PAD * 2}" role="img" aria-label="${escapeXml(`${sponsor.name} — ${sponsor.text[locale]}`)}">`,
    `  <defs><clipPath id="c"><rect width="${w}" height="${h}" rx="10"/></clipPath></defs>`,
    `  <g transform="translate(${PAD} ${PAD})">`,
    '    <g clip-path="url(#c)">',
    `      <rect width="${w}" height="${h}" fill="#04161d"/>`,
    `      <image x="${w - skyW}" width="${skyW}" height="${h}" href="data:image/webp;base64,${SKY}"/>`,
    '    </g>',
    `    ${rewriteEmbeddedSvgTag(lockup, `x="${lockupX}" y="${lockupY}" width="${lockupW}" height="${lockupH}"`)}`,
    ...(narrow
      ? []
      : [`    <rect x="${textX - 21}" y="16" width="1" height="36" fill="#ffffff" opacity=".2"/>`]),
    text(textX, lines[0], narrow ? 13 : 13.5, escapeXml(sponsor.text[locale])),
    text(textX, lines[1], narrow ? 11.5 : 12, escapeXml(sponsor.note[locale]), ' opacity=".76"'),
    ...(narrow
      ? []
      : sponsor.facts.flatMap((fact, index) => {
          const x = ticketX - 46 - (sponsor.facts.length - 1 - index) * 72
          return [
            text(x, 25, 15, escapeXml(fact.value), ' font-weight="700" text-anchor="middle"'),
            text(x, 45, 11, escapeXml(fact.label[locale]), ' opacity=".9" text-anchor="middle"'),
          ]
        })),
    // A ticket: the notches are cut out of its two sides.
    `    <path transform="translate(${ticketX} ${ticketY})" d="M5 0H${ticketW - 5}a5 5 0 0 1 5 5V9a4 4 0 0 0 0 8v4a5 5 0 0 1-5 5H5a5 5 0 0 1-5-5V17a4 4 0 0 0 0-8V5a5 5 0 0 1 5-5Z" fill="#00cc77"/>`,
    `    <text x="${ticketX + ticketW / 2}" y="${ticketY + 13.5}" text-anchor="middle" fill="#04150d" font-family="${font}" font-size="12.5" font-weight="700" dominant-baseline="central">${escapeXml(before)} <tspan font-size="14.5" font-weight="800">${escapeXml(figure)}</tspan></text>`,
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

/** @param {string} filename @param {string} svg */
function writeValidatedSvg(filename, svg) {
  assertNoDuplicateTagAttributes(svg, filename)
  writeFileSync(join(OUT_DIR, filename), svg, 'utf8')
}

let count = 0
for (const sponsor of SPONSORS) {
  for (const locale of LOCALES) {
    for (const theme of THEMES) {
      const filename = `${sponsor.slug}-card-${locale}-${theme}.svg`
      writeValidatedSvg(filename, renderCardSvg(sponsor, locale, theme))
      count += 1
    }
  }
}
for (const sponsor of STRIPS) {
  for (const locale of LOCALES) {
    for (const narrow of [false, true]) {
      const filename = `${sponsor.slug}-strip-${locale}${narrow ? '-narrow' : ''}.svg`
      writeValidatedSvg(filename, renderStripSvg(sponsor, locale, narrow))
      count += 1
    }
  }
}

console.log(`Generated ${count} sponsor cards and strips in ${OUT_DIR}`)
