// Conservative fallback for bare block-level TeX paragraphs emitted without `$$` or `\[...\]`
// delimiters. Only standalone paragraphs separated by blank lines that satisfy strong multi-signal
// TeX heuristics and pass caller-provided KaTeX validation are wrapped as `$$` blocks; anything
// ambiguous, prose-like, protected, or rejected by KaTeX stays verbatim raw text.

import { closesFence, openingFence } from './markdown-code-fence'

/** Maximum paragraph length eligible for bare-TeX heuristics and KaTeX validation. */
const MAX_CANDIDATE_CHARS = 8_000

const DOLLAR_BLOCK_OPEN = /^ {0,3}\$\$/
const DOLLAR_BLOCK_CLOSE = /\$\$[ \t]*$/
const LIST_ITEM_LINE = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/
const BLOCKQUOTE_LINE = /^ {0,3}>/
const ATX_HEADING_LINE = /^ {0,3}#{1,6}(?:[ \t]|$)/
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/
const THEMATIC_BREAK_LINE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/
const LINK_REF_DEF_LINE = /^ {0,3}\[[^\]]+\]:/
const TABLE_SEPARATOR_LINE = /^ {0,3}\|?[ \t]*:?-{1,}:?[ \t]*(?:\|[ \t]*:?-{1,}:?[ \t]*)+\|?[ \t]*$/
const HTML_COMMENT_OPEN = /^ {0,3}<!--/
const HTML_RAW_BLOCK_OPEN = /^ {0,3}<(pre|script|style)(?=[\s>]|$)/i
const HTML_START_LINE = /^ {0,3}(?:<!--|<!\[CDATA\[|<\?|<\/?[A-Za-z][A-Za-z0-9-]*(?:[\s/>]|$))/

// Unescaped `$`, `\(` / `\)`, or `\[` / `\]` (odd number of preceding backslashes).
// Paired `\\` before `[` (such as `\\[4pt]` inside `aligned`) has an even count and is allowed.
const UNESCAPED_DOLLAR_RE = /(?:^|[^\\])(?:\\\\)*\$/
const UNESCAPED_BRACKET_MATH_RE = /(?:^|[^\\])(?:\\\\)*\\[[\]()]/

const URL_SCHEME_RE = /\b(?:https?|file|ftp|mailto):\/\//i
// Windows drive path (e.g. `C:\Users\...`), excluding lowercase math mappings like `f:\mathbb{R}`.
const WINDOWS_DRIVE_PATH_RE =
  /(?:^|[\s"'([{,;:=])(?:[A-Z]:\\|[a-z]:\\(?!(?:mathbb|mathcal|mathfrak|mathscr|mathbf|mathrm)\{))/
const UNC_PATH_RE = /(?:^|[\s"'([{,;:=])\\\\[A-Za-z0-9._-]+\\[A-Za-z0-9._$-]/
const MARKDOWN_LINK_RE = /\[[^\]\n]+\]\([^)\n]+\)/
const MARKDOWN_STRONG_RE = /\*\*|__/
const CODE_OPERATOR_RE = /===|!==|=>|::|->/
const JSON_PAIR_RE = /"[^"\n]+"\s*:/
const HTML_TAG_RE =
  /<!--|<\/[A-Za-z][A-Za-z0-9-]*\s*>|<(?:div|span|p|pre|code|table|tr|td|th|thead|tbody|ul|ol|li|br|hr|img|a|svg|script|style|details|summary|section|article|header|footer|h[1-6])\b[^>]*>/i

const CJK_OR_FULLWIDTH_RE =
  /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}|[\u2018-\u201F\u3001\u3002\u3008-\u3011\u3014-\u301B\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65]/u

const PROSE_LABEL_PREFIX_RE = /(?:^|\n)[ \t]*[A-Z][a-z]{2,}[ \t]*:/
const SENTENCE_PERIOD_WORD_RE = /\b[A-Za-z]{3,}\.(?:\s|$)/
const TRAILING_QUESTION_RE = /\?[ \t]*$/
const CONSECUTIVE_BARE_WORDS_RE = /\b[A-Za-z]{3,}[ \t]+[A-Za-z]{3,}\b/
const SNAKE_CASE_IDENT_RE = /[A-Za-z]{2,}_[A-Za-z]{2,}/
const CAMEL_CASE_IDENT_RE = /[a-z]{2,}[A-Z][a-z]/
const BARE_WORD_RE = /(?<![A-Za-z])[A-Za-z]{2,}(?![A-Za-z])/g
const COMMAND_RE = /\\([A-Za-z]+)/g
const ENV_TOKEN_RE = /\\(begin|end)\s*\{([A-Za-z*]+)\}/g

const RELATION_RE =
  /(?:^|[^\\])(?:\\\\)*(?:[=<>]|\\(?:leq|le|geq|ge|neq|ne|approx|equiv|cong|sim|simeq|propto|ll|gg|subset|supset|subseteq|supseteq|subsetneq|supsetneq|in|notin|ni|perp|parallel|vdash|models|asymp|doteq|triangleq|coloneqq|eqqcolon|to|gets|rightarrow|leftarrow|leftrightarrow|Rightarrow|Leftarrow|Leftrightarrow|longrightarrow|longleftarrow|longleftrightarrow|Longrightarrow|Longleftarrow|Longleftrightarrow|mapsto|longmapsto|implies|impliedby|iff)\b)/
const SUB_SUP_RE =
  /(?:_(?:\{[^{}\n]+\}|[A-Za-z0-9*'](?![A-Za-z])|\\[A-Za-z]+)|\^(?:\{[^{}\n]+\}|[A-Za-z0-9*']|\\[A-Za-z]+))/
const BRACED_MATH_ARG_RE =
  /\\(?:frac|dfrac|tfrac|cfrac|sqrt|binom|dbinom|tbinom|mathbb|mathcal|mathfrak|mathscr|mathbf|boldsymbol|bm|mathrm|mathit|mathsf|mathtt|operatorname\*?|hat|widehat|tilde|widetilde|bar|overline|underline|vec|overrightarrow|overleftarrow|dot|ddot|dddot|overbrace|underbrace|overset|underset|stackrel|boxed|cancel|bcancel|xcancel|substack)\s*(?:\[[^\]\n]*\]\s*)?\{/
const ARITH_OR_ALIGN_RE =
  /[+\-*/,&]|\\\\|\\(?:cdot|times|div|pm|mp|circ|oplus|otimes|cup|cap|wedge|vee|mid|qquad|quad)\b/

/** KaTeX display math environments allowed in bare block TeX. */
const MATH_ENVIRONMENTS = new Set([
  'aligned',
  'alignedat',
  'align',
  'align*',
  'alignat',
  'alignat*',
  'gathered',
  'gather',
  'gather*',
  'equation',
  'equation*',
  'split',
  'cases',
  'dcases',
  'rcases',
  'drcases',
  'matrix',
  'pmatrix',
  'bmatrix',
  'Bmatrix',
  'vmatrix',
  'Vmatrix',
  'smallmatrix',
  'array',
  'subarray',
  'CD',
])

/** Environments that take a mandatory trailing braced spec (e.g. `\begin{array}{cc}`). */
const ENV_WITH_EXTRA_ARG = new Set(['array', 'alignedat', 'alignat', 'alignat*', 'subarray'])

/** Document-level, macro-definition, or untrusted LaTeX commands that disqualify bare TeX. */
const DISALLOWED_LATEX_COMMANDS = new Set([
  'documentclass',
  'usepackage',
  'newcommand',
  'renewcommand',
  'providecommand',
  'DeclareMathOperator',
  'def',
  'gdef',
  'edef',
  'xdef',
  'let',
  'futurelet',
  'section',
  'subsection',
  'subsubsection',
  'chapter',
  'paragraph',
  'subparagraph',
  'title',
  'author',
  'date',
  'maketitle',
  'tableofcontents',
  'footnote',
  'cite',
  'citep',
  'citet',
  'ref',
  'eqref',
  'pageref',
  'label',
  'include',
  'input',
  'bibliography',
  'bibliographystyle',
  'item',
  'caption',
  'centering',
  'emph',
  'par',
  'noindent',
  'newpage',
  'clearpage',
  'vspace',
  'href',
  'url',
  'includegraphics',
  'htmlClass',
  'htmlId',
  'htmlStyle',
  'htmlData',
])

/** Commands whose braced argument holds text/labels rather than top-level prose. */
const TEXT_ARG_COMMANDS = new Set([
  'text',
  'textrm',
  'textbf',
  'textit',
  'textsf',
  'texttt',
  'textnormal',
  'mbox',
  'hbox',
  'operatorname',
  'mathrm',
  'mathbf',
  'mathsf',
  'mathtt',
  'mathit',
  'mathcal',
  'mathbb',
  'mathfrak',
  'mathscr',
  'tag',
  'color',
  'textcolor',
])

/** High-weight structural math commands that strongly identify a TeX formula. */
const STRUCTURAL_MATH_COMMANDS = new Set([
  'frac',
  'dfrac',
  'tfrac',
  'cfrac',
  'sqrt',
  'binom',
  'dbinom',
  'tbinom',
  'choose',
  'sum',
  'prod',
  'coprod',
  'int',
  'iint',
  'iiint',
  'oint',
  'oiint',
  'bigcup',
  'bigcap',
  'bigsqcup',
  'bigvee',
  'bigwedge',
  'bigoplus',
  'bigotimes',
  'bigodot',
  'biguplus',
  'lim',
  'limsup',
  'liminf',
  'overbrace',
  'underbrace',
  'overset',
  'underset',
  'stackrel',
  'boxed',
  'substack',
])

/** Recognized TeX math commands (excluding ambiguous C/regex escape sequences like `\n`, `\d`). */
const MATH_COMMANDS = new Set([
  ...STRUCTURAL_MATH_COMMANDS,
  'sup',
  'inf',
  'argmax',
  'argmin',
  'max',
  'min',
  'det',
  'dim',
  'ker',
  'gcd',
  'Pr',
  'left',
  'right',
  'bigl',
  'bigr',
  'Bigl',
  'Bigr',
  'biggl',
  'biggr',
  'Biggl',
  'Biggr',
  'langle',
  'rangle',
  'lfloor',
  'rfloor',
  'lceil',
  'rceil',
  'lvert',
  'rvert',
  'lVert',
  'rVert',
  'vert',
  'Vert',
  'mid',
  'hat',
  'widehat',
  'tilde',
  'widetilde',
  'bar',
  'overline',
  'underline',
  'vec',
  'overrightarrow',
  'overleftarrow',
  'dot',
  'ddot',
  'dddot',
  'acute',
  'grave',
  'breve',
  'check',
  'cancel',
  'bcancel',
  'xcancel',
  'not',
  'phantom',
  'vphantom',
  'hphantom',
  'mathbb',
  'mathcal',
  'mathfrak',
  'mathscr',
  'mathbf',
  'boldsymbol',
  'bm',
  'mathrm',
  'mathit',
  'mathsf',
  'mathtt',
  'operatorname',
  'displaystyle',
  'textstyle',
  'scriptstyle',
  'limits',
  'nolimits',
  'qquad',
  'quad',
  'enspace',
  'thickspace',
  'medspace',
  'thinspace',
  'negthinspace',
  'hspace',
  'notag',
  'nonumber',
  'tag',
  'leq',
  'le',
  'geq',
  'ge',
  'neq',
  'ne',
  'approx',
  'equiv',
  'cong',
  'sim',
  'simeq',
  'propto',
  'll',
  'gg',
  'subset',
  'supset',
  'subseteq',
  'supseteq',
  'subsetneq',
  'supsetneq',
  'in',
  'notin',
  'ni',
  'perp',
  'parallel',
  'vdash',
  'models',
  'asymp',
  'doteq',
  'triangleq',
  'coloneqq',
  'eqqcolon',
  'to',
  'gets',
  'rightarrow',
  'leftarrow',
  'leftrightarrow',
  'Rightarrow',
  'Leftarrow',
  'Leftrightarrow',
  'longrightarrow',
  'longleftarrow',
  'longleftrightarrow',
  'Longrightarrow',
  'Longleftarrow',
  'Longleftrightarrow',
  'mapsto',
  'longmapsto',
  'implies',
  'impliedby',
  'iff',
  'uparrow',
  'downarrow',
  'updownarrow',
  'nearrow',
  'searrow',
  'swarrow',
  'nwarrow',
  'cdot',
  'cdots',
  'ldots',
  'vdots',
  'ddots',
  'dots',
  'times',
  'div',
  'pm',
  'mp',
  'circ',
  'bullet',
  'star',
  'ast',
  'oplus',
  'ominus',
  'otimes',
  'oslash',
  'odot',
  'cup',
  'cap',
  'setminus',
  'smallsetminus',
  'vee',
  'wedge',
  'lor',
  'land',
  'lnot',
  'neg',
  'forall',
  'exists',
  'nexists',
  'emptyset',
  'varnothing',
  'infty',
  'partial',
  'nabla',
  'triangle',
  'angle',
  'measuredangle',
  'sphericalangle',
  'degree',
  'prime',
  'hbar',
  'ell',
  'wp',
  'Re',
  'Im',
  'aleph',
  'beth',
  'therefore',
  'because',
  'surd',
  'top',
  'bot',
  'flat',
  'natural',
  'sharp',
  'dagger',
  'ddagger',
  'wr',
  'diamond',
  'bigcirc',
  'triangleleft',
  'triangleright',
  'alpha',
  'beta',
  'gamma',
  'delta',
  'epsilon',
  'varepsilon',
  'zeta',
  'eta',
  'theta',
  'vartheta',
  'iota',
  'kappa',
  'varkappa',
  'lambda',
  'mu',
  'nu',
  'xi',
  'pi',
  'varpi',
  'rho',
  'varrho',
  'sigma',
  'varsigma',
  'tau',
  'upsilon',
  'phi',
  'varphi',
  'chi',
  'psi',
  'omega',
  'Gamma',
  'Delta',
  'Theta',
  'Lambda',
  'Xi',
  'Pi',
  'Sigma',
  'Upsilon',
  'Phi',
  'Psi',
  'Omega',
  'sin',
  'cos',
  'tan',
  'cot',
  'sec',
  'csc',
  'arcsin',
  'arccos',
  'arctan',
  'sinh',
  'cosh',
  'tanh',
  'coth',
  'log',
  'ln',
  'lg',
  'exp',
  'arg',
  'deg',
  'hom',
  'bmod',
  'pmod',
  'pod',
])

/** Bare math tokens (differentials, standard operators) not counted as natural-language prose. */
const ALLOWED_BARE_MATH_WORDS = new Set([
  'sin',
  'cos',
  'tan',
  'cot',
  'sec',
  'csc',
  'sinh',
  'cosh',
  'tanh',
  'arcsin',
  'arccos',
  'arctan',
  'log',
  'ln',
  'lg',
  'exp',
  'lim',
  'limsup',
  'liminf',
  'min',
  'max',
  'argmin',
  'argmax',
  'sup',
  'inf',
  'det',
  'dim',
  'ker',
  'deg',
  'gcd',
  'lcm',
  'mod',
  'arg',
  'sgn',
  'tr',
  'diag',
  'rank',
  'span',
  'Re',
  'Im',
  'Pr',
  'Var',
  'Cov',
  'Corr',
  'dx',
  'dy',
  'dz',
  'dt',
  'du',
  'dv',
  'dr',
  'ds',
  'dw',
  'dV',
  'dS',
  'dA',
  'dL',
  'dp',
  'dq',
])

/** Unmistakable English prose words that must not appear bare outside `\text{...}` / subscripts. */
const PROSE_STOPWORDS = new Set([
  'the',
  'this',
  'that',
  'these',
  'those',
  'is',
  'are',
  'was',
  'were',
  'been',
  'being',
  'have',
  'has',
  'had',
  'can',
  'could',
  'will',
  'would',
  'should',
  'shall',
  'may',
  'might',
  'must',
  'use',
  'using',
  'used',
  'write',
  'writing',
  'written',
  'note',
  'example',
  'here',
  'where',
  'when',
  'while',
  'which',
  'what',
  'who',
  'how',
  'why',
  'with',
  'without',
  'from',
  'into',
  'onto',
  'about',
  'after',
  'before',
  'between',
  'through',
  'during',
  'under',
  'over',
  'then',
  'than',
  'there',
  'their',
  'they',
  'them',
  'you',
  'your',
  'our',
  'not',
  'but',
  'and',
  'or',
  'in',
  'of',
  'to',
  'for',
  'because',
  'since',
  'therefore',
  'thus',
  'hence',
  'however',
  'represents',
  'renders',
  'means',
  'shows',
  'gives',
  'equals',
  'contains',
  'returns',
  'takes',
  'makes',
  'sets',
  'check',
  'please',
  'latex',
  'tex',
  'katex',
  'mathjax',
  'markdown',
  'tutorial',
  'tutorials',
  'formula',
  'formulas',
  'equation',
  'equations',
  'const',
  'var',
  'let',
  'function',
  'return',
  'import',
  'export',
  'class',
  'struct',
  'enum',
  'interface',
  'type',
  'public',
  'private',
  'static',
  'async',
  'await',
  'true',
  'false',
  'null',
  'undefined',
  'print',
  'printf',
  'echo',
  'grep',
  'sed',
  'awk',
  'curl',
  'sudo',
  'chmod',
  'mkdir',
])

type HtmlBlockKind = 'comment' | 'pre' | 'script' | 'style'

function indentOf(line: string): number {
  let width = 0
  for (const char of line) {
    if (char === ' ') width += 1
    else if (char === '\t') width += 4 - (width % 4)
    else break
  }
  return width
}

function opensDollarBlock(body: string): boolean {
  const open = DOLLAR_BLOCK_OPEN.exec(body)
  if (!open) return false
  // Single-line `$$...$$` opens and closes on the same line.
  return !body.slice(open[0].length).includes('$$')
}

function closesDollarBlock(body: string): boolean {
  return DOLLAR_BLOCK_CLOSE.test(body)
}

function opensHtmlBlock(body: string): HtmlBlockKind | null {
  if (HTML_COMMENT_OPEN.test(body)) {
    return body.includes('-->') ? null : 'comment'
  }
  const match = HTML_RAW_BLOCK_OPEN.exec(body)
  if (!match) return null
  const tag = match[1]!.toLowerCase() as 'pre' | 'script' | 'style'
  return new RegExp(`</${tag}\\s*>`, 'i').test(body) ? null : tag
}

function closesHtmlBlock(body: string, kind: HtmlBlockKind): boolean {
  if (kind === 'comment') return body.includes('-->')
  return new RegExp(`</${kind}\\s*>`, 'i').test(body)
}

/** Skips a single balanced `{...}` group starting at `start`, returning the index after `}` or -1. */
function skipBalancedBraces(text: string, start: number): number {
  if (text[start] !== '{') return -1
  let depth = 0
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) return i + 1
    }
  }
  return -1
}

