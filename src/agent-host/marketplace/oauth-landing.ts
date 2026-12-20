// Self-contained full-page HTML views served by the local MCP OAuth loopback callback
// (`http://127.0.0.1:<port>/callback`). Zero external requests, strict CSP with a per-response
// nonce, automatic light/dark Snowfield palette, and immediate URL query stripping.

import { randomBytes } from 'node:crypto'
import { currentLocale, t } from '../i18n'

export type OAuthLandingKind = 'success' | 'cancelled' | 'failed' | 'expired'

export interface OAuthLandingOptions {
  kind: OAuthLandingKind
  /** Display name of the MCP server, e.g. "Notion". */
  serverTitle?: string
  /** Hostname of the MCP server endpoint, e.g. "mcp.notion.com". */
  serverHost?: string
  /** Optional sanitized technical detail shown for failed callbacks. */
  detail?: string
}

export interface OAuthLandingResponse {
  html: string
  headers: Record<string, string>
}

// Kettu's shaded fox mark (same geometry as renderer/src/assets/kettu-fox.svg, kept self-contained
// so both Electron's agent host and headless daemon render identically offline).
const FOX_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="300 303 648 648">' +
  '<defs>' +
  '<linearGradient id="eb" x1="307" y1="336" x2="539" y2="536" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#FFFDF2"/><stop offset=".47" stop-color="#FFBD6C"/><stop offset="1" stop-color="#F45F12"/></linearGradient>' +
  '<linearGradient id="ei" x1="326" y1="360" x2="429" y2="606" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#FFFFF0"/><stop offset=".72" stop-color="#FFC29C"/><stop offset="1" stop-color="#F7854C"/></linearGradient>' +
  '<linearGradient id="ebr" x1="921" y1="338" x2="711" y2="531" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#FFF9E3"/><stop offset=".53" stop-color="#FFAD54"/><stop offset="1" stop-color="#E84E12"/></linearGradient>' +
  '<linearGradient id="eir" x1="915" y1="346" x2="824" y2="616" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#FFFDF1"/><stop offset=".7" stop-color="#FFC7AA"/><stop offset="1" stop-color="#F27B4A"/></linearGradient>' +
  '<radialGradient id="ff" cx="640" cy="715" r="260" gradientUnits="userSpaceOnUse" gradientTransform="translate(640 715) scale(1.25 1) translate(-640 -715)"><stop offset="0" stop-color="#FD5011"/><stop offset=".37" stop-color="#FD6B16"/><stop offset=".68" stop-color="#FC9C31"/><stop offset="1" stop-color="#FFE0A0"/></radialGradient>' +
  '<linearGradient id="wf" x1="620" y1="770" x2="620" y2="915" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#FF7A2E" stop-opacity="0"/><stop offset=".69" stop-color="#FDBC86" stop-opacity=".92"/><stop offset="1" stop-color="#FBBE92"/></linearGradient>' +
  '<linearGradient id="cl" x1="364" y1="622" x2="607" y2="926" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#FFFCED"/><stop offset=".53" stop-color="#FFDEC2"/><stop offset="1" stop-color="#FFF9EF"/></linearGradient>' +
  '<linearGradient id="cr" x1="871" y1="620" x2="633" y2="926" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#FFF9EB"/><stop offset=".57" stop-color="#FFD7BC"/><stop offset="1" stop-color="#FFFCF1"/></linearGradient>' +
  '</defs>' +
  '<g transform="translate(3.5 0)">' +
  '<path d="M328 324.5C353 323.5 493.8 388.3 559.5 494.5 526 560.5 425 635.5 350.5 638.5 311.5 583.8 292.6 489.2 300 408 307.2 358.1 316.5 325.1 328 324.5Z" fill="url(#eb)"/>' +
  '<path d="M328 324.5C382 369.5 426 446.5 454.5 540.5 425 580 380 617 350.5 638.5 311.5 583.8 292.6 489.2 300 408 307.2 358.1 316.5 325.1 328 324.5Z" fill="url(#ei)"/>' +
  '<path d="M912 324.5C887 323.5 746.2 388.3 680.5 494.5 714 560.5 815 635.5 889.5 638.5 928.5 583.8 947.4 489.2 940 408 932.8 358.1 923.5 325.1 912 324.5Z" fill="url(#ebr)"/>' +
  '<path d="M912 324.5C858 369.5 814 446.5 785.5 540.5 815 580 860 617 889.5 638.5 928.5 583.8 947.4 489.2 940 408 932.8 358.1 923.5 325.1 912 324.5Z" fill="url(#eir)"/>' +
  '<path d="M362 633C417.3 543.8 521.9 488 620 488 718.1 488 822.7 543.8 878 633 882 651 861.6 709.9 847.6 719.9 786.5 754.8 730.1 804.6 687.6 847.9 657.2 879.4 630 928 620 928 610 928 582.8 879.4 552.4 847.9 509.9 804.6 453.5 754.8 392.4 719.9 378.4 709.9 358 651 362 633Z" fill="url(#ff)"/>' +
  '<path d="M362 633C417.3 543.8 521.9 488 620 488 718.1 488 822.7 543.8 878 633 882 651 861.6 709.9 847.6 719.9 786.5 754.8 730.1 804.6 687.6 847.9 657.2 879.4 630 928 620 928 610 928 582.8 879.4 552.4 847.9 509.9 804.6 453.5 754.8 392.4 719.9 378.4 709.9 358 651 362 633Z" fill="url(#wf)"/>' +
  '<path d="M360.5 624.5C413.1 605.5 475.4 636.9 512.5 675.5 589.4 755.3 595 844.1 620 922L624 925 626.9 928.8C622.9 929.5 623 929.5 620 929.5 590.6 929.5 568.5 890.1 539.5 860.5 497.5 817.6 443.1 769.4 383.5 735.5 359.9 722.1 339.5 712.3 323.5 700.5 306.7 688.1 309.8 670 319.5 657.5 330.1 643.8 345.8 629.8 360.5 624.5Z" fill="url(#cl)"/>' +
  '<path d="M879.5 624.5C826.9 605.5 764.6 636.9 727.5 675.5 650.6 755.3 645 844.1 620 922L616 925 613.1 928.8C617.1 929.5 617 929.5 620 929.5 649.4 929.5 671.5 890.1 700.5 860.5 742.5 817.6 796.9 769.4 856.5 735.5 880.1 722.1 900.5 712.3 916.5 700.5 933.3 688.1 930.2 670 920.5 657.5 909.9 643.8 894.2 629.8 879.5 624.5Z" fill="url(#cr)"/>' +
  '</g></svg>'

