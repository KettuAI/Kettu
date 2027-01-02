// The prompts steered into one of agy's turns, and when that turn ends.

import type { PromptResponse } from '@agentclientprotocol/sdk/unstable'
import { expect, it } from 'vitest'
import { PromptChain } from './agy-steering'

it('ends a turn only once whoever steered the last prompt in heard that agy took it', async () => {
  const answers: ((response: PromptResponse) => void)[] = []
  const send = () => new Promise<PromptResponse>((resolve) => answers.push(resolve))
  const chain = new PromptChain(send())
  const heard: string[] = []
  const turn = chain.settle().then(() => heard.push('ended'))
  const steered = chain.steer(send).then((outcome) => heard.push(outcome))
  await new Promise((resolve) => setTimeout(resolve))
  // agy was done as soon as it took the second one, so both answers come at once.
  for (const answer of answers) answer({ stopReason: 'end_turn' })
  await Promise.all([turn, steered])
  expect(heard).toEqual(['injected', 'ended'])
})
