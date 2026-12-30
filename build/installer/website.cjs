'use strict'

const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { cp, lstat, readFile, readdir, stat, unlink } = require('node:fs/promises')
const path = require('node:path')
const { extractFile, listPackage } = require('@electron/asar')
const { Arch } = require('builder-util')

const builder = path.dirname(require.resolve('app-builder-lib/package.json'))
const templateDir = path.join(builder, 'templates/nsis')
const hashes = {
  'templates/nsis/installer.nsi': '8811964416d122612c3e7601728af5d3f998d677918df829a4e8b4c739c8b9f8',
  'templates/nsis/installSection.nsh': '74c4dbb4163cdd90ca4850b75d304e916235c882d6af7b5cdad63bffbc977072',
  'templates/nsis/include/installer.nsh': '0e319437dd01dcbf911f3f48f664fde0cefbaef704f1cdb1739f63d563f5d4a0',
  'templates/nsis/uninstaller.nsh': '9ee2dac4593478083e8aa6f8487287ce9401006ccd50ecc538871d133ea4a42c',
  'templates/nsis/include/extractAppPackage.nsh': 'e4174388a0f7a1df0b85a0742aa1ea7a4b2b18f9f29dccd6ef10a66212f68148',
  'templates/nsis/common.nsh': '281e8071663d2ef3e9f00bb27e6ef09d2c2b52b85458da07082f2b186100e259',
  'templates/nsis/multiUser.nsh': '9aca256695c289ec8a875143101fae8c6236bc8c6a7cf369bbe8b4986e09c9cb',
  'templates/nsis/multiUserUi.nsh': 'f7a4524244e68dc0782a759e076e5e55fadef0f22bbccf33100a4ab59d69c066',
  'templates/nsis/assistedInstaller.nsh': '8aa1230e9717b428664d613fcc5c6a060883410b34cb7853b517fe11b4ee0a76',
  'out/targets/nsis/NsisTarget.js': '43a6cb5c64b0f0f889bc9dd9d66fa351e5294cd6a7baedfa834c0067fd123372',
  'out/targets/nsis/nsisUtil.js': 'fca86cb65c9a9e63744204379cad053ad14b774bff4f33eafec797227dd0dbf1',
}
const normalize = text => text.replaceAll('\r\n', '\n')
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const graphicsDll = 'd3dcompiler_47.dll'
const removedBinaries = /^(?:(?:d3dcompiler_47|nsis7z|winshell|nsisunz)\.dll|elevate\.exe)$/i
const replacementFiles = ['index.cjs', 'package.json']
const replacementDir = path.join(__dirname, '../updater-lazy')

function verifiedTemplates() {
  assert.equal(require('app-builder-lib/package.json').version, '26.15.3')
  return Object.fromEntries(Object.entries(hashes).map(([file, hash]) => {
    const source = normalize(readFileSync(path.join(builder, file), 'utf8'))
    assert.equal(sha256(source), hash, `Review changed electron-builder input ${file}`)
    return [path.relative(templateDir, path.join(builder, file)).replaceAll('\\', '/'), source]
  }))
}

