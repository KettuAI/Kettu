// The Kettu icon: an orange fox's head on a rounded tile, as one SVG template. Its coordinates are
// those of the 974 px tile the approved artwork was traced on; each framing scales them.

import { readFileSync } from 'node:fs'

const TILE = { x: 136.5, y: 139.75, size: 974 }
const CANVAS = 1024
// The shipped tile is 960 px on the 1024 px canvas.
const TILE_INSET = 32
// The fox is drawn about x = 620; this centres it on the tile.
const FOX_DX = 3.5
// Continuous corners: each side leaves the corner 221 px away, with 122 px handles.
const CORNER = { length: 221, handle: 122 }

const DEFS = `
  <clipPath id="badgeClip"><use xlink:href="#badge"/></clipPath>
  <linearGradient id="baseGrad" x1="248" y1="904" x2="1015" y2="199" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#FE7821"/><stop offset=".40" stop-color="#FA5615"/><stop offset=".73" stop-color="#FF4315"/><stop offset="1" stop-color="#D91F0A"/>
  </linearGradient>
  <radialGradient id="baseGlow" cx="280" cy="578" r="746" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#FF9D39" stop-opacity=".8"/><stop offset=".5" stop-color="#FF6120" stop-opacity=".06"/><stop offset="1" stop-color="#CD2100" stop-opacity=".10"/>
  </radialGradient>
  <linearGradient id="topSheet" x1="230" y1="160" x2="670" y2="376" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#FFC364"/><stop offset=".38" stop-color="#FF9E34"/><stop offset=".77" stop-color="#F75A10"/><stop offset="1" stop-color="#F04C0E"/>
  </linearGradient>
  <linearGradient id="midSheet" x1="252" y1="280" x2="1030" y2="690" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#FFAA48"/><stop offset=".27" stop-color="#FF8A26"/><stop offset=".64" stop-color="#FF6919"/><stop offset="1" stop-color="#FF9035"/>
  </linearGradient>
  <linearGradient id="midCenterGlow" x1="207" y1="525" x2="880" y2="880" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#FF7520"/><stop offset=".52" stop-color="#D93A08"/><stop offset="1" stop-color="#D83703"/>
  </linearGradient>
  <linearGradient id="lowerRibbon" x1="200" y1="950" x2="1030" y2="910" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#FF8121"/><stop offset=".23" stop-color="#FF9D2E"/><stop offset=".46" stop-color="#FD7522"/><stop offset=".74" stop-color="#F5480F"/><stop offset="1" stop-color="#FF7030"/>
  </linearGradient>
  <radialGradient id="lowerGlow" cx="1040" cy="709" r="383" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#FFE19F" stop-opacity=".95"/><stop offset=".4" stop-color="#FFB466" stop-opacity=".5"/><stop offset="1" stop-color="#FF7026" stop-opacity="0"/>
  </radialGradient>
  <linearGradient id="edgeLight" x1="160" y1="160" x2="1033" y2="1091" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#FFF1B9" stop-opacity=".68"/><stop offset=".25" stop-color="#FFFFFF" stop-opacity=".07"/><stop offset=".57" stop-color="#FFEA9A" stop-opacity="0"/><stop offset="1" stop-color="#FFF1D8" stop-opacity=".44"/>
  </linearGradient>
  <linearGradient id="valleyGrad" x1="450" y1="0" x2="1111" y2="0" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#A80C00" stop-opacity="0"/><stop offset=".3" stop-color="#A80C00" stop-opacity="0.6"/><stop offset=".75" stop-color="#A80C00" stop-opacity="0.6"/><stop offset="1" stop-color="#A80C00" stop-opacity="0.21"/>
  </linearGradient>
  <filter id="valleyBlur" x="-20%" y="-50%" width="140%" height="200%"><feGaussianBlur stdDeviation="16"/></filter>
  <filter id="foxHalo" x="-30%" y="-30%" width="160%" height="160%" color-interpolation-filters="sRGB"><feGaussianBlur in="SourceAlpha" stdDeviation="50"/><feOffset dx="0" dy="0" result="s"/><feFlood flood-color="#E00800" flood-opacity="0.7"/><feComposite in2="s" operator="in"/></filter>
  <filter id="foxAmbient" x="-30%" y="-30%" width="160%" height="160%" color-interpolation-filters="sRGB"><feGaussianBlur in="SourceAlpha" stdDeviation="24"/><feOffset dx="0" dy="4" result="s"/><feFlood flood-color="#D00800" flood-opacity="0.75"/><feComposite in2="s" operator="in"/></filter>
  <filter id="foxCast" x="-30%" y="-30%" width="160%" height="160%" color-interpolation-filters="sRGB"><feGaussianBlur in="SourceAlpha" stdDeviation="26"/><feOffset dx="18" dy="22" result="s"/><feFlood flood-color="#B80600" flood-opacity="0.75"/><feComposite in2="s" operator="in"/></filter>
  <filter id="foxContact" x="-30%" y="-30%" width="160%" height="160%" color-interpolation-filters="sRGB"><feGaussianBlur in="SourceAlpha" stdDeviation="8"/><feOffset dx="0" dy="14" result="s"/><feFlood flood-color="#980400" flood-opacity="0.85"/><feComposite in2="s" operator="in"/></filter>
  <filter id="recessBlur" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="5"/></filter>
  <filter id="softWave" x="-15%" y="-15%" width="130%" height="140%"><feGaussianBlur stdDeviation="6"/></filter>
`

