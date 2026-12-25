// One reply for each card an agent can draw in its reply, for the cards scenario and for the render
// smoke test. Data only: no imports, so that both can load it.

export const CARD_SAMPLES: Record<string, string> = {
  stats: `Search went from 1.9 seconds to **180 ms**, and nothing else got slower.

\`\`\`ui stats
title: The first hour after the release
| Name | Value | Change | Trend |
|---|---|---|---|
| Median search | 180 ms | 91% faster | 1900 1880 1910 1700 620 240 190 180 |
| First paint | 640 ms | 12% faster | 730 720 735 728 690 660 645 640 |
| Error rate | 0.2 % | no change | 21 20 20 22 20 19 20 20 |
\`\`\``,

  chart: `Only the checkout got slower, by 20 ms, from the new stock check.

\`\`\`ui chart
title: Four of five pages are faster
kind: bar
unit: ms
base: Before
| Page | Before | After |
|---|---|---|
| Search | 1900 | 180 |
| Category | 820 | 610 |
| Product | 540 | 530 |
| Cart | 410 | 400 |
| Checkout | 380 | 400 |
note: Median of 500 requests each, on one test machine
\`\`\`

Over the week the gap stays:

\`\`\`ui chart
title: Orders kept growing through the week
kind: line
| Day | This week | Last week |
|---|---|---|
| Mon | 212 | 198 |
| Tue | 240 | 201 |
| Wed | 236 | 214 |
| Thu | 281 | 220 |
| Fri | 325 | 246 |
| Sat | 402 | 297 |
| Sun | 388 | 305 |
\`\`\``,

  usage: `The disk is the one to look at: it is full in about nine days.

\`\`\`ui usage
title: The disk runs out first
| What | Used | Limit | Note |
|---|---|---|---|
| Disk | 182 GB | 200 GB | Logs take 71 GB |
| Memory | 5.1 GB | 8 GB | |
| Requests this month | 640k | 1M | Resets on the 1st |
\`\`\``,

  points: `The query is not the problem, what happens around it is.

\`\`\`ui points
title: Three reasons the page is slow
| Point | Why | Figure |
|---|---|---|
| The stock is asked for once per product | 48 requests where one would do | 1.1 s |
| Images are sent at full size | The cards show them at 320 px | 480 ms |
| The font blocks the first paint | It is loaded from another domain | 210 ms |
\`\`\``,

  compare: `All three work. I would take the second one.

\`\`\`ui compare
title: Where the session should live
best: Redis
| | Database | Redis | Signed cookie |
|---|---|---|---|
| Sign out everywhere | yes | yes | no |
| Extra service | no | yes | no |
| Read per request | 4 ms | 0.3 ms | 0 ms |
| Work | half a day | one day | half a day |
\`\`\``,

  checks: `One test fails, and it failed before my change too.

\`\`\`ui checks
title: 41 of 42 tests pass
| Name | State | Detail |
|---|---|---|
| Types | passed | 6.2 s |
| Lint | passed | 3.1 s |
| Unit tests | passed | 38 tests |
| Checkout, declined card | failed | \`src/checkout/pay.test.ts:88\` expected 402, got 500 |
| Safari | skipped | No machine for it |
\`\`\``,

  steps: `The data is moved, the switch comes next.

\`\`\`ui steps
title: Halfway through the move
| Step | State | Detail |
|---|---|---|
| Copy the old orders | done | 184,220 rows |
| Compare both copies | done | No difference |
| Read from the new table | running | 25% of the traffic |
| Stop writing the old one | waiting | After two quiet days |
\`\`\``,

  facts: `I can reach it. It is set up like production, with half the memory.

\`\`\`ui facts
title: Test machine staging-2
| Name | Value |
|---|---|
| State | running |
| Address | \`10.0.4.12\` |
| System | Ubuntu 24.04 |
| Size | 4 cores, 8 GB |
| Version | 2.5.0-rc.2 |
| Database | \`postgres://staging-2.internal:5432/storefront\` |
| Log | \`/var/log/storefront/app.log\` |
\`\`\``,

  table: `These are the endpoints that answer slowly, slowest first.

\`\`\`ui table
title: Six endpoints take more than 300 ms
| Endpoint | Requests | Median | Slowest 1% | Errors |
|---|---|---|---|---|
| \`GET /search\` | 18,240 | 910 ms | 3,200 ms | 0.4% |
| \`GET /orders\` | 6,120 | 640 ms | 1,900 ms | 0.1% |
| \`POST /checkout\` | 2,480 | 520 ms | 2,700 ms | 1.2% |
| \`GET /products/:id\` | 41,900 | 410 ms | 980 ms | 0% |
| \`GET /cart\` | 12,300 | 360 ms | 720 ms | 0% |
| \`POST /reviews\` | 310 | 330 ms | 610 ms | 0.3% |
\`\`\``,

  links: `Two of them touch the same file, so merge the first one first.

\`\`\`ui links
title: Three pull requests wait for you
| Name | URL | State | Note |
|---|---|---|---|
| Round prices once, at the end | https://github.com/example/storefront/pull/482 | open | Two files |
| Ask for the stock in one request | https://github.com/example/storefront/pull/479 | merged | Yesterday |
| The new checkout | https://github.com/example/storefront/pull/475 | draft | Waits for the texts |
| How other shops round | https://example.com/articles/rounding | | A good overview |
\`\`\``,

  files: `The price is now rounded in one place.

\`\`\`ui files
title: Four files changed
| Path | Lines | Note |
|---|---|---|
| src/price/round.ts | +34 | New: the only place that rounds |
| src/checkout/total.ts | +6 −21 | Uses it |
| src/cart/line.tsx | +2 −9 | Uses it |
| src/price/old-round.ts | −48 | Not needed any more |
\`\`\``,

  gallery: `I looked at three widths and nothing collides.

\`\`\`ui gallery
title: The new home page on three screens
| File | Caption | Size |
|---|---|---|
| shots/home-desktop.png | Computer | 1280 wide |
| shots/home-tablet.png | Tablet | 834 wide |
| shots/home-phone.png | Phone | 390 wide |
\`\`\``,

  code: `Debouncing means waiting until you stop: each call cancels the one before.

\`\`\`ui code
title: Cancel first, then start the timer again
file: src/lib/debounce.ts
lang: ts

export function debounce(fn, wait = 200) {
  let timer                              // (1)
  return (...args) => {
    clearTimeout(timer)                  // (2)
    timer = setTimeout(() => {
      fn(...args)                        // (3)
    }, wait)
  }
}
| Mark | Note |
|---|---|
| 1 | Outside, so that each call finds the timer of the one before |
| 2 | Called again: the one that waits is dropped |
| 3 | Runs after 200 quiet milliseconds, with the last arguments |
\`\`\``,

  timeline: `It took 31 minutes from the first error to the fix.

\`\`\`ui timeline
title: Payments failed for half an hour
| Time | What | Detail | State |
|---|---|---|---|
| 14:02 | Release 2.4.1 goes out | | |
| 14:05 | The first payments fail | 12 a minute | failed |
| 14:11 | The alarm rings | Six minutes late | |
| 14:24 | The cause is found | A key that only the old release knew | |
| 14:33 | Back to 2.4.0 | Payments work again | done |
\`\`\``,

  choice: `Both work, and I would start with the first.

\`\`\`ui choice
title: How should old links go on working?
| Option | Why | Cost |
|---|---|---|
| Redirect them (recommended) | Bookmarks and search results stay right | An hour |
| Keep both pages | Nothing changes for anyone | Two pages to look after |
| Show a notice | People learn the new address | They click once more |
\`\`\``,

  ask: `I can do that. Three things change how I build it.

\`\`\`ui ask
title: Three questions about the new sign-in
| Question | Options | Suggested |
|---|---|---|
| Which ways to sign in? (pick any) | Email code, Password, Google, Passkey | Email code, Google |
| Do people sign in again? | No, Yes | No |
| When should it go live? | This week, With 2.5, No hurry | |
\`\`\``,

  form: `This keeps the bill under 100 a month. Change what does not fit.

\`\`\`ui form
title: What the servers cost
| Name | Key | Control | Value |
|---|---|---|---|
| Servers | count | 1..10 | 3 |
| Size | size | Small, Medium, Large | Medium |
| Backups | backup | switch | on |
out: Per month ($) = count * (size == 'Small' ? 12 : size == 'Medium' ? 24 : 48) + (backup ? 9 : 0)
submit: Use these
\`\`\`

The time limits are simpler:

\`\`\`ui form
title: How long to wait before giving up
| Name | Value | Unit |
|---|---|---|
| Connect | 5 | s |
| Read | 30 | s |
| Try again | 3 | times |
\`\`\``,

  todo: `The code is ready. Three things need your account:

\`\`\`ui todo
title: Three things to do before the release
| What | How |
|---|---|
| Add the callback address in the payment console | \`https://shop.example.com/pay/callback\` |
| Update the database | \`$ pnpm db:migrate --env production\` |
| Tell support about the new refund rule | The rule is at the top of the refund page |
\`\`\``,

  draft: `This goes to the 180 customers it happened to. Click the text to change it.

\`\`\`ui draft
title: A note to the customers
to: Everyone whose order failed yesterday (180)
subject: You were not charged, and here is a voucher
---
Hello,

yesterday between 2 and 2:30 pm our payments did not work, and your order did not go through. **You were not charged** and do not need to do anything.

It works again, and your cart is still there. This voucher is good for 30 days: SORRY10

The storefront team
\`\`\``,

  app: `The bucket holds tokens, and each request takes one. Press the button to send ten at once.

\`\`\`ui app
title: A token bucket
<!doctype html>
<meta charset="utf-8">
<style>
  body { font: 14px system-ui; display: grid; gap: 14px; padding: 16px; color: var(--text-primary); }
  #bucket { display: flex; gap: 6px; }
  i { width: 22px; height: 22px; border-radius: 50%; background: currentColor; opacity: 0.15; }
  i.on { opacity: 0.8; }
  button { justify-self: start; padding: 6px 12px; border: 0; border-radius: 8px; font: inherit; color: inherit; background: var(--bg-subtle); }
</style>
<div id="bucket"></div>
<div id="said">10 tokens</div>
<div><button id="go">Send ten requests</button> <button id="keep">Use this size</button></div>
<script>
  let tokens = 10
  const draw = () => {
    bucket.innerHTML = Array.from({ length: 10 }, (_, i) => '<i class="' + (i < tokens ? 'on' : '') + '"></i>').join('')
  }
  go.onclick = () => {
    said.textContent = tokens + ' let through, ' + (10 - tokens) + ' refused'
    tokens = 0
    draw()
  }
  keep.onclick = () => kettuGenUi.submit('keep', { summary: 'Use a bucket of ten tokens' })
  setInterval(() => { tokens = Math.min(10, tokens + 1); draw() }, 600)
  draw()
</script>
\`\`\``,

  // A card from the Marketplace, which is not installed: its table and a line under it.
  market: `The release is ready on January 9.

\`\`\`ui kettu-labs/gantt
title: Five steps to the release
today: 12-25
| Task | Start | End | Owner | Status |
|---|---|---|---|---|
| New checkout | 12-15 | 12-23 | Lin | done |
| Payments | 12-22 | 12-31 | Theo | running |
| Refund tests | 12-26 | 01-02 | Ada | waiting |
| First 10% | 01-04 | 01-07 | Theo | not started |
| Everyone | 01-09 | 01-09 | | |
\`\`\``,
}

