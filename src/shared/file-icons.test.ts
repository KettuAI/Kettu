import { describe, expect, it } from 'vitest'
import materialIcons from 'material-icon-theme/dist/material-icons.json'
import {
  buildMContextIndex,
  CUSTOM_FILE_ICON_EXTENSIONS,
  disambiguateMFile,
  iconId,
  indexManifest,
  isAmbiguousMFile,
} from './file-icons'

const manifest = indexManifest({
  file: materialIcons.file,
  folder: materialIcons.folder,
  folderExpanded: materialIcons.folderExpanded,
  fileNames: materialIcons.fileNames,
  fileExtensions: {
    ...materialIcons.fileExtensions,
    ...CUSTOM_FILE_ICON_EXTENSIONS,
  },
  folderNames: materialIcons.folderNames,
  folderNamesExpanded: materialIcons.folderNamesExpanded,
  light: materialIcons.light,
})

describe('MATLAB & Objective-C file icon mapping (#5363)', () => {
  it('maps conflict-free MATLAB extensions to the built-in matlab icon without breaking upstream fig/slx/prolog icons', () => {
    expect(materialIcons.iconDefinitions).toHaveProperty('matlab')

    for (const file of [
      'analysis.mlx',
      'dataset.mat',
      'plant.mdl',
      'dashboard.mlapp',
      'toolbox.mltbx',
      'support.mlpkginstall',
      'results.mldatx',
      'script.asv',
      'SUB/DATA.MAT',
    ]) {
      expect(iconId(manifest, file, 'file'), file).toBe('matlab')
    }

    // Existing upstream icons must not be clobbered.
    expect(iconId(manifest, 'wireframe.fig', 'file')).toBe('figma')
    expect(iconId(manifest, 'controller.slx', 'file')).toBe('simulink')
    expect(iconId(manifest, 'rules.p', 'file')).toBe('prolog')
    expect(iconId(manifest, 'bridge.mm', 'file')).toBe('objective-cpp')
  })

  it('detects ambiguous .m paths cleanly across POSIX and Windows paths', () => {
    expect(isAmbiguousMFile('train.m')).toBe(true)
    expect(isAmbiguousMFile('src/model/FIT.M')).toBe(true)
    expect(isAmbiguousMFile('C:\\Users\\dev\\proj\\train.m')).toBe(true)
    expect(isAmbiguousMFile('train.mlx')).toBe(false)
    expect(isAmbiguousMFile('bridge.mm')).toBe(false)
    expect(isAmbiguousMFile('.m')).toBe(false)
  })

  it('resolves .m files as matlab when MATLAB project/change markers are present', () => {
    for (const marker of [
      'data.mat',
      'live.mlx',
      'model.slx',
      'plant.mdl',
      'train.asv',
      'app.mlapp',
    ]) {
      expect(
        iconId(manifest, 'src/train.m', 'file', {
          contextPaths: ['src/train.m', `assets/${marker}`],
        }),
        marker,
      ).toBe('matlab')
    }

    // MATLAB figure file alongside .m with no Objective-C markers resolves to matlab.
    expect(
      iconId(manifest, 'plot_results.m', 'file', {
        contextPaths: ['plot_results.m', 'plot_results.fig'],
      }),
    ).toBe('matlab')

    // Reserved MATLAB filenames and package/class folders resolve to matlab even standalone.
    expect(iconId(manifest, 'startup.m', 'file')).toBe('matlab')
    expect(iconId(manifest, 'toolbox/Contents.m', 'file')).toBe('matlab')
    expect(iconId(manifest, 'src/+signal/filter.m', 'file')).toBe('matlab')
    expect(iconId(manifest, 'src/@Matrix/Matrix.m', 'file')).toBe('matlab')

    // MATLAB + MEX C helper (.c + .h pair) still resolves .m to matlab.
    expect(
      iconId(manifest, 'run_sim.m', 'file', {
        contextPaths: ['run_sim.m', 'mex_fast.c', 'mex_fast.h', 'params.mat'],
      }),
    ).toBe('matlab')
  })

  it('resolves .m files as objective-c when Objective-C / Apple markers are present', () => {
    // Direct .h header pair in same folder.
    expect(
      iconId(manifest, 'Classes/AppDelegate.m', 'file', {
        contextPaths: ['Classes/AppDelegate.m', 'Classes/AppDelegate.h'],
      }),
    ).toBe('objective-c')

    // Apple / Objective-C project files and folders.
    for (const marker of [
      'Bridge.mm',
      'App.xcodeproj/project.pbxproj',
      'SDK.podspec',
      'Podfile',
      'Package.swift',
      'App.swift',
      'Main.storyboard',
      'Info.plist',
    ]) {
      expect(
        iconId(manifest, 'Sources/Helper.m', 'file', {
          contextPaths: ['Sources/Helper.m', marker],
        }),
        marker,
      ).toBe('objective-c')
    }

    // Folder-level .xcodeproj marker from project folder list.
    expect(
      iconId(manifest, 'Sources/View.m', 'file', {
        contextFolders: ['Demo.xcodeproj'],
      }),
    ).toBe('objective-c')

    // Objective-C category naming (`ClassName+Category.m`) is invalid in MATLAB.
    expect(iconId(manifest, 'NSString+Trim.m', 'file')).toBe('objective-c')
  })

  it('disambiguates mixed repositories by narrowest directory scope and falls back to generic file icon when ambiguous', () => {
    const projectIndex = buildMContextIndex([
      'ios/AppDelegate.m',
      'ios/AppDelegate.h',
      'ios/Utils.m',
      'matlab/sim.m',
      'matlab/sub/fit.m',
      'matlab/data.mat',
    ])

    expect(iconId(manifest, 'ios/AppDelegate.m', 'file', { mContext: projectIndex })).toBe(
      'objective-c',
    )
    expect(iconId(manifest, 'ios/Utils.m', 'file', { mContext: projectIndex })).toBe('objective-c')
    expect(iconId(manifest, 'matlab/sim.m', 'file', { mContext: projectIndex })).toBe('matlab')
    expect(iconId(manifest, 'matlab/sub/fit.m', 'file', { mContext: projectIndex })).toBe('matlab')

    // Pure ambiguous .m with zero context or only generic files falls back to generic file icon
    // instead of mislabeling MATLAB code as blue Objective-C C.
    expect(iconId(manifest, 'script.m', 'file')).toBe(manifest.file)
    expect(
      iconId(manifest, 'train.m', 'file', {
        contextPaths: ['train.m', 'helper.m', 'README.md'],
      }),
    ).toBe(manifest.file)

    // Mathematica projects with .nb/.wl stay generic (never mislabeled as MATLAB or Objective-C).
    expect(
      iconId(manifest, 'algebra.m', 'file', {
        contextPaths: ['algebra.m', 'demo.nb'],
      }),
    ).toBe(manifest.file)
  })

  it('normalizes Windows and remote host paths against projectPath when resolving .m files', () => {
    const winProject = 'C:\\Users\\dev\\matlab-proj'
    const projectIndex = buildMContextIndex(['src/data.mat', 'src/train.m'])
    expect(
      iconId(manifest, 'C:\\Users\\dev\\matlab-proj\\src\\train.m', 'file', {
        projectPath: winProject,
        mContext: projectIndex,
      }),
    ).toBe('matlab')

    const remoteProject = 'kettu-host:0123456789abcdef0123456789abcdef:/srv/ios-app'
    const remoteIndex = buildMContextIndex(['Sources/App.h'])
    expect(
      disambiguateMFile(
        'kettu-host:0123456789abcdef0123456789abcdef:/srv/ios-app/Sources/App.m',
        remoteIndex,
        remoteProject,
      ),
    ).toBe('objective-c')
  })
})
