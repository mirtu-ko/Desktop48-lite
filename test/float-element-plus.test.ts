import { readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// 播放窗有独立的启动链与 Element Plus 清单，两清单会漂移：播放器里新写一个 `<el-x>`
// 忘了登记，运行时只是空标签 + console 警告。这里从 `FloatPlayer.vue` 走 import 图做双向差集。

const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** 取源码里的清单键名：那两个插件模块引了 `.css`，node 环境的 vitest 解不了，import 会直接炸。 */
function componentNamesOf(relativePath: string): string[] {
  const source = readFileSync(join(ROOT, relativePath), 'utf8')
  const start = source.indexOf('COMPONENTS = {')
  expect(start).toBeGreaterThan(-1)
  const block = source.slice(start, source.indexOf('}', start))
  return [...block.matchAll(/^ {2}(El\w+),/gm)].map(match => match[1])
}

const ALIASES: [string, string][] = [
  ['@renderer/', 'src/renderer/src/'],
  ['@common/', 'src/common/'],
  ['@preload/', 'src/preload/'],
]

const CANDIDATE_SUFFIXES = ['', '.ts', '.vue', '.js', '/index.ts', '/index.vue']

function resolveSpecifier(specifier: string, fromFile: string): string | null {
  let base: string | null = null
  for (const [alias, dir] of ALIASES) {
    if (specifier.startsWith(alias)) {
      base = join(ROOT, dir, specifier.slice(alias.length))
      break
    }
  }
  if (!base) {
    if (!specifier.startsWith('.'))
      return null
    base = resolve(dirname(fromFile), specifier)
  }
  for (const suffix of CANDIDATE_SUFFIXES) {
    const candidate = base + suffix
    try {
      if (statSync(candidate).isFile())
        return candidate
    }
    catch {
      // 不存在就试下一个后缀
    }
  }
  return null
}

/** 从入口走完整个 import 图，返回闭包内全部文件。 */
function importClosure(entry: string): string[] {
  const seen = new Set<string>()
  const stack = [entry]
  while (stack.length) {
    const file = stack.pop()!
    if (seen.has(file))
      continue
    seen.add(file)
    const source = readFileSync(file, 'utf8')
    for (const match of source.matchAll(/(?:from\s*|import\s*\(\s*)['"]([^'"]+)['"]/g)) {
      const resolved = resolveSpecifier(match[1], file)
      if (resolved)
        stack.push(resolved)
    }
  }
  return [...seen]
}

/** `<el-carousel-item` → `ElCarouselItem` */
function toComponentName(tag: string): string {
  return 'El' + tag
    .replace(/^el-/, '')
    .split('-')
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')
}

function templateComponentsOf(files: string[]): Set<string> {
  const used = new Set<string>()
  for (const file of files) {
    if (!file.endsWith('.vue'))
      continue
    for (const match of readFileSync(file, 'utf8').matchAll(/<el-[a-z][a-z-]*/g))
      used.add(toComponentName(match[0].slice(1)))
  }
  return used
}

const FLOAT_ENTRY = join(ROOT, 'src/components/floats/FloatPlayer.vue')

describe('浮窗 Element Plus 清单', () => {
  it('闭包里用到的 <el-x> 与 FLOAT_ELEMENT_COMPONENTS 一一对应', () => {
    const used = templateComponentsOf(importClosure(FLOAT_ENTRY))
    expect([...used].sort()).toEqual(componentNamesOf('src/renderer/src/plugins/element-plus-float.ts').sort())
  })

  it('浮窗清单是主窗清单的子集：不允许出现只在浮窗注册的组件', () => {
    const main = new Set(componentNamesOf('src/renderer/src/plugins/element-plus.ts'))
    const orphans = componentNamesOf('src/renderer/src/plugins/element-plus-float.ts').filter(name => !main.has(name))
    expect(orphans).toEqual([])
  })

  it('播放窗入口不静态引用主窗的启动链与 App', () => {
    const entry = readFileSync(join(ROOT, 'src/bootstrap-float.ts'), 'utf8')
    expect(entry).not.toMatch(/from '\.\/App\.vue'/)
    expect(entry).not.toMatch(/from '\.\/router'/)
    expect(entry).not.toMatch(/plugins\/element-plus'/)
    expect(readFileSync(join(ROOT, 'src/bootstrap.ts'), 'utf8')).not.toMatch(/startFloat/)
  })
})