/** What `/cards save` makes: a page that says nothing itself, for the tool that saves cards. */
export const OWN_CARD = {
  id: 'routes',
  name: 'Route comparison',
  description: 'Compares ways to do one thing by where on the way it happens',
  use: 'compares options by where in a flow something happens',
  columns: ['Option', 'Steps in order', 'Steps where it happens', 'Note'],
  sample: `title: Where to limit requests
| Option | Path | Limited at | Note |
|---|---|---|---|
| Gateway only | Client, Gateway, App, Database | Gateway | Stops floods early, but knows no plans |
| App only | Client, Gateway, App, Database | App | Exact, but refusing costs work too |
| Both (suggested) | Client, Gateway, App, Database | Gateway, App | Covers both, with two places to look |`,
  page: `<style>
  #ways { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: 22px; }
  #ways.narrow { grid-auto-flow: row; }
  h5 { margin: 0 0 10px; font-size: 13px; }
  .step { padding: 7px 10px; border: 1px solid var(--border-default); border-radius: 8px; text-align: center; }
  .step.here { border-color: var(--text-primary); box-shadow: inset 0 0 0 1px var(--text-primary); font-weight: 600; }
  .then { height: 14px; margin: 2px auto; border-left: 1px solid var(--border-strong); width: 0; }
  p { margin: 10px 0 0; color: var(--text-secondary); font-size: 12px; }
</style>
<div id="ways"></div>
<script>
  const ways = document.getElementById('ways')
  const el = (tag, className, text = '') => {
    const node = document.createElement(tag)
    node.className = className
    node.textContent = text
    return node
  }
  const parts = (text = '') => text.split(/[,\u3001\uff0c]/).map((one) => one.trim()).filter(Boolean)
  kettu.card.on('data', (d) => {
    ways.className = d.narrow ? 'narrow' : ''
    ways.replaceChildren(...d.rows.map(([name, path, where, note = '']) => {
      const way = el('section', '')
      way.append(el('h5', '', name))
      const here = new Set(parts(where))
      parts(path).forEach((step, i) => {
        if (i > 0) way.append(el('div', 'then'))
        way.append(el('div', here.has(step) ? 'step here' : 'step', step))
      })
      way.append(el('p', '', note))
      return way
    }))
  })
</script>
`,
}
