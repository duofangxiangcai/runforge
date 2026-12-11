import { runIdempotentDdl, type DdlRunner } from '../../core/db/ddl'

// Schema aggregator. Every component declares its own tables in its own `<component>.schema.ts` by
// calling `registerSchema` at module top level; EngineShellModule applies every registered unit once
// at boot, in dependency order, through `runIdempotentDdl` (no migration framework, same as the rest
// of the backend). See README.md in this directory for the contract other components rely on.

export interface SchemaUnit {
  // Unique name, `<component>` or `<component>.<part>` (e.g. 'eng', 'ext.outbox', 'vex.views').
  readonly name: string
  // Units whose tables/types this unit references (foreign keys, views, triggers). Must be registered
  // too, or applySchemas throws: a missing dependency is a wiring bug, not something to skip.
  readonly dependsOn?: readonly string[]
  // Executed in order, one runIdempotentDdl each. Every statement must be idempotent by itself
  // (`create table if not exists`, `create or replace view`, `alter table ... add column if not exists`,
  // `do $$ ... exception when duplicate_object ...`). Never run inside a transaction.
  readonly statements: readonly string[]
}

const units = new Map<string, SchemaUnit>()

export function registerSchema(unit: SchemaUnit): SchemaUnit {
  if (!/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)*$/.test(unit.name)) {
    throw new Error(`schema unit name "${unit.name}" must look like "<component>[.<part>]"`)
  }
  if (units.has(unit.name)) throw new Error(`schema unit "${unit.name}" registered twice`)
  units.set(unit.name, unit)
  return unit
}

export function registeredSchemas(): SchemaUnit[] {
  return [...units.values()]
}

// Dependency order (Kahn), ties broken by registration order so the result is deterministic.
// With `only`, returns just those units plus everything they transitively depend on.
export function schemaOrder(only?: readonly string[]): SchemaUnit[] {
  const wanted = new Set<string>()
  const visit = (name: string, from: string | null): void => {
    const unit = units.get(name)
    if (!unit) {
      throw new Error(
        from
          ? `schema unit "${from}" depends on unregistered "${name}"`
          : `unknown schema unit "${name}"`,
      )
    }
    if (wanted.has(name)) return
    wanted.add(name)
    for (const dep of unit.dependsOn ?? []) visit(dep, name)
  }
  for (const name of only ?? units.keys()) visit(name, null)

  const ordered: SchemaUnit[] = []
  const done = new Set<string>()
  while (done.size < wanted.size) {
    const next = [...units.values()].find(
      (u) =>
        wanted.has(u.name) && !done.has(u.name) && (u.dependsOn ?? []).every((d) => done.has(d)),
    )
    if (!next) {
      const stuck = [...wanted].filter((n) => !done.has(n))
      throw new Error(`schema units form a dependency cycle: ${stuck.join(', ')}`)
    }
    done.add(next.name)
    ordered.push(next)
  }
  return ordered
}

// Applies the units in dependency order; returns the names applied. Idempotent: safe on every boot.
export async function applySchemas(runner: DdlRunner, only?: readonly string[]): Promise<string[]> {
  const ordered = schemaOrder(only)
  for (const unit of ordered) {
    for (const sql of unit.statements) {
      try {
        await runIdempotentDdl(runner, sql)
      } catch (err) {
        throw new Error(`schema unit "${unit.name}" failed: ${(err as Error).message}\n${sql}`, {
          cause: err,
        })
      }
    }
  }
  return ordered.map((u) => u.name)
}