/**
 * Strips TeX commands, braced text/font command bodies, environment wrappers, and simple
 * alphanumeric subscript/superscript groups so the remaining text can be inspected for bare prose.
 */
function stripTexForProseCheck(tex: string): string {
  let out = ''
  let i = 0
  while (i < tex.length) {
    const ch = tex[i]!
    if (ch === '\\') {
      let j = i + 1
      while (j < tex.length && /[A-Za-z]/.test(tex[j]!)) j += 1
      if (j === i + 1) {
        out += ' '
        i += Math.min(2, tex.length - i)
        continue
      }
      const cmd = tex.slice(i + 1, j)
      out += ' '
      i = j
      if ((cmd === 'operatorname' || cmd === 'tag') && tex[i] === '*') i += 1
      if (cmd === 'begin' || cmd === 'end') {
        while (i < tex.length && (tex[i] === ' ' || tex[i] === '\t')) i += 1
        const closeEnv = skipBalancedBraces(tex, i)
        if (closeEnv !== -1) {
          const envName = tex.slice(i + 1, closeEnv - 1).trim()
          i = closeEnv
          if (cmd === 'begin' && ENV_WITH_EXTRA_ARG.has(envName)) {
            while (i < tex.length && (tex[i] === ' ' || tex[i] === '\t')) i += 1
            const closeExtra = skipBalancedBraces(tex, i)
            if (closeExtra !== -1) i = closeExtra
          }
        }
        continue
      }
      if (TEXT_ARG_COMMANDS.has(cmd)) {
        while (i < tex.length && (tex[i] === ' ' || tex[i] === '\t')) i += 1
        const closeArg = skipBalancedBraces(tex, i)
        if (closeArg !== -1) i = closeArg
      }
      continue
    }
    if ((ch === '_' || ch === '^') && tex[i + 1] === '{') {
      const closeGroup = skipBalancedBraces(tex, i + 1)
      if (closeGroup !== -1) {
        const inner = tex.slice(i + 2, closeGroup - 1)
        // Simple identifier subscripts like `V_{in}` or `x_{total}` are math labels, not prose.
        if (/^[A-Za-z0-9,+-]+$/.test(inner)) {
          out += ' '
          i = closeGroup
          continue
        }
      }
    }
    out += ch
    i += 1
  }
  return out
}

