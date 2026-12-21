// The log readers, one per agent that keeps its own usage on disk.

import type { LogReader } from '../model'
import { antigravityReader } from './antigravity'
import { claudeReader } from './claude'
import { clineReader } from './cline'
import { codebuddyReader } from './codebuddy'
import { codexReader } from './codex'
import { copilotReader } from './copilot'
import { deepseekReader } from './deepseek'
import { devinReader } from './devin'
import { droidReader } from './droid'
import { geminiReader } from './gemini'
import { gooseReader } from './goose'
import { grokReader } from './grok'
import { hermesReader } from './hermes'
import { kiloReader } from './kilo'
import { kimiReader } from './kimi'
import { minimaxReader } from './minimax'
import { mistralVibeReader } from './mistral-vibe'
import { ompReader } from './omp'
import { opencodeReader } from './opencode'
import { piReader } from './pi'
import { qoderCnReader, qoderReader } from './qoder'
import { qwenReader } from './qwen'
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
  droidReader,
  clineReader,
  qwenReader,
  kiloReader,
  gooseReader,
  hermesReader,
  mistralVibeReader,
  devinReader,
]
