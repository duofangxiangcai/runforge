import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'
import { builtinModules } from 'module'
import { join } from 'path'

const backendRoot = join(__dirname, '..')

interface PackageManifest {
  dependencies: Record<string, string>
  devDependencies: Record<string, string>
}

function manifest(): PackageManifest {
  const raw: unknown = JSON.parse(readFileSync(join(backendRoot, 'package.json'), 'utf8'))
  const parsed = raw as {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }
  return { dependencies: parsed.dependencies ?? {}, devDependencies: parsed.devDependencies ?? {} }
}

function sourceFiles(): string[] {
  const out = execFileSync('git', ['ls-files', 'src'], { cwd: backendRoot, encoding: 'utf8' })
  return out
    .split('\n')
    .filter((f) => f.endsWith('.ts'))
    .filter((f) => !f.endsWith('.spec.ts') && !f.endsWith('.e2e-spec.ts'))
    .filter((f) => !f.includes('/testing/') && !f.includes('__tests__'))
}

const valueImport = /^\s*import\s+(?!type\s)[^;]*?from\s+'([^']+)'/gm
const requireCall = /require\('([^']+)'\)/g

function packageName(specifier: string): string | null {
  if (specifier.startsWith('.') || specifier.startsWith('/')) return null
  const parts = specifier.split('/')
  const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
  if (builtinModules.includes(name) || name.startsWith('node:')) return null
  return name
}

describe('runtime dependencies', () => {
  it('resolves every package the shipped code imports from dependencies, not devDependencies', () => {
    const { dependencies, devDependencies } = manifest()
    const offenders: string[] = []
    for (const file of sourceFiles()) {
      const text = readFileSync(join(backendRoot, file), 'utf8')
      const specifiers = [
        ...[...text.matchAll(valueImport)].map((m) => m[1]),
        ...[...text.matchAll(requireCall)].map((m) => m[1]),
      ]
      for (const specifier of specifiers) {
        const name = packageName(specifier)
        if (name === null || name in dependencies) continue
        if (name in devDependencies) offenders.push(`${file}: ${name}`)
      }
    }
    expect(offenders).toEqual([])
  })
})
