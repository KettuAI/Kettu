// @ts-check
// Builds KettuDockTile.docktileplugin, the macOS NSDockTilePlugIn bundle that renders Kettu's
// selected custom app icon in a pinned Dock tile while Kettu is not running. Produces a universal
// (arm64 + x86_64) bundle so macOS com.apple.dock.extra can load it on both Apple Silicon and Intel
// Macs. Elsewhere it builds nothing. No dependencies.

import { spawnSync } from 'node:child_process'
import console from 'node:console'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const PLUGIN_NAME = 'KettuDockTile.docktileplugin'
const EXECUTABLE_NAME = 'KettuDockTile'
const MODULE_NAME = 'KettuDockTile'
const PRINCIPAL_CLASS = 'KettuDockTilePlugIn'
const BUNDLE_IDENTIFIER = 'sh.kettu.app.dock-tile-plugin'
// Electron 44's own minimum.
const MINIMUM_MACOS = '13.0'
const ARCHITECTURES = ['arm64', 'x86_64']

function infoPlist() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleExecutable</key>
  <string>${EXECUTABLE_NAME}</string>
  <key>CFBundleIdentifier</key>
  <string>${BUNDLE_IDENTIFIER}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${EXECUTABLE_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>BNDL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>${MINIMUM_MACOS}</string>
  <key>NSPrincipalClass</key>
  <string>${PRINCIPAL_CLASS}</string>
</dict>
</plist>
`
}

function main() {
  const destination = process.argv[2]
  if (!destination) {
    console.error('usage: node build.mjs <destination directory>')
    return 2
  }
  if (process.platform !== 'darwin') {
    console.log(`${PLUGIN_NAME}: macOS only, nothing to build on ${process.platform}`)
    return 0
  }

  const sdkResult = spawnSync('xcrun', ['--sdk', 'macosx', '--show-sdk-path'], {
    encoding: 'utf8',
  })
  if (sdkResult.error || sdkResult.status !== 0) {
    const detail = sdkResult.error?.message ?? sdkResult.stderr.trim()
    console.error(
      `${PLUGIN_NAME}: the macOS Swift toolchain was not found (${detail}). Install Xcode or ` +
        'the Command Line Tools with xcode-select --install.',
    )
    return 1
  }
  const sdkPath = sdkResult.stdout.trim()

  const here = dirname(fileURLToPath(import.meta.url))
  const sourceDir = join(here, 'Sources')
  const sources = readdirSync(sourceDir)
    .filter((name) => name.endsWith('.swift'))
    .sort()
    .map((name) => join(sourceDir, name))

  const work = mkdtempSync(join(tmpdir(), 'kettu-dock-tile-'))
  try {
    const slices = []
    for (const arch of ARCHITECTURES) {
      const slice = join(work, `${EXECUTABLE_NAME}.${arch}`)
      const result = spawnSync(
        'xcrun',
        [
          'swiftc',
          '-sdk',
          sdkPath,
          '-O',
          '-swift-version',
          '5',
          '-parse-as-library',
          '-module-name',
          MODULE_NAME,
          '-Xlinker',
          '-bundle',
          '-target',
          `${arch}-apple-macos${MINIMUM_MACOS}`,
          '-o',
          slice,
          ...sources,
        ],
        { stdio: 'inherit' },
      )
      if (result.error) throw result.error
      if (result.status !== 0) {
        console.error(`${PLUGIN_NAME}: swiftc failed for ${arch}`)
        return result.status ?? 1
      }
      slices.push(slice)
    }

    const destDir = resolve(destination)
    mkdirSync(destDir, { recursive: true })
    const stagingDir = mkdtempSync(join(destDir, '.dock-tile-stage-'))
    try {
      const stagedBundle = join(stagingDir, PLUGIN_NAME)
      const contentsDir = join(stagedBundle, 'Contents')
      const macosDir = join(contentsDir, 'MacOS')
      mkdirSync(macosDir, { recursive: true })

      const binaryPath = join(macosDir, EXECUTABLE_NAME)
      const lipo = spawnSync('xcrun', ['lipo', '-create', ...slices, '-output', binaryPath], {
        stdio: 'inherit',
      })
      if (lipo.error) throw lipo.error
      if (lipo.status !== 0) {
        console.error(`${PLUGIN_NAME}: lipo failed`)
        return lipo.status ?? 1
      }
      chmodSync(binaryPath, 0o755)
      writeFileSync(join(contentsDir, 'Info.plist'), infoPlist(), 'utf8')

      const targetBundle = join(destDir, PLUGIN_NAME)
      rmSync(targetBundle, { recursive: true, force: true })
      renameSync(stagedBundle, targetBundle)
      console.log(`${PLUGIN_NAME}: built ${targetBundle} (universal)`)
    } finally {
      rmSync(stagingDir, { recursive: true, force: true })
    }
    return 0
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

process.exitCode = main()
