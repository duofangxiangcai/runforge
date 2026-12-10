// CSS variable audit: every `var(--x)` written in src must resolve in the BUILT app CSS (the Vite
// build output: Element Plus styles plus our own CSS). A name is fine when some rule in the build
// declares it (any selector), when src sets it inline (`'--x': ...` in a style binding or
// `setProperty('--x', ...)`), or when every use of it carries a fallback.
//
// Usage: node tools/css-vars/audit.mjs <dist dir>   (exit 1 when a name is undefined)
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->/g, '')

/** Every `var(--x)` in the text, with whether that use has a fallback. */
export function usedVars(text) {
  return [...stripComments(text).matchAll(/var\(\s*(--[\w-]+)\s*(,)?/g)].map((m) => ({
    name: m[1],
    fallback: Boolean(m[2]),
  }))
}

/** Every custom property a stylesheet declares (`--x:` inside a rule). */
export function declaredVars(css) {
  return new Set([...stripComments(css).matchAll(/(?<![\w-])(--[\w-]+)\s*:/g)].map((m) => m[1]))
}

/** Custom properties src sets from script or a style binding: `'--x': ...` or `setProperty('--x'`. */
export function inlineVars(text) {
  return new Set(
    [...text.matchAll(/['"`](--[\w-]+)['"`]\s*[:,]/g)].map((m) => m[1]).filter(Boolean),
  )
}

function walk(dir, test, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name)
    if (entry.isDirectory()) walk(p, test, out)
    else if (test(entry.name)) out.push(p)
  }
  return out
}

/**
 * Undefined names, each with the files using it. `fallbackOnly` names are used only with a fallback:
 * they render, but always as the fallback, so they are reported apart rather than as failures.
 */
export function audit(srcDir, distDir) {
  const defined = new Set()
  for (const f of walk(distDir, (n) => n.endsWith('.css'))) {
    for (const v of declaredVars(readFileSync(f, 'utf8'))) defined.add(v)
  }
  const sources = walk(srcDir, (n) => /\.(vue|css|scss|ts)$/.test(n) && !n.endsWith('.spec.ts'))
  const uses = new Map()
  for (const f of sources) {
    const text = readFileSync(f, 'utf8')
    for (const v of inlineVars(text)) defined.add(v)
    for (const { name, fallback } of usedVars(text)) {
      const use = uses.get(name) ?? { files: new Set(), bare: false }
      use.files.add(relative(srcDir, f))
      use.bare ||= !fallback
      uses.set(name, use)
    }
  }
  const missing = [...uses]
    .filter(([name]) => !defined.has(name))
    .map(([name, use]) => ({
      name,
      files: [...use.files].sort((a, b) => Number(a > b) - Number(a < b)),
      bare: use.bare,
    }))
    .sort((a, b) => a.name.localeCompare(b.name))
  return {
    undefinedVars: missing.filter((m) => m.bare),
    fallbackOnly: missing.filter((m) => !m.bare),
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const distDir = process.argv[2]
  if (!distDir) {
    console.error('usage: node tools/css-vars/audit.mjs <dist dir>')
    process.exit(2)
  }
  const srcDir = fileURLToPath(new URL('../../src', import.meta.url))
  const { undefinedVars, fallbackOnly } = audit(srcDir, distDir)
  for (const { name, files } of fallbackOnly)
    console.log(`fallback only: ${name}  ${files.join(', ')}`)
  for (const { name, files } of undefinedVars)
    console.log(`UNDEFINED: ${name}  ${files.join(', ')}`)
  console.log(
    `C4: ${undefinedVars.length} undefined, ${fallbackOnly.length} defined nowhere but always used with a fallback`,
  )
  process.exit(undefinedVars.length ? 1 : 0)
}
