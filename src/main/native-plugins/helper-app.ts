// Materializes an isolated macOS `.app` bundle for the Tier 3 Remote Desktop helper binary so
// macOS TCC attributes Screen Recording and Accessibility grants to `sh.kettu.remote-desktop.helper`
// instead of the main Kettu desktop application.

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { hashFileSha256 } from './manifest'

const execFileAsync = promisify(execFile)

export const REMOTE_DESKTOP_HELPER_APP_NAME = 'Kettu Remote Desktop.app'
export const REMOTE_DESKTOP_HELPER_BUNDLE_ID = 'sh.kettu.remote-desktop.helper'
export const REMOTE_DESKTOP_HELPER_DISPLAY_NAME = 'Kettu Remote Desktop'
export const REMOTE_DESKTOP_HELPER_EXECUTABLE = 'kettu-remote-desktop'

export interface MaterializeHelperAppOptions {
  version?: string
  platform?: NodeJS.Platform
  /** Override for verifying whether an executable already carries a valid code signature. */
  hasValidSignature?: (filePath: string) => Promise<boolean>
  /** Override for applying an ad-hoc signature to an unsigned dev `.app` bundle. */
  adhocSign?: (appPath: string) => Promise<void>
}

export interface MaterializedHelperApp {
  /** Path to the `.app` bundle on macOS, or the raw binary path on other platforms. */
  appPath: string
  /** Executable path to pass to `child_process.spawn`. */
  executablePath: string
  /** True when the `.app` bundle contents were created or updated on disk. */
  updated: boolean
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

/** Builds the `Contents/Info.plist` XML for the isolated macOS Remote Desktop helper bundle. */
export function buildRemoteDesktopHelperInfoPlist(
  options: {
    version?: string
    bundleId?: string
    executableName?: string
    displayName?: string
  } = {},
): string {
  const version = escapeXml(options.version?.trim() || '1.0.0')
  const bundleId = escapeXml(options.bundleId ?? REMOTE_DESKTOP_HELPER_BUNDLE_ID)
  const executableName = escapeXml(options.executableName ?? REMOTE_DESKTOP_HELPER_EXECUTABLE)
  const displayName = escapeXml(options.displayName ?? REMOTE_DESKTOP_HELPER_DISPLAY_NAME)

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>CFBundleDevelopmentRegion</key>',
    '  <string>en</string>',
    '  <key>CFBundleDisplayName</key>',
    `  <string>${displayName}</string>`,
    '  <key>CFBundleExecutable</key>',
    `  <string>${executableName}</string>`,
    '  <key>CFBundleIdentifier</key>',
    `  <string>${bundleId}</string>`,
    '  <key>CFBundleInfoDictionaryVersion</key>',
    '  <string>6.0</string>',
    '  <key>CFBundleName</key>',
    `  <string>${displayName}</string>`,
    '  <key>CFBundlePackageType</key>',
    '  <string>APPL</string>',
    '  <key>CFBundleShortVersionString</key>',
    `  <string>${version}</string>`,
    '  <key>CFBundleVersion</key>',
    `  <string>${version}</string>`,
    '  <key>LSUIElement</key>',
    '  <true/>',
    '  <key>NSScreenCaptureUsageDescription</key>',
    '  <string>Kettu Remote Desktop captures your screen only while you explicitly allow paired owner devices to view or control this Mac.</string>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
}

async function defaultHasValidSignature(filePath: string): Promise<boolean> {
  try {
    await execFileAsync('codesign', ['--verify', '--strict', filePath], { timeout: 5_000 })
    return true
  } catch {
    return false
  }
}

async function defaultAdhocSign(appPath: string): Promise<void> {
  try {
    await execFileAsync(
      'codesign',
      ['--force', '--sign', '-', '--identifier', REMOTE_DESKTOP_HELPER_BUNDLE_ID, appPath],
      { timeout: 10_000 },
    )
  } catch {
    // Best effort for unsigned local dev builds; signed release binaries preserve their signature.
  }
}

async function writeAtomicText(filePath: string, content: string): Promise<void> {
  const tmpPath = `${filePath}.${randomBytes(6).toString('hex')}.tmp`
  await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o644 })
  try {
    await rename(tmpPath, filePath)
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {})
    throw error
  }
}

async function copyAtomicExecutable(sourcePath: string, targetPath: string): Promise<void> {
  const tmpPath = `${targetPath}.${randomBytes(6).toString('hex')}.tmp`
  await copyFile(sourcePath, tmpPath)
  await chmod(tmpPath, 0o755)
  try {
    await rename(tmpPath, targetPath)
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {})
    throw error
  }
}

/**
 * Materializes `<versionDir>/Kettu Remote Desktop.app` on macOS and returns the executable path
 * inside `Contents/MacOS/kettu-remote-desktop`. On non-macOS platforms, returns `binaryPath` as-is.
 */
export async function materializeRemoteDesktopHelperApp(
  binaryPath: string,
  options: MaterializeHelperAppOptions = {},
): Promise<MaterializedHelperApp> {
  const platform = options.platform ?? process.platform
  if (platform !== 'darwin') {
    return { appPath: binaryPath, executablePath: binaryPath, updated: false }
  }

  const versionDir = dirname(binaryPath)
  const appPath = join(versionDir, REMOTE_DESKTOP_HELPER_APP_NAME)
  const contentsDir = join(appPath, 'Contents')
  const macOsDir = join(contentsDir, 'MacOS')
  const plistPath = join(contentsDir, 'Info.plist')
  const executablePath = join(macOsDir, REMOTE_DESKTOP_HELPER_EXECUTABLE)

  await mkdir(macOsDir, { recursive: true, mode: 0o755 })

  const expectedPlist = buildRemoteDesktopHelperInfoPlist({ version: options.version })
  let updated = false

  let currentPlist: string | null
  try {
    currentPlist = await readFile(plistPath, 'utf8')
  } catch {
    currentPlist = null
  }
  if (currentPlist !== expectedPlist) {
    await writeAtomicText(plistPath, expectedPlist)
    updated = true
  }

  const sourceDigest = await hashFileSha256(binaryPath)
  let needsBinaryCopy = true
  try {
    const existingDigest = await hashFileSha256(executablePath)
    if (existingDigest.sha256 === sourceDigest.sha256) {
      needsBinaryCopy = false
    }
  } catch {
    needsBinaryCopy = true
  }

  if (needsBinaryCopy) {
    await copyAtomicExecutable(binaryPath, executablePath)
    updated = true
  } else {
    await chmod(executablePath, 0o755).catch(() => {})
  }

  if (updated) {
    const verify = options.hasValidSignature ?? defaultHasValidSignature
    const signed = await verify(executablePath).catch(() => false)
    if (!signed) {
      const sign = options.adhocSign ?? defaultAdhocSign
      await sign(appPath).catch(() => {})
    }
  }

  return { appPath, executablePath, updated }
}
