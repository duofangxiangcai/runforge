#!/usr/bin/env node
// Replaces every `brace-expansion` copy vendored under a global npm prefix with the fixed release
// of its own major line (CVE-2026-102276 and CVE-2026-102278, both HIGH, Trivy gate). The same
// mechanism also lifts npm's vendored `undici` to 6.29.1 (CVE-2026-19534, CVE-2026-109383,
// CVE-2026-109869, CVE-2026-87018, all HIGH): same kind of vendored copy, same-major bump, so it
// lives in this script rather than in a second one.
//
// Why a script and not `overrides`: these copies live in npm's OWN tree (/usr/local/lib/node_modules/
// npm/node_modules/...), which nothing in package-lock.json reaches, and `npm install` inside that
// tree aborts on the unpublished `@npmcli/docs` workspace. So the fixed tarball is `npm pack`ed and
// unpacked over the vendored directory, same-major only. A copy that is already at or above the
// fixed release is left alone, so the script keeps working after npm vendors a fixed version.
//
// Usage: node patch-vendored-brace-expansion.js [global node_modules dir]
'use strict'
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const FIXED = {
  'brace-expansion': { 1: '1.1.20', 2: '2.1.6', 3: '3.0.8', 5: '5.0.11' },
  undici: { 6: '6.29.1' },
}
const root = process.argv[2] || '/usr/local/lib/node_modules'

const parse = (v) => v.split('.').map((n) => parseInt(n, 10))
const lessThan = (a, b) => {
  const [x, y] = [parse(a), parse(b)]
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i]
  return false
}

function* findCopies(dir, name) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const full = path.join(dir, entry.name)
    if (entry.name === name && path.basename(dir) === 'node_modules') yield full
    yield* findCopies(full, name)
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brace-'))
let patched = 0
for (const [name, byMajor] of Object.entries(FIXED)) {
  for (const dir of findCopies(root, name)) {
    const { version } = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
    const fixed = byMajor[parseInt(version, 10)]
    if (!fixed) throw new Error(`${name} ${version} at ${dir}: no fixed release known for this major`)
    if (!lessThan(version, fixed)) continue
    const tgz = execFileSync('npm', ['pack', `${name}@${fixed}`, '--silent', '--pack-destination', tmp], {
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
      .pop()
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir, { recursive: true })
    execFileSync('tar', ['-xzf', path.join(tmp, tgz), '-C', dir, '--strip-components=1'])
    console.log(`${name} ${version} -> ${fixed} at ${dir}`)
    patched++
  }
}
fs.rmSync(tmp, { recursive: true, force: true })
console.log(`patched ${patched} vendored cop${patched === 1 ? 'y' : 'ies'} under ${root}`)
