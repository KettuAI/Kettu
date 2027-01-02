// Conservative classifier for whether a user message in a workflow step session asks the agent
// to stop. False negatives only change copy (both `stopped` and `talking` offer the same actions),
// whereas false positives would misread a normal instruction as a stop, so we err on `talking`.

import type { HeldByUser } from './workflow'

const OUTER_PUNCT =
  /^[\s.,!?;:~`"'()[\]{}<>，。！？；：、～…·“”‘’「」『』（）【】《》—-]+|[\s.,!?;:~`"'()[\]{}<>，。！？；：、～…·“”‘’「」『』（）【】《》—-]+$/gu

const CLAUSE_SPLIT = /[,，、;；。!！.]+/u

const NEGATED_STOP =
  /(?:\b(?:don'?t|do\s+not|never|not\s+to)\s+(?:stop|cancel|abort|halt|quit|kill)\b|(?:别|不要|不用|不必|不能|不可|切勿|勿)(?:把[^，。！？,.\n]{0,12})?(?:再)?(?:停|取消|中止|终止|中断|关闭|关掉|关了|结束))/iu

const ZH_PREFIX =
  '(?:(?:好(?:的|了)?|行(?:了)?|嗯|喂|诶|哎|麻烦|请|你|给我|帮我|我说|我让你|叫你|让你|可以|先|暂且|就|快|快点|赶紧|马上|立刻|立即|现在|直接)[\\s,，、]*){0,3}'
const ZH_TARGET =
  '(?:(?:这(?:一?步|个(?:步骤|任务|工作流|流程|复查|审查|检查)?)|当前(?:步骤|任务|工作流|复查|审查)?|整个(?:工作流|任务|流程)|工作流|步骤|任务|流程|复查|审查)\\s*)'
const ZH_STOP_VERB =
  '(?:停止|停下来|停下|停一下|停一停|停一会|停会儿|停掉|停手|停住|停了|停{2,}|停|暂停一下|暂停|打住|住手|中止|终止|中断|取消|关闭|关掉|关了|结束)'
const ZH_DONT_DO =
  '(?:别|不要|不用|不必|不再|不)(?:再)?(?:做|干|弄|搞|跑|执行|继续|推进|查|复查|审查|处理)了?'
const ZH_GIVE_UP =
  '(?:算了|罢了|够了|行了够了|到此为止|就到这里|就到这|到这吧|到此结束|结束吧|结束了|弃用|放弃(?:吧|了)?)'
const ZH_SUFFIX = '(?:吧|啦|呀|啊|了|噢|哦|哈|呗)*'

const ZH_STOP_BODY = `${ZH_PREFIX}(?:(?:把?${ZH_TARGET}?${ZH_STOP_VERB}|${ZH_STOP_VERB}${ZH_TARGET})|${ZH_TARGET}?${ZH_DONT_DO}|${ZH_GIVE_UP})${ZH_SUFFIX}`
const ZH_STOP_CLAUSE = new RegExp(`^${ZH_STOP_BODY}$`, 'u')

const ZH_REASON_BODY =
  '(?:' +
  '(?:这(?:个|样)?|现在|感觉)?(?:太|有点|好|真|实在太?)(?:复杂|麻烦|慢|久|长|多|重|乱|离谱|夸张|绕|啰嗦|冗余|费劲|没必要|无聊|没意义|不对|错了)(?:了|啦|呀|啊)?|' +
  '(?:我)?(?:不需要|不用|不必|不想要|不想(?:再)?(?:做|干|跑|继续|弄)|没必要|用不到|用不上|不合适|不对|搞错|弄错|走偏|跑偏|方向错|理解错|不是这个|不是我要的|超出范围|偏题|我自己来|我手动处理|后面我自己来|没事|没关系)(?:这(?:个|样|些)?(?:工作流|步骤|任务|方案|功能|东西)?)?(?:了|啦|吧|呀|啊)?|' +
  '我(?:先|来|自己)?(?:看看|看一下|看一眼|检查一下|确认一下)' +
  ')'
const ZH_REASON_CLAUSE = new RegExp(`^${ZH_REASON_BODY}$`, 'u')
const ZH_REASON_THEN_STOP = new RegExp(`^${ZH_REASON_BODY}\\s*${ZH_STOP_BODY}$`, 'u')
const ZH_STOP_THEN_REASON = new RegExp(`^${ZH_STOP_BODY}\\s+${ZH_REASON_BODY}$`, 'u')

const EN_PREFIX =
  '(?:(?:please|pls|plz|ok|okay|hey|hi|actually|just|wait|hold\\s+on|i\\s+said)[,\\s]+){0,2}'
const STOP_PREFIX = new RegExp(`^(?:${ZH_PREFIX}|${EN_PREFIX})$`, 'iu')
const EN_TARGET =
  '(?:it|this|that|now|here|doing\\s+(?:this|that|it)|(?:the|this)\\s+(?:step|task|workflow|run|review|check|build|process|job)|everything|all)'
const EN_KILL_TARGET = '(?:it|this|that|(?:the|this)\\s+(?:step|task|workflow|run|review|job))'
const EN_CORE = `(?:stop(?:\\s+stop)+|(?:stop|cancel|abort|halt|quit)(?:\\s+${EN_TARGET})?|kill\\s+${EN_KILL_TARGET}|never\\s*mind|nvm|forget\\s+(?:it|this|that)|call\\s+it\\s+off|drop\\s+(?:it|this|that)|leave\\s+it(?:\\s+alone)?|that'?s\\s+(?:enough|all|it)|enough|end\\s+(?:it|this|(?:the|this)\\s+(?:step|task|workflow|review)))`
const EN_SUFFIX = '(?:[,\\s]+(?:please|pls|plz|now|for\\s+now|thanks|thank\\s+you))?'

const EN_STOP_CLAUSE = new RegExp(`^${EN_PREFIX}${EN_CORE}${EN_SUFFIX}$`, 'i')

const EN_REASON_CLAUSE = new RegExp(
  "^(?:(?:this|it|that)(?:'s|\\s+is)?\\s+)?(?:way\\s+)?(?:" +
    'too\\s+(?:complicated|complex|much|slow|long|big|heavy|messy|noisy|broad|risky)|' +
    'overkill|unnecessary|not\\s+needed|not\\s+necessary|no\\s+need|' +
    'not\\s+what\\s+i\\s+(?:wanted|meant|asked)|' +
    'wrong\\s+(?:direction|approach|file|repo|branch)|' +
    "my\\s+bad|false\\s+alarm|i'?ll\\s+(?:do|handle)\\s+it\\s+myself|" +
    'please|pls|plz|thanks|thank\\s+you' +
    ')$',
  'i',
)

const MAX_STOP_CHARS = 48
const PRECEDING_OBJECTION = new RegExp(
  '^(?:等等|等一下|等一等|等一会|等会儿|稍等|错了|(?:这(?:个|样)?(?:方案)?)?不对|不对不对|' +
    '太复杂了吧|看不懂|算了算了|no|nope|oh|oops|wrong|' +
    "(?:this|that|it)(?:'s|\\s+is)\\s+wrong)$",
  'iu',
)

function isStopPrecedingClause(clause: string): boolean {
  return (
    isReasonOrComplaintClause(clause) ||
    ZH_REASON_THEN_STOP.test(clause) ||
    ZH_STOP_THEN_REASON.test(clause) ||
    STOP_PREFIX.test(`${clause} `) ||
    PRECEDING_OBJECTION.test(clause)
  )
}

function normalizeClause(clause: string): string {
  return clause.replace(OUTER_PUNCT, '').replace(/\s+/g, ' ').trim()
}

function isSingleStopClause(clause: string): boolean {
  const cleaned = normalizeClause(clause)
  if (!cleaned || cleaned.length > MAX_STOP_CHARS) return false
  if (NEGATED_STOP.test(cleaned)) return false
  return ZH_STOP_CLAUSE.test(cleaned) || EN_STOP_CLAUSE.test(cleaned)
}

function isReasonOrComplaintClause(clause: string): boolean {
  const cleaned = normalizeClause(clause)
  if (!cleaned || cleaned.length > MAX_STOP_CHARS) return false
  if (NEGATED_STOP.test(cleaned)) return false
  return (
    ZH_STOP_CLAUSE.test(cleaned) ||
    EN_STOP_CLAUSE.test(cleaned) ||
    ZH_REASON_CLAUSE.test(cleaned) ||
    EN_REASON_CLAUSE.test(cleaned)
  )
}

/**
 * Returns true when `text` is a short, unambiguous request to stop (such as "停止", "太复杂了，停止",
 * "太复杂了停止", "停止，太复杂了", "stop", "kill it", or "too complicated. Stop."), rejecting
 * questions, negations ("不要停", "don't stop"), and follow-up instructions ("停止，改成先看测试",
 * "算了，用第一种方案吧").
 */
export function isStopIntent(text: string | null | undefined): boolean {
  if (typeof text !== 'string') return false
  const raw = text.trim()
  if (!raw || raw.length > MAX_STOP_CHARS || /[\r\n?？]/.test(raw)) return false
  if (NEGATED_STOP.test(raw)) return false
  if (isSingleStopClause(raw)) return true
  const cleaned = normalizeClause(raw)
  if (ZH_REASON_THEN_STOP.test(cleaned) || ZH_STOP_THEN_REASON.test(cleaned)) return true
  const parts = raw
    .split(CLAUSE_SPLIT)
    .map((part) => normalizeClause(part))
    .filter(Boolean)
  if (parts.length < 2 || parts.length > 3) return false
  if (isSingleStopClause(parts[parts.length - 1]!)) {
    return parts.every(isStopPrecedingClause)
  }
  return isSingleStopClause(parts[0]!) && parts.slice(1).every(isReasonOrComplaintClause)
}

/** Classifies a user message in a step session as `'stopped'` or `'talking'`. */
export function heldByUserForText(text: string | null | undefined): HeldByUser {
  return isStopIntent(text) ? 'stopped' : 'talking'
}