/**
 * Inspects `\begin{...}` and `\end{...}` tokens in `tex`:
 * - Returns `'invalid'` if any environment is outside `MATH_ENVIRONMENTS` or unbalanced.
 * - Returns `'matched'` if at least one allowed math environment is cleanly matched.
 * - Returns `'none'` if no environment commands appear.
 */
function inspectEnvironments(tex: string): 'none' | 'matched' | 'invalid' {
  const stack: string[] = []
  let matched = 0
  ENV_TOKEN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = ENV_TOKEN_RE.exec(tex)) !== null) {
    const kind = match[1]!
    const name = match[2]!
    if (!MATH_ENVIRONMENTS.has(name)) return 'invalid'
    if (kind === 'begin') {
      stack.push(name)
    } else {
      if (stack.length === 0 || stack[stack.length - 1] !== name) return 'invalid'
      stack.pop()
      matched += 1
    }
  }
  if (stack.length > 0) return 'invalid'
  return matched > 0 ? 'matched' : 'none'
}

/**
 * Returns whether a standalone Markdown paragraph satisfies high-confidence multi-signal bare-TeX
 * criteria (before KaTeX validation).
 */
export function isBareMathParagraph(paragraph: string): boolean {
  const trimmed = paragraph.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_CANDIDATE_CHARS) return false
  if (!trimmed.includes('\\')) return false

  // Reject inline code spans, existing math delimiters, URLs, paths, HTML, JSON, and Markdown syntax.
  if (trimmed.includes('`')) return false
  if (UNESCAPED_DOLLAR_RE.test(trimmed)) return false
  if (UNESCAPED_BRACKET_MATH_RE.test(trimmed)) return false
  if (URL_SCHEME_RE.test(trimmed)) return false
  if (WINDOWS_DRIVE_PATH_RE.test(trimmed)) return false
  if (UNC_PATH_RE.test(trimmed)) return false
  if (MARKDOWN_LINK_RE.test(trimmed)) return false
  if (MARKDOWN_STRONG_RE.test(trimmed)) return false
  if (CODE_OPERATOR_RE.test(trimmed)) return false
  if (JSON_PAIR_RE.test(trimmed)) return false
  if (HTML_TAG_RE.test(trimmed)) return false

  const envState = inspectEnvironments(trimmed)
  if (envState === 'invalid') return false

  const rawLines = trimmed.split(/\r?\n/)
  const firstLine = rawLines[0]!
  if (
    ATX_HEADING_LINE.test(firstLine) ||
    LIST_ITEM_LINE.test(firstLine) ||
    LINK_REF_DEF_LINE.test(firstLine) ||
    HTML_START_LINE.test(firstLine)
  ) {
    return false
  }
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!
    if (BLOCKQUOTE_LINE.test(line)) return false
    if (THEMATIC_BREAK_LINE.test(line)) return false
    if (TABLE_SEPARATOR_LINE.test(line)) return false
    if (i > 0 && SETEXT_UNDERLINE.test(line)) return false
    if (i > 0 && envState === 'none' && LIST_ITEM_LINE.test(line)) return false
  }

  let mathCmdCount = 0
  let structuralCmdCount = 0
  COMMAND_RE.lastIndex = 0
  let cmdMatch: RegExpExecArray | null
  while ((cmdMatch = COMMAND_RE.exec(trimmed)) !== null) {
    const cmd = cmdMatch[1]!
    if (DISALLOWED_LATEX_COMMANDS.has(cmd)) return false
    if (MATH_COMMANDS.has(cmd)) {
      mathCmdCount += 1
      if (STRUCTURAL_MATH_COMMANDS.has(cmd)) structuralCmdCount += 1
    }
  }

  if (envState === 'none' && mathCmdCount === 0) return false

  // Inspect stripped content (outside TeX commands, text wrappers, and simple subscripts) for prose.
  const stripped = stripTexForProseCheck(trimmed)
  if (CJK_OR_FULLWIDTH_RE.test(stripped)) return false
  if (PROSE_LABEL_PREFIX_RE.test(stripped)) return false
  if (SENTENCE_PERIOD_WORD_RE.test(stripped)) return false
  if (TRAILING_QUESTION_RE.test(stripped)) return false
  if (CONSECUTIVE_BARE_WORDS_RE.test(stripped)) return false
  if (SNAKE_CASE_IDENT_RE.test(stripped)) return false
  if (CAMEL_CASE_IDENT_RE.test(stripped)) return false

  let longBareWords = 0
  BARE_WORD_RE.lastIndex = 0
  let wordMatch: RegExpExecArray | null
  while ((wordMatch = BARE_WORD_RE.exec(stripped)) !== null) {
    const word = wordMatch[0]!
    if (ALLOWED_BARE_MATH_WORDS.has(word)) continue
    if (PROSE_STOPWORDS.has(word.toLowerCase())) return false
    if (word.length >= 4) {
      longBareWords += 1
      if (longBareWords >= 3) return false
    }
  }

  const hasRelation = RELATION_RE.test(trimmed)
  const hasSubSup = SUB_SUP_RE.test(trimmed)
  const hasBracedMathArg = BRACED_MATH_ARG_RE.test(trimmed)
  const hasArithOrAlign = ARITH_OR_ALIGN_RE.test(trimmed)

  if (envState === 'matched') {
    return hasRelation || hasSubSup || hasArithOrAlign || mathCmdCount > 0
  }

  // Require multiple independent math signals: never trigger from a single bare command or backslash.
  if (mathCmdCount >= 2 && (hasRelation || hasSubSup || hasBracedMathArg)) return true
  if (
    structuralCmdCount >= 1 &&
    (hasBracedMathArg || hasSubSup) &&
    (hasRelation || hasArithOrAlign)
  ) {
    return true
  }
  if (mathCmdCount >= 1 && hasRelation && hasSubSup) return true
  return false
}

