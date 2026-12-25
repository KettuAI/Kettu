// The icon of a permission.

import {
  ClipboardIcon,
  Clock01Icon,
  GlobeIcon,
  InformationCircleIcon,
  KeyboardIcon,
  LinkSquare02Icon,
  Notification01Icon,
  PuzzleIcon,
  Shield01Icon,
  ViewIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { RUNS_PROGRAMS, type PermissionRow } from './plugin-model'

const PERMISSION_ICON: Partial<Record<string, IconSvgElement>> = {
  background: Clock01Icon,
  'system.notify': Notification01Icon,
  'system.open': LinkSquare02Icon,
  'system.clipboard': ClipboardIcon,
  'system.shortcuts': KeyboardIcon,
  'plugins.call': PuzzleIcon,
}

export function permissionIcon(row: PermissionRow): IconSvgElement {
  if (row.domain) return GlobeIcon
  const own = PERMISSION_ICON[row.permission]
  if (own) return own
  if (row.permission !== RUNS_PROGRAMS && /session|read/.test(row.permission)) return ViewIcon
  return row.risk === 'high' ? Shield01Icon : InformationCircleIcon
}
