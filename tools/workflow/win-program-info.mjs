// @ts-check
// A step of electron-builder's afterPack hook. The programs Kettu ships beside the app on Windows come
// out of Cargo and Go with no name, publisher, version or icon, so Windows and security software see
// anonymous programs, one of them a remote control. This gives them what Kettu.exe has. It runs on the
// packed copies only: the downloads were checked against their SHA-256 when they were fetched.

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** Each program under `resources`, with what Task Manager and an alert call it. */
export const WINDOWS_PROGRAMS = [
  { file: 'helpers/kettu-mcp-bridge.exe', description: 'Kettu MCP Bridge' },
  { file: 'helpers/kettu-browser-host.exe', description: 'Kettu Browser Connector' },
  { file: 'helpers/kettu-core.exe', description: 'Kettu Core' },
  { file: 'remote-desktop/kettu-remote-desktop.exe', description: 'Kettu Remote Desktop' },
]

const ICON = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'build',
  'icon.ico',
)

/**
 * @typedef {{ file: string, versionStrings: Record<string, string>, fileVersion: string,
 *   productVersion: string, iconPath?: string }} ResourceEdit
 * @typedef {{ company: string, product: string, copyright: string, version: string }} AppInfo
 */

/**
 * Resolves electron-builder's own resource editor, the one that names Kettu.exe, without a direct
 * dependency on its transitive packages.
 *
 * @returns {(edit: ResourceEdit) => Promise<void>}
 */
function loadEditor() {
  const rootRequire = createRequire(import.meta.url)
  const ebRequire = createRequire(rootRequire.resolve('electron-builder/package.json'))
  const { editWindowsResources } = ebRequire('app-builder-lib/out/util/resEdit')
  if (typeof editWindowsResources !== 'function') {
    throw new Error("electron-builder's Windows resource editor has moved")
  }
  return editWindowsResources
}

/**
 * Names the programs in `resources` that are there: an arm64 build has no Remote Desktop, and a
 * build without Rust has no bridge, and one without Go no core.
 *
 * @param {string} resources
 * @param {AppInfo} app
 * @returns {Promise<string[]>} the programs it named
 */
export async function nameWindowsPrograms(resources, app) {
  const edit = loadEditor()
  const named = []
  for (const { file, description } of WINDOWS_PROGRAMS) {
    const target = path.join(resources, ...file.split('/'))
    if (!existsSync(target)) continue
    const name = path.basename(target)
    await edit({
      file: target,
      versionStrings: {
        CompanyName: app.company,
        FileDescription: description,
        ProductName: app.product,
        LegalCopyright: app.copyright,
        InternalName: path.basename(name, '.exe'),
        OriginalFilename: name,
        ProductVersion: app.version,
      },
      fileVersion: app.version,
      productVersion: app.version,
      iconPath: ICON,
    })
    named.push(file)
  }
  return named
}

/**
 * @param {{ electronPlatformName: string, appOutDir: string, packager: { appInfo: {
 *   companyName: string | null, productName: string, copyright: string, version: string } } }} context
 */
export async function namePackedPrograms({ electronPlatformName, appOutDir, packager }) {
  if (electronPlatformName !== 'win32') return
  const { appInfo } = packager
  const named = await nameWindowsPrograms(path.join(appOutDir, 'resources'), {
    company: appInfo.companyName ?? appInfo.productName,
    product: appInfo.productName,
    copyright: appInfo.copyright,
    version: appInfo.version,
  })
  console.log(`  • named the bundled programs  ${named.join(', ') || 'none'}`)
}

// By hand, on an unpacked build: node tools/workflow/win-program-info.mjs <resources> <version>
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [resources, version] = process.argv.slice(2)
  if (!resources || !version) {
    console.error('usage: node tools/workflow/win-program-info.mjs <resources folder> <version>')
    process.exit(2)
  }
  const copyright = `Copyright © ${new Date().getFullYear()} Amigoer`
  const app = { company: 'Amigoer', product: 'Kettu', copyright, version }
  console.log((await nameWindowsPrograms(resources, app)).join('\n'))
}