// What the fox itself is drawn with, which the glyph carries without the rest.
const FOX_DEFS = `
  <!-- Light comes from the upper left, so the right-hand parts keep their own, slightly darker stops. -->
  <linearGradient id="earBase" x1="307" y1="336" x2="539" y2="536" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#FFFDF2"/><stop offset=".2" stop-color="#FFE8BD"/><stop offset=".47" stop-color="#FFBD6C"/><stop offset=".75" stop-color="#FF8E24"/><stop offset="1" stop-color="#F45F12"/>
  </linearGradient>
  <linearGradient id="earInner" x1="326" y1="360" x2="429" y2="606" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#FFFFF0"/><stop offset=".39" stop-color="#FFE4C1"/><stop offset=".72" stop-color="#FFC29C"/><stop offset="1" stop-color="#F7854C"/>
  </linearGradient>
  <linearGradient id="earBaseR" x1="921" y1="338" x2="711" y2="531" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#FFF9E3"/><stop offset=".2" stop-color="#FFDFAC"/><stop offset=".53" stop-color="#FFAD54"/><stop offset=".75" stop-color="#FF761D"/><stop offset="1" stop-color="#E84E12"/>
  </linearGradient>
  <linearGradient id="earInnerR" x1="915" y1="346" x2="824" y2="616" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#FFFDF1"/><stop offset=".35" stop-color="#FFE5C9"/><stop offset=".7" stop-color="#FFC7AA"/><stop offset="1" stop-color="#F27B4A"/>
  </linearGradient>
  <radialGradient id="faceFront" cx="640" cy="715" r="260" gradientUnits="userSpaceOnUse" gradientTransform="translate(640 715) scale(1.25 1) translate(-640 -715)">
    <stop offset="0" stop-color="#FD5011"/><stop offset=".1" stop-color="#FD5412"/><stop offset=".23" stop-color="#FC5C11"/><stop offset=".37" stop-color="#FD6B16"/><stop offset=".52" stop-color="#FE7E1F"/><stop offset=".6" stop-color="#FE8D28"/><stop offset=".68" stop-color="#FC9C31"/><stop offset=".75" stop-color="#FCAE44"/><stop offset=".83" stop-color="#FDC868"/><stop offset=".9" stop-color="#FFD788"/><stop offset="1" stop-color="#FFE0A0"/>
  </radialGradient>
  <linearGradient id="wedgeFade" x1="620" y1="770" x2="620" y2="915" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#FF7A2E" stop-opacity="0"/><stop offset=".35" stop-color="#FD8F48" stop-opacity=".6"/><stop offset=".69" stop-color="#FDBC86" stop-opacity=".92"/><stop offset=".93" stop-color="#FDE4C6"/><stop offset="1" stop-color="#FEEDDC"/>
  </linearGradient>
  <linearGradient id="cheek" x1="364" y1="622" x2="607" y2="926" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#FFFCED"/><stop offset=".25" stop-color="#FFF1D9"/><stop offset=".53" stop-color="#FFDEC2"/><stop offset=".72" stop-color="#FFD0AD"/><stop offset=".92" stop-color="#FFF1DA"/><stop offset="1" stop-color="#FFF9EF"/>
  </linearGradient>
  <linearGradient id="cheekR" x1="871" y1="620" x2="633" y2="926" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#FFF9EB"/><stop offset=".28" stop-color="#FFEAD4"/><stop offset=".57" stop-color="#FFD7BC"/><stop offset=".77" stop-color="#FFD1B2"/><stop offset=".94" stop-color="#FFF0DF"/><stop offset="1" stop-color="#FFFCF1"/>
  </linearGradient>
  <linearGradient id="cheekShine" x1="356" y1="600" x2="577" y2="883" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#FFFFFF" stop-opacity=".75"/><stop offset=".33" stop-color="#FFFFFF" stop-opacity=".10"/><stop offset="1" stop-color="#FFFFFF" stop-opacity="0"/>
  </linearGradient>
  <linearGradient id="cheekShineR" x1="883" y1="597" x2="658" y2="879" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#FFFFFF" stop-opacity=".74"/><stop offset=".37" stop-color="#FFFFFF" stop-opacity=".14"/><stop offset="1" stop-color="#FFFFFF" stop-opacity="0"/>
  </linearGradient>
  <linearGradient id="domeEdgeLight" x1="360" y1="0" x2="880" y2="0" gradientUnits="userSpaceOnUse">
    <stop offset="0" stop-color="#FFF2C8" stop-opacity=".75"/><stop offset=".5" stop-color="#FFF2C8" stop-opacity=".45"/><stop offset="1" stop-color="#FFF2C8" stop-opacity=".08"/>
  </linearGradient>
  <filter id="earOccl" x="-30%" y="-30%" width="160%" height="160%" color-interpolation-filters="sRGB"><feGaussianBlur in="SourceAlpha" stdDeviation="20"/><feOffset dx="0" dy="0" result="s"/><feFlood flood-color="#E01000" flood-opacity="0.8"/><feComposite in2="s" operator="in"/></filter>
  <filter id="sharpGlow" x="-20%" y="-30%" width="140%" height="160%"><feGaussianBlur stdDeviation="2.3"/></filter>
  <filter id="hairGlow" x="-20%" y="-30%" width="140%" height="160%"><feGaussianBlur stdDeviation="1.1"/></filter>
`

const BACKGROUND = `
  <use xlink:href="#badge" fill="url(#baseGrad)"/>
  <use xlink:href="#badge" fill="url(#baseGlow)"/>
  <path id="upper-fold" d="M 130 381 C 163 233 242 165 336 158 C 438 145 560 239 684 354 C 523 284 426 260 378 268 C 284 271 205 302 130 385 Z" fill="url(#topSheet)"/>
  <path d="M 138 380 C 159 268 211 198 295 171 C 341 152 389 156 437 175" fill="none" stroke="#FFEB9E" stroke-width="5" opacity=".75" filter="url(#sharpGlow)"/>
  <path d="M 138 380 C 154 282 214 196 296 170 C 352 149 396 162 442 179" fill="none" stroke="#FFCF79" stroke-width="2.5" opacity=".72"/>
  <!-- Shadow in the fold above the ribbon, deepest behind the ears; the ribbon covers its lower half. -->
  <path id="ribbon-valley" d="M 137 380 C 215 289 299 263 373 266 C 494.9 258.8 647.4 320.5 757 409 C 862.7 494.4 972.1 583.8 1111 638" fill="none" stroke="url(#valleyGrad)" stroke-width="34" filter="url(#valleyBlur)"/>
  <path id="mid-ribbon" d="M 137 380 C 215 289 299 263 373 266 C 494.9 258.8 647.4 320.5 757 409 C 862.7 494.4 972.1 583.8 1111 638 L 1111 786 C 969 711 868 715 768 793 C 630 902 505 1019 362 992 C 254 990 177 931 136 868 Z" fill="url(#midSheet)"/>
  <path d="M 137 380 C 215 289 299 263 373 266 C 494.9 258.8 647.4 320.5 757 409" fill="none" stroke="#FFF4C8" stroke-width="3.5" opacity=".55" filter="url(#sharpGlow)"/>
  <path d="M 137 380 C 215 289 299 263 373 266 C 494.9 258.8 647.4 320.5 757 409" fill="none" stroke="#FFE2A1" stroke-width="1.5" opacity=".48"/>
  <path id="recessed-crescent" d="M 360 380 C 276 483 214 591 220 716 C 218 831 282 915 370 965 C 458 1024 570 971 679 872 C 773 779 851 679 976 703 C 835 578 644 454 481 393 Z" fill="url(#midCenterGlow)" opacity="0.8" filter="url(#recessBlur)"/>
  <path id="lower-ribbon" d="M 136 867 C 208 961 320 975 399 968 C 526 961 606 902 707 807 C 838 692 967 699 1113 710 L 1113 1120 L 135 1120 Z" fill="url(#lowerRibbon)"/>
  <path d="M 137 866 C 209 957 321 971 400 968 C 528 960 611 893 708 804 C 829 709 967 697 1110 712" fill="none" stroke="#FFD88A" opacity=".48" stroke-width="9" filter="url(#softWave)"/>
  <path d="M 137 867 C 208 959 318 974 399 969 C 530 961 613 898 708 806 C 839 701 969 700 1110 711" fill="none" stroke="#FFDA87" stroke-width="2.1" opacity=".77"/>
  <path id="lower-sheet-glow" d="M 451 1114 C 564 1094 649 1014 713 917 C 821 759 916 719 1110 711 L 1110 1114 Z" fill="url(#lowerGlow)"/>
`

const EDGE_LIGHT =
  '<use xlink:href="#badge" fill="none" stroke="url(#edgeLight)" stroke-width="6" opacity=".58" clip-path="url(#badgeClip)"/>'

