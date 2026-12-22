// What a client sends of a plugin's recall and of a report, read before the host acts on it.

import { reportEntriesOf, type PluginReportEntry } from '@shared/plugin-activity'
import {
  isPluginReportCategory,
  PLUGIN_REPORT_REASON_CHARS,
  type PluginReportCategory,
} from '@shared/plugin-recalls'
import { invalidParams } from '../errors'
import { isRecallId } from '../plugins/recall-match'
import { fields, string } from './fields'

type Fields = Record<string, unknown>

/** The id of the recall the user said yes to; nothing when they were not asked. */
export function acceptedRecall(params: unknown): { acceptRecall?: string } {
  const { acceptRecall } = fields(params)
  if (acceptRecall === undefined) return {}
  if (typeof acceptRecall !== 'string' || !isRecallId(acceptRecall)) {
    throw invalidParams('acceptRecall must be the id of a recall')
  }
  return { acceptRecall }
}

export function reportText(o: Fields, key: 'message' | 'reason'): string {
  const text = string(o, key, PLUGIN_REPORT_REASON_CHARS).trim()
  if (text === '') throw invalidParams(`${key} must say what the problem is`)
  return text
}

export function reportCategory(o: Fields): PluginReportCategory {
  if (!isPluginReportCategory(o.category)) throw invalidParams('category must be a report category')
  return o.category
}

/** The activity attached to a report, in the shortened form the user was shown. */
export function reportActivityOf(o: Fields): { activity?: PluginReportEntry[] } {
  if (o.activity === undefined) return {}
  const activity = reportEntriesOf(o.activity)
  if (!activity) throw invalidParams('activity must be the entries of a report')
  return { activity }
}
