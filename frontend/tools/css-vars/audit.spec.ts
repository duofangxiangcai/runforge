/**
 * @vitest-environment node
 */
// The C4 audit itself needs a vite build, so it runs by hand (see audit.mjs). This spec pins the
// parsing it rests on, on a throwaway src + dist pair.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { audit, declaredVars, inlineVars, usedVars } from './audit.mjs'

let root = ''
afterEach(() => root && rmSync(root, { recursive: true, force: true }))

function tree(files: Record<string, string>): string {
  root = mkdtempSync(join(tmpdir(), 'css-vars-'))
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

describe('C4 CSS variable audit', () => {
  it('reads uses with and without a fallback, ignoring comments', () => {
    expect(
      usedVars('a { color: var(--a); margin: var( --b , 4px) } /* var(--c) */ <!-- var(--d) -->'),
    ).toEqual([
      { name: '--a', fallback: false },
      { name: '--b', fallback: true },
    ])
  })

  it('reads declarations under any selector, not values that merely mention a name', () => {
    const css = 'html.theme-light{--x:1px;--y: var(--z)}@layer ep{:root{--el-a:2px}}'
    expect([...declaredVars(css)].sort()).toEqual(['--el-a', '--x', '--y'])
  })

  it('counts a style binding and setProperty as a definition', () => {
    const text = `:style="{ '--kb-tree-w': w + 'px' }" el.style.setProperty('--h', '1px')`
    expect([...inlineVars(text)].sort()).toEqual(['--h', '--kb-tree-w'])
  })

  it('splits undefined names from those that always fall back', () => {
    const dir = tree({
      'dist/assets/a.css': ':root{--ok:1px}',
      'src/A.vue': '<style>.a{width:var(--ok);height:var(--gone);top:var(--soft, 0)}</style>',
      'src/b.css': '.b{left:var(--gone, 1px)}',
      'src/A.spec.ts': 'var(--ignored)',
    })
    const result = audit(join(dir, 'src'), join(dir, 'dist'))
    expect(result.undefinedVars).toEqual([
      { name: '--gone', files: ['A.vue', 'b.css'], bare: true },
    ])
    expect(result.fallbackOnly).toEqual([{ name: '--soft', files: ['A.vue'], bare: false }])
  })
})