// The outlines of the fox's parts; the glyph is sized to their bounds.
const SHAPES = {
  'ear-left':
    'M 328 324.5 C 353 323.5 493.8 388.3 559.5 494.5 C 526 560.5 425 635.5 350.5 638.5 C 311.5 583.8 292.6 489.2 300 408 C 307.2 358.1 316.5 325.1 328 324.5 Z',
  'ear-right':
    'M 912 324.5 C 887 323.5 746.2 388.3 680.5 494.5 C 714 560.5 815 635.5 889.5 638.5 C 928.5 583.8 947.4 489.2 940 408 C 932.8 358.1 923.5 325.1 912 324.5 Z',
  forehead:
    'M 362 633 C 417.3 543.8 521.9 488 620 488 C 718.1 488 822.7 543.8 878 633 C 882 651 861.6 709.9 847.6 719.9 C 786.5 754.8 730.1 804.6 687.6 847.9 C 657.2 879.4 630 928 620 928 C 610 928 582.8 879.4 552.4 847.9 C 509.9 804.6 453.5 754.8 392.4 719.9 C 378.4 709.9 358 651 362 633 Z',
  'cheek-left':
    'M 360.5 624.5 C 413.1 605.5 475.4 636.9 512.5 675.5 C 589.4 755.3 595 844.1 620 922 L 624 925 L 626.9 928.8 C 622.9 929.5 623 929.5 620 929.5 C 590.6 929.5 568.5 890.1 539.5 860.5 C 497.5 817.6 443.1 769.4 383.5 735.5 C 359.9 722.1 339.5 712.3 323.5 700.5 C 306.7 688.1 309.8 670 319.5 657.5 C 330.1 643.8 345.8 629.8 360.5 624.5 Z',
  'cheek-right':
    'M 879.5 624.5 C 826.9 605.5 764.6 636.9 727.5 675.5 C 650.6 755.3 645 844.1 620 922 L 616 925 L 613.1 928.8 C 617.1 929.5 617 929.5 620 929.5 C 649.4 929.5 671.5 890.1 700.5 860.5 C 742.5 817.6 796.9 769.4 856.5 735.5 C 880.1 722.1 900.5 712.3 916.5 700.5 C 933.3 688.1 930.2 670 920.5 657.5 C 909.9 643.8 894.2 629.8 879.5 624.5 Z',
}

// The ears' light insides.
const EAR_INNER = {
  left: 'M 328 324.5 C 382 369.5 426 446.5 454.5 540.5 C 425 580 380 617 350.5 638.5 C 311.5 583.8 292.6 489.2 300 408 C 307.2 358.1 316.5 325.1 328 324.5 Z',
  right:
    'M 912 324.5 C 858 369.5 814 446.5 785.5 540.5 C 815 580 860 617 889.5 638.5 C 928.5 583.8 947.4 489.2 940 408 C 932.8 358.1 923.5 325.1 912 324.5 Z',
}

const FOX_SHADOW = `
  <g id="fox-shadow">
    <g filter="url(#foxHalo)"><use xlink:href="#ear-left"/><use xlink:href="#ear-right"/><use xlink:href="#forehead"/><use xlink:href="#cheek-left"/><use xlink:href="#cheek-right"/></g>
    <g filter="url(#foxAmbient)"><use xlink:href="#ear-left"/><use xlink:href="#ear-right"/><use xlink:href="#forehead"/><use xlink:href="#cheek-left"/><use xlink:href="#cheek-right"/></g>
    <g filter="url(#foxCast)"><use xlink:href="#ear-left"/><use xlink:href="#ear-right"/><use xlink:href="#forehead"/><use xlink:href="#cheek-left"/><use xlink:href="#cheek-right"/></g>
    <g filter="url(#foxContact)"><use xlink:href="#ear-left"/><use xlink:href="#ear-right"/><use xlink:href="#cheek-left"/><use xlink:href="#cheek-right"/></g>
  </g>
`

const FOX = `
  <clipPath id="earsClip"><use xlink:href="#ear-left"/><use xlink:href="#ear-right"/></clipPath>
  <g id="ears">
    <path id="ear-left" d="${SHAPES['ear-left']}" fill="url(#earBase)"/>
    <path id="ear-left-inner" d="${EAR_INNER.left}" fill="url(#earInner)"/>
    <path id="ear-right" d="${SHAPES['ear-right']}" fill="url(#earBaseR)"/>
    <path id="ear-right-inner" d="${EAR_INNER.right}" fill="url(#earInnerR)"/>
    <g clip-path="url(#earsClip)"><use xlink:href="#forehead" filter="url(#earOccl)"/></g>
    <path d="M 328 324.5 C 353 323.5 493.8 388.3 559.5 494.5" fill="none" stroke="#FFF8EA" stroke-width="2.5" opacity=".5" filter="url(#hairGlow)"/>
    <path d="M 912 324.5 C 887 323.5 746.2 388.3 680.5 494.5" fill="none" stroke="#FFF8EA" stroke-width="2.5" opacity=".5" filter="url(#hairGlow)"/>
  </g>
  <g id="fox-head">
    <path id="forehead" d="${SHAPES['forehead']}" fill="url(#faceFront)"/>
    <path d="M 362 633 C 417.3 543.8 521.9 488 620 488 C 718.1 488 822.7 543.8 878 633 C 882 651 861.6 709.9 847.6 719.9 C 786.5 754.8 730.1 804.6 687.6 847.9 C 657.2 879.4 630 928 620 928 C 610 928 582.8 879.4 552.4 847.9 C 509.9 804.6 453.5 754.8 392.4 719.9 C 378.4 709.9 358 651 362 633 Z" fill="url(#wedgeFade)"/>
    <path d="M 383.9 602.4 C 442.3 531.2 533.7 488 620 488 C 706.3 488 797.7 531.2 856.1 602.4" fill="none" stroke="url(#domeEdgeLight)" stroke-width="4" filter="url(#sharpGlow)"/>
  </g>
  <g id="cheeks">
    <path id="cheek-left" d="${SHAPES['cheek-left']}" fill="url(#cheek)"/>
    <path d="M 360.5 624.5 C 413.1 605.5 475.4 636.9 512.5 675.5 C 589.4 755.3 595 844.1 620 922 C 600 846 556 795 507 735 C 441 650 404 622 360.5 624.5 Z" fill="url(#cheekShine)" opacity=".28"/>
    <path id="cheek-right" d="${SHAPES['cheek-right']}" fill="url(#cheekR)"/>
    <path d="M 879.5 624.5 C 826.9 605.5 764.6 636.9 727.5 675.5 C 650.6 755.3 645 844.1 620 922 C 640 846 684 795 733 735 C 799 650 836 622 879.5 624.5 Z" fill="url(#cheekShineR)" opacity=".26"/>
    <path d="M 360.5 624.5 C 413.1 605.5 475.4 636.9 512.5 675.5" fill="none" stroke="#FFFFF4" stroke-width="2" opacity=".65" filter="url(#hairGlow)"/>
    <path d="M 879.5 624.5 C 826.9 605.5 764.6 636.9 727.5 675.5" fill="none" stroke="#FFFFF4" stroke-width="2" opacity=".65" filter="url(#hairGlow)"/>
  </g>
`

