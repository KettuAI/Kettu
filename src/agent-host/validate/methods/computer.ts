import {
  type BrowserOriginAnswer,
  type BrowserOriginDecision,
  type BrowserCallAnswer,
  parseSessionBrowserTabs,
} from '@shared/browser'
import {
  none,
  fields,
  callId,
  flag,
  string,
  URL_CHARS,
  sessionId,
  ID_CHARS,
  optionalString,
} from '../fields'
import { invalidParams } from '../../errors'
import { isControlOutcome } from '@shared/control'
import {
  isComputerAppDecision,
  isComputerToolName,
  type RemoteComputerCaller,
  type RemoteComputerControlAction,
} from '@shared/computer-use'
import { isSignInAnswer, MAX_SIGN_IN_PROMPTS } from '@shared/ssh-sign-in'
import { sshDraftProbeParams, SSH_REQUEST_ID_CHARS, sshAgentProvider, sshPathField } from '../ssh'
import type { ValidatorsOf } from './types'

const ORIGIN_ANSWERS: ReadonlySet<unknown> = new Set<BrowserOriginAnswer>([
  'session',
  'project',
  'deny',
  'timeout',
])
const ORIGIN_DECISIONS: ReadonlySet<unknown> = new Set<BrowserOriginDecision>([
  'session',
  'project',
  'deny',
])

/** An http(s) origin as a browser names it: scheme, host and port alone. */
function isOrigin(value: string): boolean {
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value
  } catch {
    return false
  }
}

/** Checks the parameters of the `launch.*`, `host.*`, `browser.*`, `devices.*`, `terminals.*`, `computer.*`, `ssh.*` methods. */
export function computerValidators(): ValidatorsOf<
  'launch' | 'host' | 'browser' | 'devices' | 'terminals' | 'computer' | 'ssh'