/** Incremental scan state for bare TeX block formulas up to the last settled paragraph boundary. */
export interface BareMathState {
  input: string
  live: boolean
  output: string
  /** True once a backslash has appeared and the scanner tracks blocks across chunks. */
  active: boolean
  /** True when a high-confidence bare-TeX paragraph matched while no KaTeX validator was loaded. */
  needsValidator: boolean
  /** Validator reference used for this result; a change forces a full rescan. */
  validate: ((tex: string) => boolean) | undefined
  settledInput: string
  settledOutput: string
  fence: string | null
  inDollarBlock: boolean
  htmlBlock: HtmlBlockKind | null
  inList: boolean
  blankBefore: boolean
}

function wrapDisplayMath(paragraphText: string): string {
  const trailing = paragraphText.endsWith('\r\n')
    ? '\r\n'
    : paragraphText.endsWith('\n')
      ? '\n'
      : ''
  const body = trailing ? paragraphText.slice(0, -trailing.length) : paragraphText
  return `$$\n${body}\n$$${trailing}`
}

function scanBareMath(
  tail: string,
  live: boolean,
  initialFence: string | null,
  initialInDollarBlock: boolean,
  initialHtmlBlock: HtmlBlockKind | null,
  initialInList: boolean,
  initialBlankBefore: boolean,
  validate?: (tex: string) => boolean,
): {
  tailOut: string
  needsValidator: boolean
  settledEnd: number
  settledTailOut: string
  settledFence: string | null
  settledInDollarBlock: boolean
  settledHtmlBlock: HtmlBlockKind | null
  settledInList: boolean
  settledBlankBefore: boolean
} {
  const lines = tail.split(/(?<=\n)/)
  let tailOut = ''
  let needsValidator = false
  let fence = initialFence
  let inDollarBlock = initialInDollarBlock
  let htmlBlock = initialHtmlBlock
  let inList = initialInList
  let blankBefore = initialBlankBefore
  let consumed = 0
  let canSettle = true
  let settledEnd = 0
  let settledTailOut = ''
  let settledFence = initialFence
  let settledInDollarBlock = initialInDollarBlock
  let settledHtmlBlock = initialHtmlBlock
  let settledInList = initialInList
  let settledBlankBefore = initialBlankBefore

  const settle = () => {
    settledEnd = consumed
    settledTailOut = tailOut
    settledFence = fence
    settledInDollarBlock = inDollarBlock
    settledHtmlBlock = htmlBlock
    settledInList = inList
    settledBlankBefore = blankBefore
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const body = line.replace(/\r?\n$/, '')

    if (fence !== null) {
      tailOut += line
      consumed += line.length
      if (closesFence(body, fence)) {
        fence = null
        blankBefore = false
      }
      if (canSettle && line.endsWith('\n')) settle()
      continue
    }

    if (inDollarBlock) {
      tailOut += line
      consumed += line.length
      if (closesDollarBlock(body)) {
        inDollarBlock = false
        blankBefore = false
      }
      if (canSettle && line.endsWith('\n')) settle()
      continue
    }

    if (htmlBlock !== null) {
      tailOut += line
      consumed += line.length
      if (closesHtmlBlock(body, htmlBlock)) {
        htmlBlock = null
        blankBefore = false
      }
      if (canSettle && line.endsWith('\n')) settle()
      continue
    }

    if (body.trim() === '') {
      tailOut += line
      consumed += line.length
      if (line.endsWith('\n')) {
        blankBefore = true
        if (canSettle) settle()
      } else {
        // Trailing whitespace without a newline may still receive characters on the next chunk.
        canSettle = false
      }
      continue
    }

    const fenceOpen = openingFence(body)
    if (fenceOpen !== null) {
      fence = fenceOpen
      if (indentOf(body) === 0 && blankBefore) inList = false
      blankBefore = false
      tailOut += line
      consumed += line.length
      if (canSettle && line.endsWith('\n')) settle()
      continue
    }

    if (opensDollarBlock(body)) {
      inDollarBlock = true
      if (indentOf(body) === 0 && blankBefore) inList = false
      blankBefore = false
      tailOut += line
      consumed += line.length
      if (canSettle && line.endsWith('\n')) settle()
      continue
    }

    const htmlOpen = opensHtmlBlock(body)
    if (htmlOpen !== null) {
      htmlBlock = htmlOpen
      if (indentOf(body) === 0 && blankBefore) inList = false
      blankBefore = false
      tailOut += line
      consumed += line.length
      if (canSettle && line.endsWith('\n')) settle()
      continue
    }

    const wasBlankBefore = blankBefore
    const firstIndent = indentOf(body)
    if (LIST_ITEM_LINE.test(body)) inList = true
    else if (firstIndent === 0 && wasBlankBefore) inList = false

    // Lines immediately following a fence/block without a blank line are not standalone paragraphs.
    if (!wasBlankBefore) {
      blankBefore = false
      tailOut += line
      consumed += line.length
      if (canSettle && line.endsWith('\n')) settle()
      continue
    }

    // Collect consecutive non-blank lines belonging to this block, stopping before any fence or HTML block.
    let end = i
    while (end + 1 < lines.length) {
      const nextBody = lines[end + 1]!.replace(/\r?\n$/, '')
      if (
        nextBody.trim() === '' ||
        openingFence(nextBody) !== null ||
        opensDollarBlock(nextBody) ||
        opensHtmlBlock(nextBody) !== null
      ) {
        break
      }
      end += 1
    }

    let rawParagraph = ''
    for (let j = i; j <= end; j++) rawParagraph += lines[j]!

    const nextLine = end + 1 < lines.length ? lines[end + 1]! : null
    const nextIsCompleteBlank =
      nextLine !== null && nextLine.replace(/\r?\n$/, '').trim() === '' && nextLine.endsWith('\n')
    const atEofOrTrailingWhitespace =
      nextLine === null ||
      (end + 1 === lines.length - 1 && nextLine.replace(/\r?\n$/, '').trim() === '')

    const indentedCode = firstIndent >= 4 || (inList && firstIndent >= 2)
    const closedForConversion = nextIsCompleteBlank || (!live && atEofOrTrailingWhitespace)

    let converted = false
    if (!indentedCode && closedForConversion && isBareMathParagraph(rawParagraph)) {
      const candidateTex = rawParagraph.trim()
      if (validate) {
        let valid: boolean
        try {
          valid = validate(candidateTex)
        } catch {
          valid = false
        }
        if (valid) {
          tailOut += wrapDisplayMath(rawParagraph)
          converted = true
        }
      } else {
        needsValidator = true
        canSettle = false
      }
    }

    if (!converted) {
      tailOut += rawParagraph
    }

    consumed += rawParagraph.length
    i = end
    blankBefore = false

    // Only settle a paragraph once a complete blank line follows it; trailing EOF paragraphs may
    // still receive additional text or flip from live to settled.
    if (canSettle && nextIsCompleteBlank) {
      settle()
    } else if (!nextIsCompleteBlank) {
      canSettle = false
    }
  }

  return {
    tailOut,
    needsValidator,
    settledEnd,
    settledTailOut,
    settledFence,
    settledInDollarBlock,
    settledHtmlBlock,
    settledInList,
    settledBlankBefore,
  }
}

