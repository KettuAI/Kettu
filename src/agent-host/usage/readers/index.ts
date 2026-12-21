// The log readers, one per agent that keeps its own usage on disk.

import type { LogReader } from '../model'
import { antigravityReader } from './antigravity'
import { claudeReader } from './claude'
import { codebuddyReader } from './codebuddy'
import { codexReader } from './codex'
import { copilotReader } from './copilot'
import { deepseekReader } from './deepseek'
import { geminiReader } from './gemini'
import { grokReader } from './grok'
import { kimiReader } from './kimi'
import { minimaxReader } from './minimax'
import { ompReader } from './omp'
import { opencodeReader } from './opencode'
import { piReader } from './pi'
import { qoderCnReader, qoderReader } from './qoder'
import { zcodeReader } from './zcode'

export const LOG_READERS: readonly LogReader[] = [
  claudeReader,
  codexReader,
  opencodeReader,
  piReader,
  ompReader,
  antigravityReader,
  geminiReader,
  copilotReader,
  codebuddyReader,
  deepseekReader,
  kimiReader,
  minimaxReader,
  grokReader,
  qoderReader,
  qoderCnReader,
  zcodeReader,
]