> {
  return {
    'launch.shown': none,
    'host.load.watch': none,
    'host.load.unwatch': none,
    // The host checks the answer's shape as it checks main's.
    'browser.answer': (params) => {
      const o = fields(params)
      return { callId: callId(o, 'callId'), answer: fields(o.answer) as BrowserCallAnswer }
    },
    'browser.waiting': (params) => {
      const o = fields(params)
      return { callId: callId(o, 'callId'), waiting: flag(o, 'waiting') }
    },
    'browser.origin': (params) => {
      const o = fields(params)
      const origin = string(o, 'origin', URL_CHARS)
      if (!isOrigin(origin)) throw invalidParams('origin must be an http or https origin')
      return { sessionId: sessionId(o), requestId: callId(o, 'requestId'), origin }
    },
    'browser.originSettled': (params) => {
      const o = fields(params)
      if (!ORIGIN_ANSWERS.has(o.decision)) {
        throw invalidParams('decision must be session, project, deny or timeout')
      }
      return {
        requestId: callId(o, 'requestId'),
        decision: o.decision as BrowserOriginAnswer,
      }
    },
    'browser.handedBack': (params) => {
      const o = fields(params)
      const durationMs = o.durationMs
      if (typeof durationMs !== 'number' || !Number.isSafeInteger(durationMs) || durationMs < 0) {
        throw invalidParams('durationMs must be a whole number of milliseconds')
      }
      return { sessionId: sessionId(o), durationMs }
    },
    'browser.askSettled': (params) => {
      const o = fields(params)
      if (!isControlOutcome(o.outcome)) throw invalidParams('outcome must be done or skipped')
      return { sessionId: sessionId(o), outcome: o.outcome }
    },
    'browser.tabs': (params) => ({ sessionId: sessionId(fields(params)) }),
    'browser.reportTabs': (params) => {
      const o = fields(params)
      const tabs = parseSessionBrowserTabs(o.tabs)
      if (!tabs) throw invalidParams('tabs must be a list of browser tabs')
      return { sessionId: sessionId(o), tabs }
    },
    'browser.bind': (params) => ({ sessionId: sessionId(fields(params)) }),
    'browser.answerOrigin': (params) => {
      const o = fields(params)
      if (!ORIGIN_DECISIONS.has(o.decision)) {
        throw invalidParams('decision must be session, project or deny')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision as BrowserOriginDecision,
      }
    },
    'devices.allowed': (params) => {
      fields(params ?? {})
      return {}
    },
    'devices.forget': (params) => {
      const o = fields(params)
      const deviceId = string(o, 'deviceId', 256)
      if (!/^(?:(?:ios-sim|ios|avd):[\w.:\-@]+|android:[\w.:\-@?]+)$/.test(deviceId)) {
        throw invalidParams('deviceId is not a device id')
      }
      return { deviceId }
    },
    'devices.revokeAccess': (params) => {
      const o = fields(params)
      const deviceId = string(o, 'deviceId', 256)
      if (!/^(?:(?:ios-sim|ios|avd):[\w.:\-@]+|android:[\w.:\-@?]+)$/.test(deviceId)) {
        throw invalidParams('deviceId is not a device id')
      }
      return { sessionId: sessionId(o), deviceId }
    },
    'terminals.revokeAccess': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), terminalId: string(o, 'terminalId', ID_CHARS) }
    },
    'devices.answerAccess': (params) => {
      const o = fields(params)
      if (o.decision !== 'session' && o.decision !== 'always' && o.decision !== 'deny') {
        throw invalidParams('decision must be session, always or deny')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
      }
    },
    'computer.answerApp': (params) => {
      const o = fields(params)
      if (!isComputerAppDecision(o.decision)) {
        throw invalidParams('decision must be session, always or deny')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
      }
    },
    'ssh.listLeases': (params) => {
      if (params === undefined) return undefined
      const o = fields(params)
      return o.sessionId === undefined ? {} : { sessionId: sessionId(o) }
    },
    'ssh.revokeLease': (params) => {
      const o = fields(params)
      const leaseId = o.leaseId
      const all = o.all
      if (
        leaseId !== undefined &&
        (typeof leaseId !== 'string' || leaseId.trim().length === 0 || leaseId.length > ID_CHARS)
      ) {
        throw invalidParams('leaseId must be a valid string')
      }
      if (all !== undefined && typeof all !== 'boolean') {
        throw invalidParams('all must be a boolean')
      }
      if (all === true) {
        if (leaseId !== undefined) {
          throw invalidParams('leaseId must be omitted when all is true')
        }
        return { all: true }
      }
      if (leaseId === undefined) {
        throw invalidParams('leaseId or all: true is required')
      }
      return all === false ? { leaseId, all: false } : { leaseId }
    },
    'ssh.listForwards': (params) => {
      if (params === undefined) return undefined
      const o = fields(params)
      return o.sessionId === undefined ? {} : { sessionId: sessionId(o) }
    },
    'ssh.stopForward': (params) => {
      const o = fields(params)
      if (
        o.id !== undefined &&
        (typeof o.id !== 'string' || o.id.length === 0 || o.id.length > ID_CHARS)
      ) {
        throw invalidParams('id must be a valid string')
      }
      if (o.all !== undefined && typeof o.all !== 'boolean') {
        throw invalidParams('all must be a boolean')
      }
      return {
        ...(o.id === undefined ? {} : { id: o.id }),
        ...(o.sessionId === undefined ? {} : { sessionId: sessionId(o) }),
        ...(o.all === undefined ? {} : { all: o.all }),
      }
    },
    'ssh.probeServers': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.serverIds) || o.serverIds.length === 0 || o.serverIds.length > 100) {
        throw invalidParams('serverIds must be an array of 1 to 100 ids')
      }
      const ids: string[] = []
      for (const item of o.serverIds) {
        if (typeof item !== 'string' || item.length === 0 || item.length > ID_CHARS) {
          throw invalidParams('serverIds must contain valid id strings')
        }
        ids.push(item)
      }
      if (o.signIn !== undefined && typeof o.signIn !== 'boolean') {
        throw invalidParams('signIn must be a boolean')
      }
      return { serverIds: ids, ...(o.signIn === undefined ? {} : { signIn: o.signIn }) }
    },
    'ssh.probeDraft': sshDraftProbeParams,
    'ssh.cancelDraftProbe': (params) => ({
      requestId: string(fields(params), 'requestId', SSH_REQUEST_ID_CHARS),
    }),
    'ssh.claimSignIn': (params) => ({ askId: string(fields(params), 'askId', ID_CHARS) }),
    // Its errors never tell what an answer holds.
    'ssh.answerSignIn': (params) => {
      const o = fields(params)
      const askId = string(o, 'askId', ID_CHARS)
      const { round, answers } = o
      if (typeof round !== 'number' || !Number.isSafeInteger(round) || round < 1) {
        throw invalidParams('round must be a positive integer')
      }
      if (answers === null) return { askId, round, answers }
      if (
        !Array.isArray(answers) ||
        answers.length === 0 ||
        answers.length > MAX_SIGN_IN_PROMPTS ||
        !answers.every(isSignInAnswer)
      ) {
        throw invalidParams('answers must be null or a list of short single-line strings')
      }
      return { askId, round, answers }
    },
    'ssh.listKeyFiles': none,
    'ssh.listAgentKeys': (params) => {
      const o = fields(params)
      return {
        agentProvider: sshAgentProvider(o.agentProvider),
        ...(o.agentSocketPath === undefined
          ? {}
          : { agentSocketPath: sshPathField(o, 'agentSocketPath') }),
      }
    },
    'computer.stop': (params) => ({ sessionId: sessionId(fields(params)) }),
    'computer.takeOver': (params) => ({ sessionId: sessionId(fields(params)) }),
    'computer.handBack': (params) => ({ sessionId: sessionId(fields(params)) }),
    'computer.show': (params) => ({ sessionId: sessionId(fields(params)) }),
    'computer.declineSetup': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
    'computer.remoteCall': (params) => {
      const o = fields(params)
      const tool = o.tool
      if (typeof tool !== 'string' || !isComputerToolName(tool)) {
        throw invalidParams('tool must be a computer_* tool name')
      }
      const rawCaller = fields(o.caller)
      const turnId = optionalString(rawCaller, 'turnId', ID_CHARS)
      const caller: RemoteComputerCaller = {
        sourceHostName: string(rawCaller, 'sourceHostName', 200),
        sourceSessionId: string(rawCaller, 'sourceSessionId', ID_CHARS),
        agentId: optionalString(rawCaller, 'agentId', 120) ?? '',
        agentName: string(rawCaller, 'agentName', 200),
        sessionTitle: optionalString(rawCaller, 'sessionTitle', 300) ?? '',
        ...(turnId ? { turnId } : {}),
      }
      const rawInput = o.input
      if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) {
        throw invalidParams('input must be an object')
      }
      return { caller, tool, input: rawInput as Record<string, unknown> }
    },
    'computer.remoteControl': (params) => {
      const o = fields(params)
      const sourceSessionId = string(o, 'sourceSessionId', ID_CHARS)
      const action = o.action
      if (
        action !== 'take-over' &&
        action !== 'hand-back' &&
        action !== 'stop' &&
        action !== 'release'
      ) {
        throw invalidParams('action must be "take-over", "hand-back", "stop", or "release"')
      }
      return { sourceSessionId, action: action as RemoteComputerControlAction }
    },
  }
}