const n = (v) => String(Math.round(v * 100) / 100)

function badge(corners) {
  const { x: x0, y: y0, size } = TILE
  const x1 = x0 + size
  const y1 = y0 + size
  if (!corners) return `M ${n(x0)} ${n(y0)} H ${n(x1)} V ${n(y1)} H ${n(x0)} Z`
  const { length: l, handle: h } = CORNER
  return [
    `M ${n(x0 + l)} ${n(y0)} L ${n(x1 - l)} ${n(y0)}`,
    `C ${n(x1 - l + h)} ${n(y0)} ${n(x1)} ${n(y0 + l - h)} ${n(x1)} ${n(y0 + l)} L ${n(x1)} ${n(y1 - l)}`,
    `C ${n(x1)} ${n(y1 - l + h)} ${n(x1 - l + h)} ${n(y1)} ${n(x1 - l)} ${n(y1)} L ${n(x0 + l)} ${n(y1)}`,
    `C ${n(x0 + l - h)} ${n(y1)} ${n(x0)} ${n(y1 - l + h)} ${n(x0)} ${n(y1 - l)} L ${n(x0)} ${n(y0 + l)}`,
    `C ${n(x0)} ${n(y0 + l - h)} ${n(x0 + l - h)} ${n(y0)} ${n(x0 + l)} ${n(y0)} Z`,
  ].join(' ')
}

/**
 * The framings: `tile`, the icon as shipped, a rounded tile centred on the canvas with transparent
 * corners; `square`, the drawing filling the canvas with square corners, for places that round them
 * themselves; `background` and `fox`, the square's two layers apart.
 */
export const FRAMINGS = ['tile', 'square', 'background', 'fox']

/**
 * The icon as SVG text on a 1024 px canvas. `colors` maps the drawing's `#RRGGBB` colors to others,
 * for a colorway.
 */