function installerSource(script, base) {
  const installerMacros = base['include/installer.nsh']
    .replace('!include "extractAppPackage.nsh"', '')
    .replace('!insertmacro extractEmbeddedAppPackage', '!insertmacro slipUpExtractApp')
    .replace(/WinShell::SetLnkAUMI ("[^"]+") "\$\{APP_ID\}"/g, 'Push $1\n      Call SlipUpSetShortcutId')
    .replace(/(Rename \$old(\w+)Link \$new\2Link)\n\s*WinShell::UninstShortcut ("[^"]+")/g,
      'Push $3\n      Call SlipUpUnpin\n      $1')
  const sections = base['installSection.nsh'].replace('!include installer.nsh', () => installerMacros)
  const uninstall = base['uninstaller.nsh']
    .replace('WinShell::UninstAppUserModelId "${APP_ID}"', 'Call un.SlipUpClearJumpList')
    .replace(/WinShell::UninstShortcut ("[^"]+")/g, 'Push $1\n      Call un.SlipUpUnpin')
  assert.ok(normalize(script).endsWith(base['installer.nsi']), 'Expected the upstream installer entry point')
  const result = normalize(script)
    .replace('Section "install" INSTALL_SECTION_ID', () =>
      `!include "${path.join(__dirname, 'shell.nsh')}"\n!include "${path.join(__dirname, 'payload.nsh')}"\nSection "install" INSTALL_SECTION_ID`)
    .replace('!include "installSection.nsh"', () => sections)
    .replace('!include "uninstaller.nsh"', () => uninstall)
  assert.doesNotMatch(result, /(?:WinShell|nsis7z|nsisunz)::|!include[^\n]*extractAppPackage/i)
  return result
}

function assertReplacement(archive, files) {
  const local = files.filter(file => /(?:^|\/)node_modules\/lazy-val\//.test(file))
  assert.deepEqual(local.sort(), replacementFiles.map(file => `node_modules/lazy-val/${file}`))
  for (const file of replacementFiles) {
    assert.deepEqual(extractFile(archive, path.join('node_modules', 'lazy-val', file)),
      readFileSync(path.join(replacementDir, file)), `Unexpected packaged lazy-val ${file}`)
  }
}

async function assertPayload(dir, fixture) {
  const archive = path.join(dir, 'resources', 'app.asar')
  const files = listPackage(archive).map(file => file.slice(1).replaceAll('\\', '/'))
  for (const file of files) assert.doesNotMatch(path.posix.basename(file), removedBinaries)
  if (!fixture) assertReplacement(archive, files)
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    assert.doesNotMatch(entry.name, removedBinaries)
    assert.ok(!entry.isSymbolicLink(), `Unexpected link in installer payload: ${entry.name}`)
    assert.notEqual(entry.name.toLowerCase(), 'lazy-val', 'Unexpected unpacked lazy-val directory')
  }
  assert.ok((await stat(path.join(dir, 'ffmpeg.dll'))).isFile())
}

async function configureInstaller(context, fixture = false) {
  const target = context.targets.find(item => item.name === 'nsis')
  if (context.electronPlatformName !== 'win32' || !target) return
  const { NsisTarget } = require('app-builder-lib/out/targets/nsis/NsisTarget')
  assert.ok(target instanceof NsisTarget && context.arch === Arch.x64, 'Expected the x64 NSIS target')
  const base = verifiedTemplates()
  const { options } = target
  assert.ok(options.oneClick === false && options.unicode !== false && options.packElevateHelper === false &&
    options.differentialPackage !== false && options.warningsAsErrors !== false &&
    options.preCompressedFileExtensions.length === 0 &&
    !options.include && !options.script && !options.useZip, 'Unexpected NSIS configuration')
  const compilerDll = path.join(context.appOutDir, graphicsDll)
  assert.ok((await lstat(compilerDll)).isFile(), 'Expected a regular Electron DLL')
  assert.equal(sha256(await readFile(compilerDll)), '289767b49dc8525bce262ea06fee4ef9fced2e131a55b25654ce871c1f0498b2',
    'Unexpected Electron d3dcompiler_47.dll')

  let payload = context.appOutDir
  if (context.targets.length === 1) {
    await unlink(compilerDll)
    await assertPayload(payload, fixture)
  } else {
    // The other targets share win-unpacked. Use a private NSIS tree after the
    // builder signs/edits the shared application executable.
    const build = target.build.bind(target)
    target.build = async (appOutDir, arch) => {
      payload = await context.packager.info.tempDirManager.createTempDir({ prefix: 'website-nsis' })
      await cp(appOutDir, payload, { recursive: true, filter: file => file !== compilerDll })
      await assertPayload(payload, fixture)
      return build(payload, arch)
    }
  }

  const execute = target.executeMakensis.bind(target)
  target.executeMakensis = async (defines, commands, script) => {
    assert.ok(defines.APP_64 && !defines.APP_32 && !defines.APP_ARM64 && !defines.APP_PACKAGE_URL)
    const uninstallerPass = Object.hasOwn(defines, 'BUILD_UNINSTALLER')
    // Keep APP_64 for the upstream architecture and Program Files checks.
    // The upstream intermediate 7z still supplies the size estimate. It is
    // never embedded. The first pass uses zlib and contains only the uninstaller.
    await execute({ ...defines, APP_64: null, SLIPUP_PAYLOAD_DIR: payload },
      uninstallerPass ? commands : { ...commands, SetCompressor: 'lzma' },
      installerSource(script, base))
    if (!uninstallerPass && !fixture) {
      const installer = commands.OutFile.replace(/^"|"$/g, '')
      const { size } = await stat(installer)
      assert.ok(size <= 90 * 1024 ** 2, `Website installer is ${size} bytes (90 MiB limit)`)
    }
  }
}

module.exports = context => configureInstaller(context)
module.exports.configureInstaller = configureInstaller
module.exports.assertPayload = assertPayload
