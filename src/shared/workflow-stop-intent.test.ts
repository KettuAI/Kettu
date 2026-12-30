import { describe, expect, it } from 'vitest'
import { heldByUserForText, isStopIntent } from './workflow-stop-intent'

describe('workflow stop intent classifier', () => {
  it.each([
    // Chinese short stop requests
    '停止',
    '停止！',
    '停下',
    '停一下',
    '先停一下吧',
    '停下来',
    '停手',
    '先暂停',
    '暂停一下',
    '别做了',
    '不做了',
    '别再继续了',
    '不要继续',
    '算了',
    '算了，别做了',
    '取消',
    '取消吧',
    '停止工作流',
    '取消当前步骤',
    '到此为止',
    '就到这里吧',
    '放弃了',
    '好了，停一下',
    // English short stop requests
    'stop',
    'Stop!',
    'please stop',
    'stop it',
    'stop this step',
    'stop the workflow',
    'stop now, please',
    'cancel',
    'cancel this task',
    'abort',
    'halt',
    'quit',
    'never mind',
    'nevermind',
    'nvm',
    'forget it',
    'call it off',
    'drop it',
    'leave it alone',
    "that's enough",
    'stop, never mind',
    'wait, stop',
  ])('classifies %j as stopped', (text) => {
    expect(isStopIntent(text)).toBe(true)
    expect(heldByUserForText(text)).toBe('stopped')
  })

  it.each([
    // Empty / non-string
    null,
    undefined,
    '',
    '   ',
    // Negated stops
    '不要停',
    '别停',
    '别停下',
    '不用停',
    '不要取消',
    "don't stop",
    'do not stop',
    'never stop',
    "don't cancel",
    'please do not abort',
    // Mentions stop/cancel inside an ordinary instruction
    '把停止按钮改成蓝色',
    '停止之后帮我改一下颜色',
    '取消这个字段的校验',
    '把这个取消按钮移到右边',
    'make the stop button blue',
    'fix the cancel button',
    'stop using lodash and use native methods',
    'abort controller leaks on unmount',
    // Questions
    '停止了吗？',
    '要不要停？',
    'did it stop?',
    'should we cancel?',
    // Multi-line messages
    '停止\n帮我改成蓝色',
    'stop\nactually change the color instead',
    // Two clauses where one is not a stop phrase
    '停一下，把按钮改成蓝色',
    'stop, change the button to blue',
    // Normal conversation / continuation
    '好的',
    '继续',
    '换个方案试试',
    'keep going',
    'looks good',
    'try another approach',
  ])('classifies %j as talking', (text) => {
    expect(isStopIntent(text)).toBe(false)
    expect(heldByUserForText(text)).toBe('talking')
  })
})