/**
 * Incremental version of `fenceBareMath`: reuses the settled prefix from `previous` while
 * `markdown` only grows, scanning only the unsettled tail on each streaming frame.
 */
export function fenceBareMathIncremental(
  markdown: string,
  live: boolean,
  previous?: BareMathState,
  trustedAppend = false,
  validate?: (tex: string) => boolean,
): BareMathState {
  if (
    previous &&
    previous.input === markdown &&
    previous.live === live &&
    previous.validate === validate
  ) {
    return previous
  }

  if (
    previous &&
    !previous.active &&
    previous.validate === validate &&
    markdown.length >= previous.input.length &&
    (trustedAppend || markdown.startsWith(previous.input))
  ) {
    if (markdown.indexOf('\\', previous.input.length) === -1) {
      return {
        input: markdown,
        live,
        output: markdown,
        active: false,
        needsValidator: false,
        validate,
        settledInput: '',
        settledOutput: '',
        fence: null,
        inDollarBlock: false,
        htmlBlock: null,
        inList: false,
        blankBefore: true,
      }
    }
  }

  if (
    previous &&
    previous.active &&
    previous.validate === validate &&
    previous.settledInput.length > 0 &&
    markdown.length >= previous.settledInput.length &&
    (trustedAppend || markdown.startsWith(previous.settledInput))
  ) {
    const baseOffset = previous.settledInput.length
    const tail = markdown.slice(baseOffset)
    const scanned = scanBareMath(
      tail,
      live,
      previous.fence,
      previous.inDollarBlock,
      previous.htmlBlock,
      previous.inList,
      previous.blankBefore,
      validate,
    )
    const output = previous.settledOutput + scanned.tailOut
    if (!live) {
      return {
        input: markdown,
        live,
        output,
        active: true,
        needsValidator: scanned.needsValidator,
        validate,
        settledInput: '',
        settledOutput: '',
        fence: null,
        inDollarBlock: false,
        htmlBlock: null,
        inList: false,
        blankBefore: true,
      }
    }
    const settledInput =
      scanned.settledEnd > 0
        ? markdown.slice(0, baseOffset + scanned.settledEnd)
        : previous.settledInput
    const settledOutput =
      scanned.settledEnd > 0
        ? previous.settledOutput + scanned.settledTailOut
        : previous.settledOutput
    return {
      input: markdown,
      live,
      output,
      active: true,
      needsValidator: scanned.needsValidator,
      validate,
      settledInput,
      settledOutput,
      fence: scanned.settledEnd > 0 ? scanned.settledFence : previous.fence,
      inDollarBlock: scanned.settledEnd > 0 ? scanned.settledInDollarBlock : previous.inDollarBlock,
      htmlBlock: scanned.settledEnd > 0 ? scanned.settledHtmlBlock : previous.htmlBlock,
      inList: scanned.settledEnd > 0 ? scanned.settledInList : previous.inList,
      blankBefore: scanned.settledEnd > 0 ? scanned.settledBlankBefore : previous.blankBefore,
    }
  }

  if (!markdown.includes('\\')) {
    return {
      input: markdown,
      live,
      output: markdown,
      active: false,
      needsValidator: false,
      validate,
      settledInput: '',
      settledOutput: '',
      fence: null,
      inDollarBlock: false,
      htmlBlock: null,
      inList: false,
      blankBefore: true,
    }
  }

  const scanned = scanBareMath(markdown, live, null, false, null, false, true, validate)
  return {
    input: markdown,
    live,
    output: scanned.tailOut,
    active: true,
    needsValidator: scanned.needsValidator,
    validate,
    settledInput: live && scanned.settledEnd > 0 ? markdown.slice(0, scanned.settledEnd) : '',
    settledOutput: live && scanned.settledEnd > 0 ? scanned.settledTailOut : '',
    fence: live && scanned.settledEnd > 0 ? scanned.settledFence : null,
    inDollarBlock: live && scanned.settledEnd > 0 ? scanned.settledInDollarBlock : false,
    htmlBlock: live && scanned.settledEnd > 0 ? scanned.settledHtmlBlock : null,
    inList: live && scanned.settledEnd > 0 ? scanned.settledInList : false,
    blankBefore: live && scanned.settledEnd > 0 ? scanned.settledBlankBefore : true,
  }
}

/**
 * Wraps standalone bare TeX block paragraphs as `$$...$$` when they pass high-confidence
 * heuristics and KaTeX validation (`validate`). Leaves all protected, delimited, ambiguous,
 * streaming-unclosed, or invalid paragraphs verbatim.
 */
export function fenceBareMath(
  markdown: string,
  live: boolean,
  validate?: (tex: string) => boolean,
): string {
  return fenceBareMathIncremental(markdown, live, undefined, false, validate).output
}
