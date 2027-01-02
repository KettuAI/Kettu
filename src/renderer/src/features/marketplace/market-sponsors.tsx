import { Add01Icon, ArrowRight01Icon, ArrowRight02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import apikeyFanIcon from '@renderer/assets/providers/apikey-fan.svg'
import flymuxIcon from '@renderer/assets/providers/flymux.svg'
import hualongIcon from '@renderer/assets/providers/hualong.svg'
import lcayunIcon from '@renderer/assets/providers/lcayun.svg'
import modelgoLockupBlack from '@renderer/assets/providers/modelgo-lockup-black.svg'
import modelgoLockupWhite from '@renderer/assets/providers/modelgo-lockup-white.svg'
import zhenapiIcon from '@renderer/assets/providers/zhenapi.svg'
import { Icon } from '@renderer/components/affect/app-shell'
import { openExternalUrl, PARTNER_APPLY_URL } from '@renderer/features/settings/providers/helpers'

export const MARKET_MODELGO_URL = 'https://www.kettu.sh/go/modelgo/market-desktop'

export const MARKET_LCAYUN_URL = 'https://www.kettu.sh/go/lcayun/market-desktop'

export const MARKET_HUALONG_URL = 'https://www.kettu.sh/go/hualong-ai/market-desktop'

export const MARKET_FLYMUX_URL = 'https://www.kettu.sh/go/flymux/market-desktop'

export const MARKET_APIKEY_FAN_URL = 'https://www.kettu.sh/go/apikey-fan/market-desktop'

export const MARKET_ZHENAPI_URL = 'https://www.kettu.sh/go/zhenapi/market-desktop'

const PLACEHOLDER_SLOTS = [6] as const

/** Featured sponsors shown at the top of the Marketplace discover home page. */
export function MarketSponsors() {
  const { i18n } = useTranslation('marketplace')
  const zh = i18n.language.toLowerCase().startsWith('zh')

  return (
    <section
      className="mkt-sp"
      aria-label={zh ? '合作伙伴与赞助' : 'Marketplace partners and sponsors'}
    >
      <button
        type="button"
        className="mkt-sp-banner"
        onClick={() => openExternalUrl(MARKET_MODELGO_URL)}
        aria-label={
          zh
            ? '赞助：ModelGo，一个 API 接入 GPT、Claude、Gemini、DeepSeek，注册即享 DeepSeek V4.1 Flash 1214 5 折，首充最高赠 $25'
            : 'Sponsored: ModelGo — One API for GPT, Claude, Gemini & DeepSeek. 50% off DeepSeek V4.1 Flash 1214 on signup, up to $25 first top-up bonus.'
        }
      >
        <span className="mkt-sp-banner__brand">
          <img
            className="mkt-sp-banner__logo mkt-sp-banner__logo--light"
            src={modelgoLockupBlack}
            alt="ModelGo"
            draggable={false}
          />
          <img
            className="mkt-sp-banner__logo mkt-sp-banner__logo--dark"
            src={modelgoLockupWhite}
            alt="ModelGo"
            draggable={false}
          />
          <span className="mkt-sp-banner__ad">{zh ? '赞助' : 'Sponsor'}</span>
        </span>

        <span className="mkt-sp-banner__copy">
          <span className="mkt-sp-banner__title">
            {zh ? '一个 API 接入 ' : 'One API for '}
            <span className="mkt-sp-banner__models">
              GPT<span className="mkt-sp-banner__sep"> · </span>Claude
              <span className="mkt-sp-banner__sep"> · </span>Gemini
              <span className="mkt-sp-banner__sep"> · </span>DeepSeek
            </span>
          </span>
          <span className="mkt-sp-banner__sub">
            {zh ? (
              <>
                <span>全球主流大模型官方直连</span>
                <span className="mkt-sp-banner__dot">·</span>
                <span>最高省 70%，可开票</span>
              </>
            ) : (
              <>
                <span>Official direct routes</span>
                <span className="mkt-sp-banner__dot">·</span>
                <span>Save up to 70% · Invoices</span>
              </>
            )}
          </span>
        </span>

        <span className="mkt-sp-banner__offers">
          <span className="mkt-sp-banner__offer mkt-sp-banner__offer--ds">
            <span>
              DeepSeek V4.1 Flash 1214
              <br />
              {zh ? '注册即享' : 'On signup'}
            </span>
            <b>{zh ? '5 折' : '50% off'}</b>
          </span>
          <span className="mkt-sp-banner__offer">
            <span>
              {zh ? (
                <>
                  首充
                  <br />
                  最高赠
                </>
              ) : (
                <>
                  First top-up
                  <br />
                  up to
                </>
              )}
            </span>
            <b>$25</b>
          </span>
        </span>

        <i className="mkt-sp-banner__art" aria-hidden="true" />

        <span className="mkt-sp-banner__go">
          {zh ? '去看看' : 'Explore'}
          <Icon icon={ArrowRight02Icon} size={14} />
        </span>
      </button>

      <div className="mkt-sp-head">
        <b>{zh ? '合作伙伴' : 'Partners'}</b>
        <small>{zh ? '赞助' : 'Sponsored'}</small>
        <button
          type="button"
          className="mkt-sp-head__link"
          onClick={() => openExternalUrl(PARTNER_APPLY_URL)}
        >
          {zh ? '成为合作伙伴' : 'Become a partner'}
        </button>
      </div>

      <div className="mkt-sp-grid">
        <button
          type="button"
          className="mkt-sp-card"
          onClick={() => openExternalUrl(MARKET_LCAYUN_URL)}
          aria-label={
            zh
              ? '莱卡云 · 云服务器 — 就近部署云端开发环境'
              : 'LCAYUN · Cloud Servers — Deploy your dev environment closer to you.'
          }
        >
          <img
            className="mkt-sp-card__ic"
            src={lcayunIcon}
            alt={zh ? '莱卡云' : 'LCAYUN'}
            draggable={false}
          />
          <span className="mkt-sp-card__body">
            <span className="mkt-sp-card__row1">
              <b>{zh ? '莱卡云 · 云服务器' : 'LCAYUN · Cloud Servers'}</b>
              <span className="mkt-sp-card__badge">{zh ? '就近部署' : 'Deploy Nearby'}</span>
            </span>
            <span className="mkt-sp-card__row2">
              <span className="mkt-sp-card__desc">
                {zh ? '就近部署云端开发环境' : 'Deploy your dev environment closer to you.'}
              </span>
              <span className="mkt-sp-card__cta">
                {zh ? '查看配置' : 'View plans'}
                <Icon icon={ArrowRight01Icon} size={12} />
              </span>
            </span>
          </span>
        </button>

        <button
          type="button"
          className="mkt-sp-card"
          onClick={() => openExternalUrl(MARKET_HUALONG_URL)}
          aria-label={
            zh ? '华龙算力 — 提供 GPT、DeepSeek 等模型' : 'HuaLongAI — GPT, DeepSeek & more'
          }
        >
          <img
            className="mkt-sp-card__ic"
            src={hualongIcon}
            alt={zh ? '华龙算力' : 'HuaLongAI'}
            draggable={false}
          />
          <span className="mkt-sp-card__body">
            <span className="mkt-sp-card__row1">
              <b>{zh ? '华龙算力' : 'HuaLongAI'}</b>
              <span className="mkt-sp-card__badge">
                {zh ? '领$2 · 可开票' : '$2 Free · Invoice'}
              </span>
            </span>
            <span className="mkt-sp-card__row2">
              <span className="mkt-sp-card__desc">
                {zh ? 'GPT、DeepSeek 等模型' : 'GPT, DeepSeek & more'}
              </span>
              <span className="mkt-sp-card__cta">
                {zh ? '去看看' : 'Explore'}
                <Icon icon={ArrowRight01Icon} size={12} />
              </span>
            </span>
          </span>
        </button>

        <button
          type="button"
          className="mkt-sp-card"
          onClick={() => openExternalUrl(MARKET_FLYMUX_URL)}
          aria-label={
            zh
              ? 'FlyMux — Claude、GPT、DeepSeek 聚合，新人送 ¥5，可开票对公'
              : 'FlyMux — Unified Claude, GPT & DeepSeek API, ¥5 credit & invoicing'
          }
        >
          <img className="mkt-sp-card__ic" src={flymuxIcon} alt="FlyMux" draggable={false} />
          <span className="mkt-sp-card__body">
            <span className="mkt-sp-card__row1">
              <b>FlyMux</b>
              <span className="mkt-sp-card__badge">
                {zh ? '送¥5 · 可开票' : '¥5 Credit · Invoice'}
              </span>
            </span>
            <span className="mkt-sp-card__row2">
              <span className="mkt-sp-card__desc">
                {zh ? 'Claude、GPT、DeepSeek 聚合' : 'Claude, GPT & DeepSeek API'}
              </span>
              <span className="mkt-sp-card__cta">
                {zh ? '去看看' : 'Explore'}
                <Icon icon={ArrowRight01Icon} size={12} />
              </span>
            </span>
          </span>
        </button>

        <button
          type="button"
          className="mkt-sp-card"
          onClick={() => openExternalUrl(MARKET_APIKEY_FAN_URL)}
          aria-label={
            zh
              ? 'APIKEY.FAN — 企业级 AI 网关，Claude、GPT、Gemini 低至 0.7 折，可开票'
              : 'APIKEY.FAN — Access Claude, GPT, and Gemini through our enterprise AI gateway, with invoicing and up to 93% off.'
          }
        >
          <img className="mkt-sp-card__ic" src={apikeyFanIcon} alt="APIKEY.FAN" draggable={false} />
          <span className="mkt-sp-card__body">
            <span className="mkt-sp-card__row1">
              <b>APIKEY.FAN</b>
              <span className="mkt-sp-card__badge">
                {zh ? '送¥1 · 可开票' : '¥1 Bonus · Invoice'}
              </span>
            </span>
            <span className="mkt-sp-card__row2">
              <span className="mkt-sp-card__desc">
                {zh ? '企业级 AI 网关，低至 0.7 折' : 'Enterprise AI gateway · Up to 93% off'}
              </span>
              <span className="mkt-sp-card__cta">
                {zh ? '去看看' : 'Explore'}
                <Icon icon={ArrowRight01Icon} size={12} />
              </span>
            </span>
          </span>
        </button>

        <button
          type="button"
          className="mkt-sp-card"
          onClick={() => openExternalUrl(MARKET_ZHENAPI_URL)}
          aria-label={
            zh
              ? '真API · ZhenAPI — 满血模型，人民币实扣，送 ¥8 体验金，可开票'
              : 'ZhenAPI — Real official models, clear pricing, ¥8 free credit & invoicing'
          }
        >
          <img
            className="mkt-sp-card__ic"
            src={zhenapiIcon}
            alt={zh ? '真API' : 'ZhenAPI'}
            draggable={false}
          />
          <span className="mkt-sp-card__body">
            <span className="mkt-sp-card__row1">
              <b>{zh ? '真API · ZhenAPI' : 'ZhenAPI'}</b>
              <span className="mkt-sp-card__badge">
                {zh ? '送¥8 · 可开票' : '¥8 Free · Invoice'}
              </span>
            </span>
            <span className="mkt-sp-card__row2">
              <span className="mkt-sp-card__desc">
                {zh ? '满血模型，人民币实扣' : 'Real official models, clear pricing'}
              </span>
              <span className="mkt-sp-card__cta">
                {zh ? '去看看' : 'Explore'}
                <Icon icon={ArrowRight01Icon} size={12} />
              </span>
            </span>
          </span>
        </button>

        {PLACEHOLDER_SLOTS.map((slot) => (
          <button
            key={slot}
            type="button"
            className="mkt-sp-empty"
            onClick={() => openExternalUrl(PARTNER_APPLY_URL)}
            aria-label={
              zh ? '虚位以待，成为市场合作伙伴' : 'Open slot — Become a marketplace partner'
            }
          >
            <span className="mkt-sp-empty__ic" aria-hidden="true">
              <Icon icon={Add01Icon} size={14} />
            </span>
            <span className="mkt-sp-empty__body">
              <b>{zh ? '虚位以待' : 'Open slot'}</b>
              <small>{zh ? '成为市场合作伙伴' : 'Become a marketplace partner'}</small>
            </span>
            <span className="mkt-sp-empty__go" aria-hidden="true">
              <Icon icon={ArrowRight01Icon} size={14} />
            </span>
          </button>
        ))}
      </div>
    </section>
  )
}
