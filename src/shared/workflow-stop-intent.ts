// Conservative classifier for whether a user message in a workflow step session asks the agent
// to stop. False negatives only change copy (both `stopped` and `talking` offer the same actions),
// whereas false positives would misread a normal instruction as a stop, so we err on `talking`.

import type { HeldByUser } from './workflow'

const OUTER_PUNCT =
  /^[\s.,!?;:~`"'()[\]{}<>，。！？；：、～…·“”‘’「」『』（）【】《》—-]+|[\s.,!?;:~`"'()[\]{}<>，。！？；：、～…·“”‘’「」『』（）【】《》—-]+$/gu

const NEGATED_STOP =
  /(?:\b(?:don'?t|do\s+not|never|not\s+to)\s+(?:stop|cancel|abort|halt|quit)\b|(?:别|不要|不用|不必|不能|不可|切勿|勿)停|(?:别|不要|不用|不必|不能|不可)取消)/iu

const ZH_PREFIX =
  '(?:(?:好(?:的|了)?|行(?:了)?|嗯|喂|诶|哎|麻烦|请|先|暂且|就|快|赶紧|马上|立刻|现在|直接|帮我)[\\s,，、]*){0,2}'
const ZH_TARGET =
  '(?:(?:这(?:一?步|个(?:步骤|任务|工作流|流程)?)|当前(?:步骤|任务|工作流)|工作流|步骤|任务)\\s*)'
const ZH_STOP_VERB =
  '(?:停止|停下来|停下|停一下|停一停|停一会|停会儿|停手|停住|停了|停|暂停一下|暂停|打住|住手|中止|终止|中断|取消)'
const ZH_DONT_DO = '(?:别|不要|不用|不必|不再|不)(?:再)?(?:做|干|弄|跑|执行|继续|推进)了?'
const ZH_GIVE_UP =
  '(?:算了|罢了|到此为止|就到这里|就到这|到这吧|到此结束|结束吧|结束了|弃用|放弃(?:吧|了)?)'
const ZH_SUFFIX = '(?:吧|啦|呀|啊|了|噢|哦|哈|呗)*'

const ZH_STOP_CLAUSE = new RegExp(
  `^${ZH_PREFIX}(?:(?:${ZH_TARGET}?${ZH_STOP_VERB}|${ZH_STOP_VERB}${ZH_TARGET})|${ZH_TARGET}?${ZH_DONT_DO}|${ZH_GIVE_UP})${ZH_SUFFIX}$`,
  'u',
)

const EN_PREFIX = '(?:(?:please|pls|plz|ok|okay|hey|hi|actually|just|wait|hold\\s+on)[,\\s]+){0,2}'
const EN_TARGET =
  '(?:it|this|that|now|here|doing\\s+(?:this|that|it)|(?:the|this)\\s+(?:step|task|workflow|run)|everything|all)'
const EN_CORE = `(?:(?:stop|cancel|abort|halt|quit)(?:\\s+${EN_TARGET})?|never\\s*mind|nvm|forget\\s+(?:it|this|that)|call\\s+it\\s+off|drop\\s+(?:it|this|that)|leave\\s+it(?:\\s+alone)?|that'?s\\s+(?:enough|all|it)|end\\s+(?:it|this|(?:the|this)\\s+(?:step|task|workflow)))`
const EN_SUFFIX = '(?:[,\\s]+(?:please|pls|plz|now|for\\s+now|thanks|thank\\s+you))?'

const EN_STOP_CLAUSE = new RegExp(`^${EN_PREFIX}${EN_CORE}${EN_SUFFIX}$`, 'i')

const MAX_STOP_CHARS = 48

function isSingleStopClause(clause: string): boolean {
  const cleaned = clause.replace(OUTER_PUNCT, '').replace(/\s+/g, ' ').trim()
  if (!cleaned || cleaned.length > MAX_STOP_CHARS) return false
  if (NEGATED_STOP.test(cleaned)) return false
  return ZH_STOP_CLAUSE.test(cleaned) || EN_STOP_CLAUSE.test(cleaned)
}

/**
 * Returns true only when `text` is a short, unambiguous request to stop (such as "停止", "别做了",
 * "stop", or "never mind"), rejecting questions, negations ("不要停", "don't stop"), and normal
 * instructions that merely mention stopping ("把停止按钮改成蓝色").
 */
export function isStopIntent(text: string | null | undefined): boolean {
  if (typeof text !== 'string') return false
  const raw = text.trim()
  if (!raw || raw.length > MAX_STOP_CHARS || /[\r\n?？]/.test(raw)) return false
  if (NEGATED_STOP.test(raw)) return false
  if (isSingleStopClause(raw)) return true
  const parts = raw
    .split(/[,，、;；]+/u)
    .map((part) => part.trim())
    .filter(Boolean)
  return parts.length === 2 && parts.every(isSingleStopClause)
}

/** Classifies a user message in a step session as `'stopped'` or `'talking'`. */
export function heldByUserForText(text: string | null | undefined): HeldByUser {
  return isStopIntent(text) ? 'stopped' : 'talking'
}