const FOX_DATA_URI = `data:image/svg+xml;base64,${Buffer.from(FOX_SVG, 'utf8').toString('base64')}`

const NINE_LIT: Record<OAuthLandingKind, readonly number[]> = {
  // Checkmark pattern matching Kettu's NineDots `done`
  success: [2, 3, 5, 7],
  // Cross pattern matching Kettu's NineDots `cancel` / `error`
  cancelled: [0, 2, 4, 6, 8],
  failed: [0, 2, 4, 6, 8],
  // Vertical bar pattern for expired/attention
  expired: [1, 4],
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function nineDotsSvg(kind: OAuthLandingKind): string {
  const lit = new Set(NINE_LIT[kind])
  const circles = Array.from({ length: 9 }, (_, i) => {
    const cx = 2 + (i % 3) * 4
    const cy = 2 + Math.floor(i / 3) * 4
    return `<circle cx="${cx}" cy="${cy}" r="1.4"${lit.has(i) ? ' data-lit=""' : ''}/>`
  }).join('')
  return `<svg class="k-nine" data-mode="${kind}" viewBox="0 0 12 12" width="30" height="30" aria-hidden="true">${circles}</svg>`
}

const STYLE = `
:root{
  color-scheme:light dark;
  --snow-bg:linear-gradient(180deg,#dde7f4 0%,#ecf2fa 38%,#f8fafd 72%,#ffffff 100%);
  --snow-glow:radial-gradient(760px 360px at 50% -40px,rgba(60,133,233,.13),transparent 72%);
  --snow-dots:radial-gradient(rgba(255,255,255,.9) 1px,transparent 1.2px);
  --bezel-rim:rgba(20,26,51,.04);
  --bezel-line:rgba(20,26,51,.075);
  --bezel-card:#ffffff;
  --bezel-shadow:0 1px 2px rgba(20,26,51,.05),0 0 0 .5px rgba(20,26,51,.08);
  --border:rgba(0,0,0,.09);
  --border-subtle:rgba(0,0,0,.06);
  --border-strong:rgba(0,0,0,.16);
  --ink:#14171f;
  --text:#343842;
  --muted:#5d6370;
  --faint:#7b8190;
  --fox:#fa5615;
  --blue-bg:rgba(60,133,233,.11);
  --blue-bg-hover:rgba(60,133,233,.17);
  --blue-ink:#1759b8;
  --blue-ring:rgba(60,133,233,.3);
  --success:#237a52;
  --success-bg:rgba(35,122,82,.09);
  --success-border:rgba(35,122,82,.22);
  --attention:#c2410c;
  --attention-bg:rgba(250,86,21,.09);
  --attention-border:rgba(194,65,12,.2);
  --danger:#b43228;
  --danger-bg:rgba(180,50,40,.085);
  --danger-border:rgba(180,50,40,.2);
  --hover:rgba(15,23,42,.04);
  --font:-apple-system,BlinkMacSystemFont,"SF Pro Display","SF Pro Text","Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;
  --mono:"JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;
}
@media (prefers-color-scheme:dark){
  :root{
    --snow-bg:linear-gradient(180deg,#0b1024 0%,#111834 40%,#13151c 76%,#141416 100%);
    --snow-glow:radial-gradient(760px 360px at 50% -40px,rgba(77,141,255,.16),transparent 72%);
    --snow-dots:radial-gradient(rgba(255,255,255,.2) 1px,transparent 1.2px);
    --bezel-rim:rgba(255,255,255,.035);
    --bezel-line:rgba(255,255,255,.09);
    --bezel-card:#1a1b22;
    --bezel-shadow:0 1px 2px rgba(0,0,0,.45),0 0 0 .5px rgba(255,255,255,.09);
    --border:rgba(255,255,255,.1);
    --border-subtle:rgba(255,255,255,.07);
    --border-strong:rgba(255,255,255,.16);
    --ink:rgba(255,255,255,.93);
    --text:rgba(255,255,255,.8);
    --muted:rgba(255,255,255,.56);
    --faint:rgba(255,255,255,.4);
    --blue-bg:rgba(77,141,255,.18);
    --blue-bg-hover:rgba(77,141,255,.26);
    --blue-ink:#92beff;
    --blue-ring:rgba(77,141,255,.36);
    --success:#3fbf86;
    --success-bg:rgba(63,191,134,.13);
    --success-border:rgba(63,191,134,.26);
    --attention:#f29d63;
    --attention-bg:rgba(250,86,21,.15);
    --attention-border:rgba(242,157,99,.28);
    --danger:#f87171;
    --danger-bg:rgba(248,113,113,.14);
    --danger-border:rgba(248,113,113,.28);
    --hover:rgba(255,255,255,.06);
  }
}
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;padding:0;min-height:100%}
body{
  min-height:100dvh;
  display:grid;
  grid-template-rows:auto 1fr auto;
  background:var(--snow-bg);
  color:var(--text);
  font:14.5px/1.6 var(--font);
  -webkit-font-smoothing:antialiased;
  position:relative;
  overflow-x:hidden;
}
body::before{content:"";position:fixed;inset:0;background:var(--snow-glow);pointer-events:none}
body::after{
  content:"";position:fixed;inset:0;background-image:var(--snow-dots);background-size:46px 46px;
  opacity:.55;-webkit-mask-image:linear-gradient(180deg,rgba(0,0,0,.65) 0%,transparent 65%);
  mask-image:linear-gradient(180deg,rgba(0,0,0,.65) 0%,transparent 65%);pointer-events:none;
}
header,main,footer{position:relative;z-index:2}
header{
  width:min(880px,100% - 48px);margin:0 auto;height:68px;
  display:flex;align-items:center;justify-content:space-between;gap:12px;
}
.brand{display:inline-flex;align-items:center;gap:9px;font-size:16.5px;font-weight:650;letter-spacing:-.02em;color:var(--ink)}
.brand img{width:26px;height:26px;display:block}
.pill{
  display:inline-flex;align-items:center;gap:6px;height:24px;padding:0 10px;border-radius:999px;
  font-size:12px;font-weight:500;border:1px solid var(--border);background:var(--bezel-card);color:var(--muted);white-space:nowrap;
}
.pill.success{background:var(--success-bg);border-color:var(--success-border);color:var(--success)}
.pill.failed{background:var(--danger-bg);border-color:var(--danger-border);color:var(--danger)}
.pill.expired{background:var(--attention-bg);border-color:var(--attention-border);color:var(--attention)}
main{display:grid;place-items:center;padding:16px 24px 36px}
.col{width:min(472px,100%);display:flex;flex-direction:column;gap:22px}
.head{display:flex;flex-direction:column;align-items:flex-start;gap:12px}
.status-row{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.svc{
  display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 11px;border-radius:999px;
  background:var(--bezel-card);box-shadow:var(--bezel-shadow);font-size:12.5px;font-weight:500;color:var(--ink);
}
.svc span.host{font-family:var(--mono);font-size:11.5px;font-weight:400;color:var(--faint)}
h1{margin:0;font-size:28px;font-weight:620;line-height:1.22;letter-spacing:-.028em;color:var(--ink);text-wrap:balance}
p.lede{margin:0;font-size:14.5px;line-height:1.65;color:var(--muted);text-wrap:pretty}
.k-nine{display:block;flex:none}
.k-nine circle{fill:currentColor;opacity:.16}
.k-nine circle[data-lit]{opacity:1}
.k-nine[data-mode="success"]{color:var(--success)}
.k-nine[data-mode="cancelled"]{color:var(--faint)}
.k-nine[data-mode="failed"]{color:var(--danger)}
.k-nine[data-mode="expired"]{color:var(--fox)}
.bezel{padding:5px;border-radius:19px;background:var(--bezel-rim);box-shadow:inset 0 0 0 1px var(--bezel-line)}
.bezel-in{border-radius:14px;background:var(--bezel-card);box-shadow:var(--bezel-shadow);overflow:hidden}
dl.facts{margin:0;display:grid}
dl.facts>div{display:grid;grid-template-columns:108px minmax(0,1fr);gap:12px;align-items:center;padding:11px 16px;font-size:13.5px}
dl.facts>div+div{box-shadow:inset 0 1px 0 var(--border-subtle)}
dl.facts dt{color:var(--faint);font-weight:450}
dl.facts dd{margin:0;color:var(--ink);font-weight:500;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
dl.facts dd.mono{font-family:var(--mono);font-size:12.5px;font-weight:450}
dl.facts dd.warn{color:var(--attention)}
.detail{padding:12px 15px;font:12px/1.55 var(--mono);color:var(--muted);word-break:break-word}
.actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
button.btn{
  display:inline-flex;align-items:center;justify-content:center;gap:6px;height:38px;padding:0 16px;
  border-radius:9px;border:1px solid transparent;font:500 13.5px/1 var(--font);cursor:pointer;
  transition:background-color 140ms ease,border-color 140ms ease,color 140ms ease;white-space:nowrap;
}
button.btn:focus-visible{outline:2px solid var(--blue-ring);outline-offset:2px}
button.btn.primary{background:var(--blue-bg);color:var(--blue-ink)}
button.btn.primary:hover{background:var(--blue-bg-hover)}
button.btn.secondary{background:var(--bezel-card);border-color:var(--border);color:var(--ink)}
button.btn.secondary:hover{background:var(--hover);border-color:var(--border-strong)}
button.btn.ghost{background:transparent;color:var(--muted)}
button.btn.ghost:hover{background:var(--hover);color:var(--ink)}
.shortcut{font-size:12.5px;color:var(--faint)}
.hint{margin:-10px 0 0;font-size:12.5px;color:var(--muted);display:none}
.hint.show{display:block}
footer{
  padding:18px 24px 24px;display:flex;align-items:center;justify-content:center;gap:10px;
  font-size:12px;color:var(--faint);
}
.dot{width:3px;height:3px;border-radius:50%;background:var(--border-strong)}
.mono-foot{font-family:var(--mono)}
@media (max-width:560px){
  header{width:calc(100% - 32px)}
  h1{font-size:24px}
  dl.facts>div{grid-template-columns:1fr;gap:2px}
}
`.trim()

/** Renders a self-contained full-page Snowfield OAuth callback document with strict headers. */
export function renderOAuthLanding(options: OAuthLandingOptions): OAuthLandingResponse {
  const locale = currentLocale().startsWith('zh') ? 'zh-CN' : 'en'
  const nonce = randomBytes(16).toString('base64')
  const name = options.serverTitle?.trim() || ''
  const host = options.serverHost?.trim() || ''
  const detail = options.detail?.trim() ? options.detail.trim().slice(0, 320) : ''

  const serviceChip =
    name || host
      ? `<span class="svc">${escapeHtml(name || host)}${
          name && host && name.toLowerCase() !== host.toLowerCase()
            ? `<span class="host">${escapeHtml(host)}</span>`
            : ''
        }</span>`
      : ''

  let badge = ''
  let pageTitle = ''
  let heading = ''
  let lede = ''
  let bezelBody = ''
  let primaryClose = false

  switch (options.kind) {
    case 'success': {
      badge = t('marketConnect.landing.badgeSuccess')
      pageTitle = name
        ? t('marketConnect.landing.titleSuccessNamed', { name })
        : t('marketConnect.landing.titleSuccess')
      heading = name
        ? t('marketConnect.landing.headingSuccessNamed', { name })
        : t('marketConnect.landing.headingSuccess')
      lede = t('marketConnect.landing.done')
      primaryClose = true
      const rows = [
        name || host
          ? `<div><dt>${escapeHtml(t('marketConnect.landing.factServer'))}</dt><dd>${escapeHtml(
              name && host && name.toLowerCase() !== host.toLowerCase()
                ? `${name} · ${host}`
                : name || host,
            )}</dd></div>`
          : '',
        `<div><dt>${escapeHtml(t('marketConnect.landing.factStorage'))}</dt><dd>${escapeHtml(
          t('marketConnect.landing.factStorageValue'),
        )}</dd></div>`,
        `<div><dt>${escapeHtml(t('marketConnect.landing.factProtocol'))}</dt><dd class="mono">OAuth 2.1 · PKCE S256</dd></div>`,
      ]
        .filter(Boolean)
        .join('')
      bezelBody = `<dl class="facts">${rows}</dl>`
      break
    }
    case 'cancelled': {
      badge = t('marketConnect.landing.badgeCancelled')
      pageTitle = t('marketConnect.landing.titleCancelled')
      heading = name
        ? t('marketConnect.landing.headingCancelledNamed', { name })
        : t('marketConnect.landing.headingCancelled')
      lede = t('marketConnect.landing.cancelled')
      const rows = [
        name || host
          ? `<div><dt>${escapeHtml(t('marketConnect.landing.factServer'))}</dt><dd>${escapeHtml(
              name && host && name.toLowerCase() !== host.toLowerCase()
                ? `${name} · ${host}`
                : name || host,
            )}</dd></div>`
          : '',
        `<div><dt>${escapeHtml(t('marketConnect.landing.factStatus'))}</dt><dd class="mono">access_denied</dd></div>`,
      ]
        .filter(Boolean)
        .join('')
      bezelBody = `<dl class="facts">${rows}</dl>`
      break
    }
    case 'failed': {
      badge = t('marketConnect.landing.badgeFailed')
      pageTitle = t('marketConnect.landing.titleFailed')
      heading = name
        ? t('marketConnect.landing.headingFailedNamed', { name })
        : t('marketConnect.landing.headingFailed')
      lede = t('marketConnect.landing.failed')
      if (detail) {
        bezelBody = `<div class="detail" id="err-detail">${escapeHtml(detail)}</div>`
      }
      break
    }
    case 'expired': {
      badge = t('marketConnect.landing.badgeExpired')
      pageTitle = t('marketConnect.landing.titleExpired')
      heading = t('marketConnect.landing.headingExpired')
      lede = t('marketConnect.landing.expired')
      bezelBody =
        `<dl class="facts">` +
        `<div><dt>${escapeHtml(t('marketConnect.landing.factReason'))}</dt><dd class="warn">${escapeHtml(
          t('marketConnect.landing.expiredReason'),
        )}</dd></div>` +
        `<div><dt>${escapeHtml(t('marketConnect.landing.factNext'))}</dt><dd>${escapeHtml(
          t('marketConnect.landing.expiredNext'),
        )}</dd></div>` +
        `</dl>`
      break
    }
  }

  const copyLabel = escapeHtml(t('marketConnect.landing.copyError'))
  const copiedLabel = escapeHtml(t('marketConnect.landing.copied'))
  const closeLabel = escapeHtml(t('marketConnect.landing.closeTab'))
  const closeHint = escapeHtml(t('marketConnect.landing.closeHint'))
  const shortcutLabel = escapeHtml(t('marketConnect.landing.shortcutHint'))
  const footerNote = escapeHtml(t('marketConnect.landing.footerNote'))

  const script = [
    `try{if(location.search&&history.replaceState){history.replaceState(null,'',location.pathname);}}catch(_){}`,
    `var cb=document.getElementById('close-btn');`,
    `if(cb){cb.addEventListener('click',function(){try{window.close();}catch(_){}setTimeout(function(){var h=document.getElementById('close-hint');if(h)h.classList.add('show');},180);});}`,
    `var cp=document.getElementById('copy-btn');`,
    `if(cp){cp.addEventListener('click',function(){var d=document.getElementById('err-detail');if(!d||!navigator.clipboard)return;navigator.clipboard.writeText(d.textContent||'').then(function(){var old=cp.textContent;cp.textContent=${JSON.stringify(
      t('marketConnect.landing.copied'),
    )};setTimeout(function(){cp.textContent=old;},1600);}).catch(function(){});});}`,
  ].join('')

  const html = [
    `<!doctype html><html lang="${locale}"><head><meta charset="utf-8">`,
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta name="color-scheme" content="light dark">',
    '<meta name="robots" content="noindex">',
    `<link rel="icon" type="image/svg+xml" href="${FOX_DATA_URI}">`,
    `<title>${escapeHtml(pageTitle)}</title>`,
    `<style>${STYLE}</style></head><body>`,
    `<header><div class="brand"><img src="${FOX_DATA_URI}" alt=""><span>Kettu</span></div>`,
    `<span class="pill ${options.kind}">${escapeHtml(badge)}</span></header>`,
    `<main><div class="col"><div class="head">`,
    `<div class="status-row">${nineDotsSvg(options.kind)}${serviceChip}</div>`,
    `<h1>${escapeHtml(heading)}</h1>`,
    `<p class="lede">${escapeHtml(lede)}</p>`,
    `</div>`,
    bezelBody ? `<div class="bezel"><div class="bezel-in">${bezelBody}</div></div>` : '',
    `<div class="actions">`,
    `<button type="button" id="close-btn" class="btn ${primaryClose ? 'primary' : 'secondary'}">${closeLabel}</button>`,
    options.kind === 'failed' && detail
      ? `<button type="button" id="copy-btn" class="btn ghost" data-copied="${copiedLabel}">${copyLabel}</button>`
      : '',
    primaryClose ? `<span class="shortcut">${shortcutLabel}</span>` : '',
    `</div>`,
    `<p id="close-hint" class="hint">${closeHint}</p>`,
    `</div></main>`,
    `<footer><span>Kettu</span><span class="dot"></span><span class="mono-foot">127.0.0.1</span><span class="dot"></span><span>${footerNote}</span></footer>`,
    `<script nonce="${nonce}">${script}</script>`,
    '</body></html>',
  ].join('')

  return {
    html,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      Pragma: 'no-cache',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      Connection: 'close',
    },
  }
}
