import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire, isBuiltin } from 'node:module'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { mainViteConfig } from '../vite.config.ts'

const require = createRequire(import.meta.url)
const { TmpDir } = require('builder-util')
const { Platform } = require('app-builder-lib/out/core')
const { getMainFileMatchers, getNodeModuleFileMatcher } = require('app-builder-lib/out/fileMatcher')
const {
  computeFileSets, computeNodeModuleFileSets, getDestinationPath,
} = require('app-builder-lib/out/util/appFileCopier')

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '')
const destination = path.join(root, 'release', 'win-unpacked', 'resources', 'app')
const websiteDependency = '@netlify/blobs'
const manifest = readManifest(root)
const relative = (base, file) => path.relative(base, file).split(path.sep).join('/')

function readManifest(dir) {
  return JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'))
}

// Resolve the installed package directory from the importer, even if the package
// exports map hides its manifest. Keep different installed copies distinct.
function resolvePackage(from, name, optional = false) {
  const resolveFrom = createRequire(path.join(from, 'package.json'))
  for (const search of resolveFrom.resolve.paths(name) ?? []) {
    const dir = path.join(search, name)
    if (existsSync(path.join(dir, 'package.json'))) return realpathSync(dir)
  }
  assert.ok(optional, `Cannot resolve ${name} from ${relative(root, from)}`)
}

function closure(roots) {
  const visited = new Set()
  function visit(dir) {
    if (!dir || visited.has(dir)) return
    visited.add(dir)
    const { dependencies, optionalDependencies, peerDependencies, peerDependenciesMeta } = readManifest(dir)
    for (const name of Object.keys({ ...peerDependencies, ...dependencies, ...optionalDependencies })) {
      const optional = Object.hasOwn(optionalDependencies ?? {}, name)
        || (!Object.hasOwn(dependencies ?? {}, name) && peerDependenciesMeta?.[name]?.optional === true)
      visit(resolvePackage(dir, name, optional))
    }
  }
  for (const dir of roots) visit(dir)
  return visited
}

function desktopImports(directory) {
  const dir = path.join(root, directory)
  const roots = new Set()
  let scanned = 0
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.[cm]?[jt]sx?$/.test(entry.name) || /\.test\.[cm]?[jt]sx?$/.test(entry.name)) continue
    ++scanned
    const file = path.join(entry.parentPath, entry.name)
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
    function add(specifier) {
      assert.ok(specifier && ts.isStringLiteralLike(specifier), `Review computed module load in ${file}`)
      const name = specifier.text
      if (isBuiltin(name) || name === 'electron') return
      if (name.startsWith('.') || path.isAbsolute(name)) {
        const target = path.resolve(path.dirname(file), name)
        const installed = target.match(/^(.*[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?[^\\/]+)(?:[\\/]|$)/)
        if (installed) roots.add(realpathSync(installed[1]))
        return
      }
      const packageName = name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/')
      roots.add(resolvePackage(path.dirname(file), packageName))
    }
    function walk(node) {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
        add(node.moduleSpecifier)
      } else if (ts.isExternalModuleReference(node)) {
        add(node.expression)
      } else if (ts.isCallExpression(node)) {
        const callee = node.expression.getText(source)
        if (['import', 'require', 'require.resolve', 'module.require'].includes(callee)) add(node.arguments[0])
      }
      ts.forEachChild(node, walk)
    }
    walk(source)
  }
  assert.ok(scanned, `No JavaScript or TypeScript scanned in ${directory}`)
  return roots
}

async function fileSets(config, tempDirManager) {
  const info = {
    appDir: root,
    projectDir: root,
    config,
    buildResourcesDir: config.directories.buildResources,
    nodePackageName: manifest.name,
    tempDirManager,
    getWorkspaceRoot: async () => root,
    getPackageManager: async () => 'npm',
    appInfo: { type: manifest.type },
    debugLogger: { isEnabled: false },
  }
  const packager = { info, config, platform: Platform.WINDOWS }
  const macro = value => value
  const win = config.win
  const main = getMainFileMatchers(root, destination, macro, win, packager, path.join(root, 'release'), false)
  const modules = getNodeModuleFileMatcher(root, destination, macro, win, info)
  return {
    app: await computeFileSets(main, null, packager, false),
    modules: await computeNodeModuleFileSets(packager, modules),
  }
}

function packagedFiles(sets) {
  return sets.flatMap(set => set.files.map(file => relative(destination, getDestinationPath(file, set)))).sort()
}

function packageId(dir) {
  const { name, version } = readManifest(dir)
  return `${name}@${version}`
}