export function foxSvg(framing = 'tile', { colors } = {}) {
  if (!FRAMINGS.includes(framing)) throw new Error(`Unknown framing: ${framing}`)
  const tile = framing === 'tile'
  const inset = tile ? TILE_INSET : 0
  const scale = (CANVAS - 2 * inset) / TILE.size
  const parts = [
    framing !== 'fox' ? `<g id="background" clip-path="url(#badgeClip)">${BACKGROUND}</g>` : '',
    tile ? EDGE_LIGHT : '',
    framing !== 'background'
      ? `<g id="fox" transform="translate(${FOX_DX} 0)">${FOX_SHADOW}${FOX}</g>`
      : '',
  ]
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${CANVAS}" height="${CANVAS}" viewBox="0 0 ${CANVAS} ${CANVAS}">\n` +
    `<defs>\n<path id="badge" d="${badge(tile)}"/>${DEFS}${FOX_DEFS}</defs>\n` +
    `<g transform="translate(${inset} ${inset}) scale(${+scale.toFixed(6)}) translate(${-TILE.x} ${-TILE.y})">\n` +
    parts.filter(Boolean).join('\n') +
    '\n</g>\n</svg>\n'
  if (!colors) return svg
  const map = new Map(Object.entries(colors).map(([from, to]) => [from.toUpperCase(), to]))
  return svg.replace(/#[0-9A-Fa-f]{6}\b/g, (c) => map.get(c.toUpperCase()) ?? c)
}

const INK = '#1c1b18'
const PAPER = '#f4f3ee'

// The five plain app icon variants: the monochrome fox glyph in the fox's place, on either a flat
// ground or the tile's curling sheets re-toned by slope and per-channel intercepts.
export const PLAIN_APP_ICONS = {
  ink: { ground: INK, fox: '#fff', shade: 'dark' },
  paper: { ground: PAPER, fox: INK, shade: 'light' },
  'orange-flat': { ground: '#fa5615', fox: '#fff', shade: 'dark' },
  'ink-sheets': { fox: '#fff', shade: 'dark', tone: [0.3, 0.07, 0.068, 0.06] },
  'paper-sheets': { fox: INK, shade: 'light', tone: [0.2, 0.78, 0.775, 0.75] },
}

const mirrorOrigamiPts = (pts) =>
  pts
    .trim()
    .split(/\s+/)
    .map((pair) => {
      const [x, y] = pair.split(',').map(Number)
      return `${+(100 - x).toFixed(2)},${y}`
    })
    .join(' ')

// Fourteen handcrafted origami facets anchored on the official Kettu fox silhouette in 0..100 tile
// space: faithful 7-part proportions with crisp paper ridges along the ears, forehead and cheeks.
const ORIGAMI_FOX_POLYS = [
  { tone: 'earInnerL', pts: '20.0,19.0 34.4,24.8 43.8,36.4 33.0,41.4' },
  { tone: 'earOuterL', pts: '20.0,19.0 33.0,41.4 16.9,33.2' },
  { tone: 'earOuterL2', pts: '16.9,33.2 33.0,41.4 22.4,51.0 18.0,43.2' },
  { tone: 'earInnerR', pts: mirrorOrigamiPts('20.0,19.0 34.4,24.8 43.8,36.4 33.0,41.4') },
  { tone: 'earOuterR', pts: mirrorOrigamiPts('20.0,19.0 33.0,41.4 16.9,33.2') },
  { tone: 'earOuterR2', pts: mirrorOrigamiPts('16.9,33.2 33.0,41.4 22.4,51.0 18.0,43.2') },
  {
    tone: 'foreheadL',
    pts: '23.2,50.0 33.0,41.4 42.8,36.6 50.0,35.6 50.0,55.0 39.0,55.2 31.5,49.8',
  },
  {
    tone: 'foreheadR',
    pts: mirrorOrigamiPts('23.2,50.0 33.0,41.4 42.8,36.6 50.0,35.6 50.0,55.0 39.0,55.2 31.5,49.8'),
  },
  { tone: 'foreheadLoL', pts: '39.0,55.2 50.0,55.0 50.0,79.6 45.8,65.8' },
  { tone: 'foreheadLoR', pts: mirrorOrigamiPts('39.0,55.2 50.0,55.0 50.0,79.6 45.8,65.8') },
  { tone: 'cheekL', pts: '17.8,55.6 23.2,49.6 31.5,49.8 39.0,55.2 45.8,65.8 50.0,79.6 32.5,63.2' },
  {
    tone: 'cheekL2',
    pts: '17.8,55.6 32.5,63.2 50.0,79.6 50.0,81.1 47.4,79.9 42.2,74.6 30.5,64.8 20.4,59.0',
  },
  {
    tone: 'cheekR',
    pts: mirrorOrigamiPts('17.8,55.6 23.2,49.6 31.5,49.8 39.0,55.2 45.8,65.8 50.0,79.6 32.5,63.2'),
  },
  {
    tone: 'cheekR2',
    pts: mirrorOrigamiPts(
      '17.8,55.6 32.5,63.2 50.0,79.6 50.0,81.1 47.4,79.9 42.2,74.6 30.5,64.8 20.4,59.0',
    ),
  },
]

// Nine curated origami app icon variants: three brand oranges, three classic dark/paper tones, and
// three Bot paper palettes (sage, indigo, rose), each with calm 5-8% facet lighting.
export const ORIGAMI_APP_ICONS = {
  'origami-kettu': {
    ground: '#fa5615',
    sheets: ['#ff7d3b', '#e03e06'],
    palette: {
      foreheadL: '#ff7d33',
      foreheadR: '#f25010',
      foreheadLoL: '#ff6b21',
      foreheadLoR: '#e6460b',
      earInnerL: '#ff9248',
      earInnerR: '#f2742b',
      earOuterL: '#ffe9d2',
      earOuterL2: '#ffdbba',
      earOuterR: '#ffd6b4',
      earOuterR2: '#fcc499',
      cheekL: '#ffffff',
      cheekL2: '#fff4ea',
      cheekR: '#ffeadb',
      cheekR2: '#fbdccb',
      shadow: '#7a1800',
      shadowOpacity: 0.2,
    },
  },
  'origami-warm': {
    ground: '#fff0e8',
    palette: {
      foreheadL: '#fb6c29',
      foreheadR: '#fa5615',
      foreheadLoL: '#fb5f1e',
      foreheadLoR: '#e94f14',
      earInnerL: '#fb7131',
      earInnerR: '#fb6423',
      earOuterL: '#fdb492',
      earOuterL2: '#fda982',
      earOuterR: '#fca075',
      earOuterR2: '#fc9566',
      cheekL: '#ffffff',
      cheekL2: '#fff7f0',
      cheekR: '#fbece0',
      cheekR2: '#f5e1d1',
      shadow: '#9a340b',
      shadowOpacity: 0.11,
    },
  },
  'origami-orange': {
    ground: '#fa5615',
    palette: {
      foreheadL: '#ffe8d6',
      foreheadR: '#fbd4b8',
      foreheadLoL: '#fcdcbf',
      foreheadLoR: '#f2c4a4',
      earInnerL: '#f6c19c',
      earInnerR: '#ecaf87',
      earOuterL: '#ffffff',
      earOuterL2: '#ffefe2',
      earOuterR: '#fdece0',
      earOuterR2: '#f5dac7',
      cheekL: '#ffffff',
      cheekL2: '#fff7f0',
      cheekR: '#fceee4',
      cheekR2: '#f5dfd0',
      shadow: '#7a1800',
      shadowOpacity: 0.18,
    },
  },
  'origami-ink': {
    ground: INK,
    palette: {
      foreheadL: '#ff7c38',
      foreheadR: '#fa5615',
      foreheadLoL: '#ff6a26',
      foreheadLoR: '#e6480c',
      earInnerL: '#ff944d',
      earInnerR: '#f0762e',
      earOuterL: '#ffe6ce',
      earOuterL2: '#ffd9b8',
      earOuterR: '#f8d1b2',
      earOuterR2: '#f6bf99',
      cheekL: '#fffaf5',
      cheekL2: '#f5eae0',
      cheekR: '#f3e5d8',
      cheekR2: '#e8d6c6',
      shadow: '#000000',
      shadowOpacity: 0.32,
    },
  },
  'origami-paper': {
    ground: '#f2f0ea',
    palette: {
      foreheadL: '#595751',
      foreheadR: '#464540',
      foreheadLoL: '#4f4d48',
      foreheadLoR: '#3c3b37',
      earInnerL: '#706e67',
      earInnerR: '#5e5c56',
      earOuterL: '#c2bfb5',
      earOuterL2: '#b0aca2',
      earOuterR: '#aea99f',
      earOuterR2: '#9c978d',
      cheekL: '#ffffff',
      cheekL2: '#f4f2ec',
      cheekR: '#eae7df',
      cheekR2: '#dfdcd2',
      shadow: INK,
      shadowOpacity: 0.13,
    },
  },
  'origami-night': {
    ground: '#1d253e',
    palette: {
      foreheadL: '#dce7fa',
      foreheadR: '#c5d5f2',
      foreheadLoL: '#cfe0f7',
      foreheadLoR: '#b4c7ea',
      earInnerL: '#b3c6e8',
      earInnerR: '#9bb2dc',
      earOuterL: '#ffffff',
      earOuterL2: '#eef4fd',
      earOuterR: '#ecf2fd',
      earOuterR2: '#dce6f9',
      cheekL: '#ffffff',
      cheekL2: '#f2f6fe',
      cheekR: '#e4ecfa',
      cheekR2: '#d5e1f5',
      shadow: '#080c18',
      shadowOpacity: 0.3,
    },
  },
  'origami-sage': {
    ground: '#eaf4ee',
    palette: {
      foreheadL: '#3aae72',
      foreheadR: '#2e9e64',
      foreheadLoL: '#32a368',
      foreheadLoR: '#258b56',
      earInnerL: '#4fb880',
      earInnerR: '#3ca76f',
      earOuterL: '#bbe5ce',
      earOuterL2: '#aadfc2',
      earOuterR: '#a5d9bc',
      earOuterR2: '#92d0ae',
      cheekL: '#ffffff',
      cheekL2: '#f4fbf7',
      cheekR: '#e6f4ec',
      cheekR2: '#d8ecdf',
      shadow: '#0e4227',
      shadowOpacity: 0.11,
    },
  },
  'origami-indigo': {
    ground: '#eef0ff',
    palette: {
      foreheadL: '#626eea',
      foreheadR: '#4f5be6',
      foreheadLoL: '#5662e6',
      foreheadLoR: '#424dd4',
      earInnerL: '#737eef',
      earInnerR: '#5f6be8',
      earOuterL: '#c5cbfa',
      earOuterL2: '#b8bff8',
      earOuterR: '#b0b8f5',
      earOuterR2: '#a1aaf3',
      cheekL: '#ffffff',
      cheekL2: '#f5f6ff',
      cheekR: '#e8ebff',
      cheekR2: '#dce0fc',
      shadow: '#171e66',
      shadowOpacity: 0.11,
    },
  },
  'origami-rose': {
    ground: '#fdeef2',
    palette: {
      foreheadL: '#f0598a',
      foreheadR: '#e8457a',
      foreheadLoL: '#e94b7e',
      foreheadLoR: '#d4366a',
      earInnerL: '#f06a96',
      earInnerR: '#e85686',
      earOuterL: '#f8bdd0',
      earOuterL2: '#f7b0c7',
      earOuterR: '#f2a6bf',
      earOuterR2: '#f098b5',
      cheekL: '#ffffff',
      cheekL2: '#fff5f8',
      cheekR: '#fce6ed',
      cheekR2: '#f7d7e1',
      shadow: '#5c112b',
      shadowOpacity: 0.11,
    },
  },
}

// Four app icons of a fox curled into its tail, designed by @yepyeel. They are painted, not drawn
// from paths, so each is a full-bleed picture that the tile's shape cuts out.
export const CURLED_APP_ICONS = ['curled-warm', 'curled-night', 'curled-snow', 'curled-ink']

export const APP_ICON_VARIANTS = [
  'kettu',
  ...Object.keys(PLAIN_APP_ICONS),
  ...Object.keys(ORIGAMI_APP_ICONS),
  ...CURLED_APP_ICONS,
]

const round3 = (v) => +v.toFixed(3)

function foxGlyphFor(framing, fox, shade) {
  const full = foxSvg(framing)
  const open = full.indexOf('<g transform=')
  const outer = full.slice(open, full.indexOf('>', open) + 1)
  const [inset, scale, tx, ty] = outer
    .match(/[\d.]+/g)
    .slice(1)
    .map(Number)
  const dx = +full.match(/<g id="fox" transform="translate\(([-\d.]+) 0\)">/)[1]
  const parts = /id="(?:ear-left|ear-right|forehead|cheek-left|cheek-right)" d="([^"]+)"/g
  const numbers = [...full.matchAll(parts)].flatMap((m) => m[1].match(/-?[\d.]+/g).map(Number))
  const xs = numbers.filter((_, i) => i % 2 === 0)
  const ys = numbers.filter((_, i) => i % 2 === 1)
  const width = (Math.max(...xs) - Math.min(...xs)) * scale
  const cx = inset + ((Math.min(...xs) + Math.max(...xs)) / 2 + dx - tx) * scale
  const cy = inset + ((Math.min(...ys) + Math.max(...ys)) / 2 - ty) * scale
  return glyphSvg('tray', { size: round3(width), color: fox, ground: shade }).replace(
    '<svg ',
    `<svg x="${round3(cx - width / 2)}" y="${round3(cy - width / 2)}" `,
  )
}