test('desktop file filters remove the Netlify-only closure and replace the updater lazy module', async () => {
  assert.ok(Object.hasOwn(manifest.dependencies, websiteDependency), 'Keep the website dependency installed')
  const website = closure([resolvePackage(root, websiteDependency)])
  const runtime = Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })
    .filter(name => name !== websiteDependency)
    .map(name => resolvePackage(root, name, Object.hasOwn(manifest.optionalDependencies ?? {}, name)))
  const retained = closure([...runtime, ...desktopImports('electron'), ...desktopImports('shared'), ...desktopImports('dist-electron')])
  // The builder deduplicates by name and version and can source a hoisted copy
  // from a different installed directory. Protect shared identities as well.
  const retainedIds = new Set([...retained].map(packageId))
  const exclusive = new Set([...website].map(packageId).filter(id => !retainedIds.has(id)))
  assert.ok(exclusive.has(packageId(resolvePackage(root, websiteDependency))), 'Desktop now reaches the website dependency')

  // Use the pinned builder's npm collector, hoisting and file matching without
  // invoking a build or starting Electron. Compare every selected file.
  const originalOffline = process.env.npm_config_offline
  process.env.npm_config_offline = 'true'
  const tmp = new TmpDir()
  try {
    const config = manifest.build
    const baseline = await fileSets({ ...config, files: ['dist/**/*', 'dist-electron/**/*', 'package.json'] }, tmp)
    const actual = await fileSets(config, tmp)
    const removed = new Set([...exclusive, 'lazy-val@1.0.5'])
    const excludedSets = baseline.modules.filter(set => removed.has(packageId(set.src)))
    const keptSets = baseline.modules.filter(set => !removed.has(packageId(set.src)))
    assert.deepEqual(new Set(excludedSets.map(set => packageId(set.src))), removed)
    assert.ok(excludedSets.every(set => set.files.length > 0))
    const packageRoots = sets => sets.map(set => relative(destination, set.destination)).sort()
    assert.deepEqual(packageRoots(actual.modules.filter(set => set.files.length)), packageRoots(keptSets))
    assert.deepEqual(packagedFiles(actual.modules), packagedFiles(keptSets))
    const appFiles = packagedFiles(baseline.app)
    assert.ok(appFiles.includes('dist/index.html') && appFiles.includes('dist-electron/main.js'),
      'The existing desktop build output is required')
    assert.deepEqual(packagedFiles(actual.app), [
      ...appFiles, 'node_modules/lazy-val/index.cjs', 'node_modules/lazy-val/package.json',
    ].sort())
    const replacement = actual.app.find(set => set.destination === path.join(destination, 'node_modules/lazy-val'))
    assert.equal(replacement.src, path.join(root, 'build/updater-lazy'))
    const resolveBuilder = createRequire(require.resolve('app-builder-lib'))
    assert.equal(resolveBuilder('lazy-val/package.json').version, '1.0.5')
    console.log(`${excludedSets.length - 1} Netlify-only package copies removed, one lazy module replaced.`)
  } finally {
    if (originalOffline === undefined) delete process.env.npm_config_offline
    else process.env.npm_config_offline = originalOffline
    await tmp.cleanup()
  }
})

// The packaged node_modules list says nothing about code compiled into main.js and the renderer.
test('every package compiled into the app has a notice and no removed package is compiled in', async () => {
  const { build, loadConfigFromFile } = await import('vite')
  const bundled = new Set()
  const collect = {
    name: 'collect-bundled-packages',
    generateBundle(_, bundle) {
      for (const chunk of Object.values(bundle)) for (const [id, { renderedLength }] of Object.entries(chunk.modules ?? {})) {
        const dir = id.replace(/^\0/, '').replaceAll('\\', '/').match(/^(.*\/node_modules\/(?:@[^/]+\/)?[^/?]+)/)?.[1]
        if (dir && renderedLength) bundled.add(packageId(dir))
      }
    },
  }
  const { config } = await loadConfigFromFile({ command: 'build', mode: 'production' }, path.join(root, 'vite.config.ts'))
  const { plugins, ...shared } = config
  const common = { root, configFile: false, logLevel: 'error' }
  await build({ ...common, ...shared, plugins: [plugins[0], collect], build: { write: false } })
  const main = mainViteConfig
  assert.match(readFileSync(path.join(root, 'vite.config.ts'), 'utf8'), /main: \{\s*entry: 'electron\/main\.ts',\s*vite: mainViteConfig,\s*\}/, 'The real main build must use mainViteConfig')
  await build({ ...common, ...main, plugins: [collect], ssr: undefined, build: {
    ...main.build, write: false, minify: false, lib: { entry: path.join(root, 'electron/main.ts'), formats: ['es'] },
    rollupOptions: { external: id => id === 'electron' || isBuiltin(id) },
  } })
  assert.ok(['electron-updater', 'react-dom'].every(name => [...bundled].some(id => id.startsWith(name + '@'))), 'Bundles were not inspected')
  assert.ok(![...bundled].some(id => id.startsWith('lazy-val@')), 'npm lazy-val is compiled in')
  const notices = readFileSync(path.join(root, 'build/notices/THIRD_PARTY_NOTICES.txt'), 'utf8')
  const entries = new Set([...notices.matchAll(/^## (?:main:)?npm:(.+?)\r?$/gm)].map(match => match[1]))
  assert.deepEqual([...bundled].filter(id => !entries.has(id)).sort(), [], 'Compiled-in packages without a notice')
  console.log(`${bundled.size} compiled-in npm packages have notices.`)
})

test('the local Lazy caches a successful creator and accepts explicit values', () => {
  const { Lazy } = require('../build/updater-lazy')
  let calls = 0
  const derived = new Lazy(() => { calls++; return undefined })
  assert.equal(derived.hasValue, false)
  assert.equal(derived.value, undefined)
  assert.equal(derived.hasValue, true)
  assert.equal(derived.value, undefined)
  assert.equal(calls, 1)
  derived.value = false
  assert.equal(derived.value, false)
  const assigned = new Lazy(() => assert.fail('assigned value must bypass the creator'))
  assigned.value = undefined
  assert.equal(assigned.hasValue, true)
  assert.equal(assigned.value, undefined)
})