function sheetsBody(framing, tone) {
  const full = foxSvg(framing)
  const open = full.indexOf('<g transform=')
  const outer = full.slice(open, full.indexOf('>', open) + 1)
  const defs = full.slice(full.indexOf('<defs>'), full.indexOf('</defs>'))
  const sheets = full.slice(open + outer.length, full.indexOf('<g id="fox"'))
  if (!tone) return `${defs}</defs>${outer}${sheets}</g>`
  const [slope, ...intercepts] = tone
  const funcs = ['R', 'G', 'B']
    .map((c, i) => `<feFunc${c} type="linear" slope="${slope}" intercept="${intercepts[i]}"/>`)
    .join('')
  const filter = `<filter id="tone" color-interpolation-filters="sRGB"><feColorMatrix type="saturate" values="0"/><feComponentTransfer>${funcs}</feComponentTransfer></filter>`
  return `${defs}${filter}</defs>${outer.replace('<g ', '<g filter="url(#tone)" ')}${sheets}</g>`
}

/** One of the five plain app icons on the 1024 px canvas, in the `tile` or `square` framing. */
export function plainFoxSvg(variant, framing = 'tile') {
  const spec = PLAIN_APP_ICONS[variant]
  if (!spec) throw new Error(`Unknown plain app icon variant: ${variant}`)
  const full = foxSvg(framing)
  const open = full.indexOf('<g transform=')
  const outer = full.slice(open, full.indexOf('>', open) + 1)
  let glyph = foxGlyphFor(framing, spec.fox, spec.shade)
  let body
  if (!spec.tone) {
    const badgePath = full.match(/<path id="badge" d="[^"]+"\/>/)[0]
    body = `<defs>${badgePath}</defs>${outer}<use xlink:href="#badge" fill="${spec.ground}"/></g>${glyph}`
  } else {
    // Avoid duplicating the fox gradients already present in the tile's <defs>.
    const glyphDefs = glyph.slice(glyph.indexOf('<defs>') + 6, glyph.indexOf('<filter id="shade"'))
    glyph = glyph.replace(glyphDefs, '')
    body = sheetsBody(framing, spec.tone) + glyph
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${CANVAS}" height="${CANVAS}" viewBox="0 0 ${CANVAS} ${CANVAS}">${body}</svg>\n`
}

/** One of the nine origami app icons on the 1024 px canvas, in the `tile` or `square` framing. */
export function origamiFoxSvg(variant, framing = 'tile') {
  const spec = ORIGAMI_APP_ICONS[variant]
  if (!spec) throw new Error(`Unknown origami app icon variant: ${variant}`)
  if (!['tile', 'square'].includes(framing)) throw new Error(`Unknown framing: ${framing}`)
  const tile = framing === 'tile'
  const inset = tile ? TILE_INSET : 0
  const scale = (CANVAS - 2 * inset) / TILE.size
  const clipId = `origamiBadgeClip-${variant}`
  const badgePath = `<path id="badge" d="${badge(tile)}"/>`
  const sheets = spec.sheets
    ? `<polygon points="0,0 100,0 100,22 0,34" fill="${spec.sheets[0]}" opacity="0.48"/>` +
      `<polygon points="0,78 100,66 100,100 0,100" fill="${spec.sheets[1]}" opacity="0.48"/>`
    : ''
  const shadow =
    `<g opacity="${spec.palette.shadowOpacity}" transform="translate(0 1.45)">` +
    ORIGAMI_FOX_POLYS.map(
      (poly) => `<polygon points="${poly.pts}" fill="${spec.palette.shadow}"/>`,
    ).join('') +
    '</g>'
  const facets = ORIGAMI_FOX_POLYS.map((poly) => {
    const color = spec.palette[poly.tone]
    return `<polygon points="${poly.pts}" fill="${color}" stroke="${color}" stroke-width="0.38" stroke-linejoin="round"/>`
  }).join('')
  const unitScale = round3(TILE.size / 100)
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${CANVAS}" height="${CANVAS}" viewBox="0 0 ${CANVAS} ${CANVAS}">\n` +
    `<defs>${badgePath}<clipPath id="${clipId}"><use xlink:href="#badge"/></clipPath></defs>\n` +
    `<g transform="translate(${inset} ${inset}) scale(${+scale.toFixed(6)}) translate(${-TILE.x} ${-TILE.y})">\n` +
    `<g clip-path="url(#${clipId})">\n` +
    `<g transform="translate(${TILE.x} ${TILE.y}) scale(${unitScale})">\n` +
    `<rect width="100" height="100" fill="${spec.ground}"/>${sheets}\n` +
    `${shadow}\n` +
    `${facets}\n` +
    '</g>\n</g>\n</g>\n</svg>\n'
  )
}

/** One of the four curled fox app icons on the 1024 px canvas, in the `tile` or `square` framing. */
export function curledFoxSvg(variant, framing = 'tile') {
  if (!CURLED_APP_ICONS.includes(variant)) throw new Error(`Unknown curled app icon: ${variant}`)
  if (!['tile', 'square'].includes(framing)) throw new Error(`Unknown framing: ${framing}`)
  const tile = framing === 'tile'
  const inset = tile ? TILE_INSET : 0
  const scale = (CANVAS - 2 * inset) / TILE.size
  const picture = readFileSync(new URL(`curled/${variant}.webp`, import.meta.url)).toString(
    'base64',
  )
  const clipId = `curledBadgeClip-${variant}`
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${CANVAS}" height="${CANVAS}" viewBox="0 0 ${CANVAS} ${CANVAS}">\n` +
    `<defs><clipPath id="${clipId}"><path d="${badge(tile)}"/></clipPath></defs>\n` +
    `<g transform="translate(${inset} ${inset}) scale(${+scale.toFixed(6)}) translate(${-TILE.x} ${-TILE.y})">\n` +
    `<g clip-path="url(#${clipId})">\n` +
    `<image x="${TILE.x}" y="${TILE.y}" width="${TILE.size}" height="${TILE.size}" xlink:href="data:image/webp;base64,${picture}"/>\n` +
    '</g>\n</g>\n</svg>\n'
  )
}

/** Any of the selectable app icons (`kettu`, plain, origami, or curled) on the 1024 px canvas. */
export function appIconSvg(variant = 'kettu', framing = 'tile') {
  if (variant === 'kettu') return foxSvg(framing)
  if (Object.hasOwn(ORIGAMI_APP_ICONS, variant)) return origamiFoxSvg(variant, framing)
  if (CURLED_APP_ICONS.includes(variant)) return curledFoxSvg(variant, framing)
  return plainFoxSvg(variant, framing)
}

// The square around the fox in the drawing's coordinates, for the mark.
const MARK = { x: 300, y: 303, size: 648 }

// Off its tile the fox's cream cheek edges, ear tips and chin fade into a white ground, leaving only
// the round forehead. The mark's chin ends in peach, and a soft peach band runs just inside its outer
// outline: the fox's alpha less an eroded, blurred copy, so the seams between its parts stay as drawn.
// Moving that copy toward the light thins the band at the upper left and fills it at the lower right.
const WEDGE_END = '<stop offset=".93" stop-color="#FDE4C6"/><stop offset="1" stop-color="#FEEDDC"/>'
const MARK_WEDGE_END =
  '<stop offset=".93" stop-color="#FCC9A0"/><stop offset="1" stop-color="#FBBE92"/>'
const MARK_EDGE = `
  <filter id="markEdge" x="-10%" y="-10%" width="120%" height="120%" color-interpolation-filters="sRGB">
    <feMorphology in="SourceAlpha" operator="erode" radius="13" result="eroded"/>
    <feOffset in="eroded" dx="-6" dy="-6" result="lit"/>
    <feGaussianBlur in="lit" stdDeviation="8" result="core"/>
    <feComposite in="SourceAlpha" in2="core" operator="out" result="band"/>
    <feFlood flood-color="#F39256" flood-opacity=".62"/>
    <feComposite in2="band" operator="in" result="shade"/>
    <feMerge><feMergeNode in="SourceGraphic"/><feMergeNode in="shade"/></feMerge>
  </filter>`

/**
 * The icon's fox alone, in the icon's colors: no tile, no sheets and none of the shadow it casts on
 * them, cropped to a square around it, for places that set it beside text, on light or dark grounds.
 */
export function foxMarkSvg() {
  const { x, y, size } = MARK
  if (!FOX_DEFS.includes(WEDGE_END)) throw new Error('The chin gradient changed; update the mark')
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${size}" height="${size}" viewBox="${x} ${y} ${size} ${size}">\n` +
    `<defs>${FOX_DEFS.replace(WEDGE_END, MARK_WEDGE_END)}${MARK_EDGE}</defs>\n` +
    `<g filter="url(#markEdge)"><g id="fox" transform="translate(${FOX_DX} 0)">${FOX}</g></g>\n</svg>\n`
  )
}

// The flat fox's three fox-orange tones for each ground: the forehead strongest, the ears between,
// the cheeks and the ears' insides lightest, the right-hand parts a step darker as the light comes
// from the upper left. The dark ground's set is a step lighter, so every part holds on white and on
// dark gray.
const FLAT_TONES = {
  light: {
    ear: '#F98A44',
    earRight: '#F27434',
    inner: '#FDC29C',
    innerRight: '#FAB38A',
    forehead: '#F2581B',
    cheek: '#FDD9BF',
    cheekRight: '#FBCDAE',
  },
  dark: {
    ear: '#FF9452',
    earRight: '#FF7F3E',
    inner: '#FFD2B2',
    innerRight: '#FFC29E',
    forehead: '#FF6A2B',
    cheek: '#FFE6D2',
    cheekRight: '#FFDAC0',
  },
}

export const FLAT_GROUNDS = ['light', 'dark']

/**
 * The mark drawn flat, without its gradients and light, in the tones for a `light` or `dark`
 * ground, on the mark's square, for the brand's files.
 */
export function foxFlatSvg(ground = 'light') {
  const tones = FLAT_TONES[ground]
  if (!tones) throw new Error(`Unknown ground: ${ground}`)
  const { x, y, size } = MARK
  const parts = [
    [SHAPES['ear-left'], tones.ear],
    [EAR_INNER.left, tones.inner],
    [SHAPES['ear-right'], tones.earRight],
    [EAR_INNER.right, tones.innerRight],
    [SHAPES.forehead, tones.forehead],
    [SHAPES['cheek-left'], tones.cheek],
    [SHAPES['cheek-right'], tones.cheekRight],
  ]
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="${x} ${y} ${size} ${size}">\n` +
    `<g transform="translate(${FOX_DX} 0)">\n` +
    parts.map(([d, fill]) => `<path d="${d}" fill="${fill}"/>\n`).join('') +
    '</g>\n</svg>\n'
  )
}

// The glyph: the icon's fox without its shadow, in one color whose opacity follows the drawing's
// luminance, so the parts stay apart by their shading; the trays use trayGlyphSvg below instead.
// The opacity is lifted a little so the cheeks and ear tips come out solid.
const GLYPH_SHADE = { slope: 1.25, intercept: -0.05 }
// On a light ground the curve is inverted, so the drawing's brightest parts are the faintest ink and
// the fox keeps its light, instead of the murky negative the dark ground's curve gives in black.
const GLYPH_INK_SHADE = { slope: -0.95, intercept: 1.38 }
// The menu bar's canvas in points, with the fox 16 pt wide and centred; a tray's square is cut
// from it to the fox's width, while Linux's tray PNGs expand the canvas for transparent padding.
export const GLYPH_CANVAS = 18
const GLYPH_WIDTH = 16
const LINUX_TRAY_CANVAS = 20

/**
 * `menubar`, the 18 pt canvas of a macOS template image; `tray`, the fox filling a square;
 * `linux-tray`, a padded 20 pt canvas for Linux tray PNGs.
 */
export const GLYPH_FRAMINGS = ['menubar', 'tray', 'linux-tray']

/** The glyph as SVG text, `size` px wide, in `color`, shaded for a `dark` or `light` ground. */
export function glyphSvg(framing = 'menubar', { size, color = '#000', ground = 'dark' } = {}) {
  if (!GLYPH_FRAMINGS.includes(framing)) throw new Error(`Unknown framing: ${framing}`)
  if (!['dark', 'light'].includes(ground)) throw new Error(`Unknown ground: ${ground}`)
  const { slope, intercept } = ground === 'light' ? GLYPH_INK_SHADE : GLYPH_SHADE
  // The paths hold only x, y pairs; their control points bound the symmetric fox.
  const numbers = Object.values(SHAPES).flatMap((d) => d.match(/-?[\d.]+/g).map(Number))
  const xs = numbers.filter((_, i) => i % 2 === 0)
  const ys = numbers.filter((_, i) => i % 2 === 1)
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
  const scale = GLYPH_WIDTH / (x1 - x0)
  const c = GLYPH_CANVAS / 2
  const transform = `translate(${c} ${c}) scale(${+scale.toFixed(6)}) translate(${-(x0 + x1) / 2} ${-(y0 + y1) / 2})`
  // The mask reads luminance, so the shade is white at the opacity the luminance gives.
  const shade =
    '<filter id="shade" color-interpolation-filters="sRGB"><feColorMatrix type="luminanceToAlpha"/>' +
    `<feComponentTransfer><feFuncA type="linear" slope="${slope}" intercept="${intercept}"/></feComponentTransfer>` +
    '<feComposite in2="SourceAlpha" operator="in" result="opacity"/>' +
    '<feFlood flood-color="#fff"/><feComposite in2="opacity" operator="in"/></filter>'
  const side =
    framing === 'tray' ? GLYPH_WIDTH : framing === 'linux-tray' ? LINUX_TRAY_CANVAS : GLYPH_CANVAS
  const m = (GLYPH_CANVAS - side) / 2
  const px = size ?? side
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${px}" height="${px}" viewBox="${m} ${m} ${side} ${side}">` +
    `<defs>${FOX_DEFS}${shade}</defs>` +
    `<mask id="glyph" maskUnits="userSpaceOnUse" x="0" y="0" width="${GLYPH_CANVAS}" height="${GLYPH_CANVAS}">` +
    `<g transform="${transform}" filter="url(#shade)">${FOX}</g></mask>` +
    `<rect width="${GLYPH_CANVAS}" height="${GLYPH_CANVAS}" fill="${color}" mask="url(#glyph)"/></svg>\n`
  )
}

// The tray's glyph: the same parts, each at one flat opacity, so every edge is a hard one and the
// parts stay apart at 16 to 48 px, where the drawing's gradients read as blur. One map serves every
// ground: a macOS template image is tinted for each menu bar, and Windows and Linux take it in black
// or white.
const TRAY_LEVELS = { forehead: 1, ear: 0.85, inner: 0.55, cheek: 0.62 }
// The menu bar's fox is as wide as its canvas, the size of the system's own icons beside it.
const MENU_BAR_FOX_WIDTH = 18

// Flat three-tone brand orange fox tuned for crisp 16–48 px tray/menu bar legibility on any bar.
const TRAY_BRAND_COLORS = {
  earLeft: '#FF863E',
  innerLeft: '#FFD4B4',
  earRight: '#F5722C',
  innerRight: '#FFC49C',
  forehead: '#FA5615',
  cheekLeft: '#FFF0E2',
  cheekRight: '#FFE0C7',
}

function trayGlyphGeometry(framing, size) {
  if (!GLYPH_FRAMINGS.includes(framing)) throw new Error(`Unknown framing: ${framing}`)
  const numbers = Object.values(SHAPES).flatMap((d) => d.match(/-?[\d.]+/g).map(Number))
  const xs = numbers.filter((_, i) => i % 2 === 0)
  const ys = numbers.filter((_, i) => i % 2 === 1)
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
  const side =
    framing === 'tray' ? GLYPH_WIDTH : framing === 'linux-tray' ? LINUX_TRAY_CANVAS : GLYPH_CANVAS
  const m = (GLYPH_CANVAS - side) / 2
  const px = size ?? side
  const width = framing === 'menubar' ? MENU_BAR_FOX_WIDTH : GLYPH_WIDTH
  const scale = width / (x1 - x0)
  const c = GLYPH_CANVAS / 2
  // Device pixels per canvas unit; the offsets move the fox's top left onto the pixel grid.
  const unit = px / side
  const top = (c - ((y1 - y0) * scale) / 2 - m) * unit
  const left = (c - width / 2 - m) * unit
  const dx = (Math.round(left) - left) / unit
  const dy = (Math.round(top) - top) / unit
  const transform = `translate(${+(c + dx).toFixed(6)} ${+(c + dy).toFixed(6)}) scale(${+scale.toFixed(6)}) translate(${-(x0 + x1) / 2} ${-(y0 + y1) / 2})`
  return { side, m, px, transform }
}

/**
 * The tray's glyph as SVG text, `size` px wide (the framing's side by default) in `color`, its top
 * and left edges on whole pixels at that size.
 */
export function trayGlyphSvg(framing = 'menubar', { size, color = '#000' } = {}) {
  const { side, m, px, transform } = trayGlyphGeometry(framing, size)
  // Opaque grays in a luminance mask, so a part drawn over another replaces it there.
  const gray = (level) => {
    const v = Math.round(level * 255)
    return `rgb(${v},${v},${v})`
  }
  const parts = [
    [SHAPES['ear-left'], TRAY_LEVELS.ear],
    [EAR_INNER.left, TRAY_LEVELS.inner],
    [SHAPES['ear-right'], TRAY_LEVELS.ear],
    [EAR_INNER.right, TRAY_LEVELS.inner],
    [SHAPES.forehead, TRAY_LEVELS.forehead],
    [SHAPES['cheek-left'], TRAY_LEVELS.cheek],
    [SHAPES['cheek-right'], TRAY_LEVELS.cheek],
  ]
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="${m} ${m} ${side} ${side}">` +
    `<mask id="glyph" maskUnits="userSpaceOnUse" x="${m}" y="${m}" width="${side}" height="${side}">` +
    `<g transform="${transform}">${parts.map(([d, level]) => `<path d="${d}" fill="${gray(level)}"/>`).join('')}</g></mask>` +
    `<rect x="${m}" y="${m}" width="${side}" height="${side}" fill="${color}" mask="url(#glyph)"/></svg>\n`
  )
}

/**
 * Flat three-tone brand orange tray fox, pixel-aligned on the same grid as `trayGlyphSvg`, for
 * high-contrast rendering on light, dark, colored accent and translucent bars.
 */
export function trayBrandGlyphSvg(framing = 'menubar', { size } = {}) {
  const { side, m, px, transform } = trayGlyphGeometry(framing, size)
  const parts = [
    [SHAPES['ear-left'], TRAY_BRAND_COLORS.earLeft],
    [EAR_INNER.left, TRAY_BRAND_COLORS.innerLeft],
    [SHAPES['ear-right'], TRAY_BRAND_COLORS.earRight],
    [EAR_INNER.right, TRAY_BRAND_COLORS.innerRight],
    [SHAPES.forehead, TRAY_BRAND_COLORS.forehead],
    [SHAPES['cheek-left'], TRAY_BRAND_COLORS.cheekLeft],
    [SHAPES['cheek-right'], TRAY_BRAND_COLORS.cheekRight],
  ]
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="${m} ${m} ${side} ${side}">` +
    `<g transform="${transform}">${parts.map(([d, fill]) => `<path d="${d}" fill="${fill}"/>`).join('')}</g></svg>\n`
  )
}
