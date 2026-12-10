# engine/shell — runtime shell

`EngineShellModule` (`@Global`, registered in `app.module.ts`). Import everything from
`engine/shell` (`index.ts`).

## Schema registry (contract other components rely on)

Each component declares its tables in its own `<component>.schema.ts`:

```ts
import { registerSchema } from '../../engine/shell'   // adjust the relative path

export const VEX_SCHEMA = registerSchema({
  name: 'vex',                       // unique; '<component>' or '<component>.<part>'
  dependsOn: ['eng'],                // units whose tables your FKs / views reference
  statements: [
    `create table if not exists visit_lease (...)`,
    `create index if not exists ...`,
    `create or replace view vex_visit_status as ...`,
  ],
})
```

Rules:

- Register at **module top level**, and make sure the file is loaded: import it (side-effect
  `import './vex.schema'`) from your Nest module file. Registration happens at require time, before
  Nest boots, so the order of files does not matter; `dependsOn` decides the execution order.
- `EngineShellModule.onModuleInit` runs `applySchemas(pool)`: every unit, dependency order (ties by
  registration order), each statement through `runIdempotentDdl` (DDL gate, race tolerant). It runs
  after `DatabaseModule.onModuleInit` (schema + gate) and before every other module's `onModuleInit`:
  Nest runs all `@Global` modules first, in scan order, and `AppModule` imports `EngineShellModule`
  right after `DatabaseModule`. Keep it there (importing it from your own module does not change the
  order of a global module).
- Every statement must be idempotent on its own and must not need a transaction. Change a table by
  appending `alter table ... add column if not exists ...`; never edit a shipped `create table`
  (the gate skips statements whose text was already applied).
- Missing dependency, duplicate name or a cycle throws at boot — wiring bugs, not skips.
- Selfchecks: `await applySchemas(pool, ['vex'])` applies `vex` plus its transitive dependencies only.

Unit names already taken: `eng` (run, run_history, hold, plan, plan_member, repeat_instance,
dispatch_hold, dispatch_deferral, throttle_usage, outbox, outbox_v, outbox_cancelled, outbox_resumed,
outbox_eng_execution), `la` (counter, counter_dedupe, budget_meter, deadline, remind_log), `swp`
(sweep_slot, sweep_source_health, webhook_inbox, webhook_hw, sweep_lease, sweep_read_usage),
`ext.drain` (effect_execution, effect_outcome, effect_outcome_v), `cap.waiting` (waiting_set) — all in
`engine-common.schema.ts`.
Owners extend them with their own units (e.g. `eng.views` with `dependsOn: ['eng']`), not by editing
this file.

## Clock

`@Inject(CLOCK) clock: Clock` — `now(tx?)` is DB time: `now()` (transaction time) when given a
transaction client, `clock_timestamp()` otherwise. Leases, heartbeats, Deadlines and Budgets use
this or SQL `now()`, never `Date.now()`.

## NOTIFY wake

- Producer: `await notify(tx, 'outbox', id)` inside the transaction that wrote the row (delivered on
  COMMIT, dropped on ROLLBACK). Payload is a hint (ids), ≤ 8000 bytes.
- Consumer: `wakeHub.subscribe('outbox', handler)`; one shared LISTEN connection, reconnects.
  Losing a notification costs one poll interval, so every consumer still polls.

## Drain loop

```ts
const loop = await drainLoops.start({
  name: 'ext.drain', intervalS: 5, liveness: true, wakeChannels: ['outbox'],
  step: async (signal) => withTransaction(pool, async (tx) => {
    const rows = await tx.query(`select ... for update skip locked limit 20`)
    ...
    return rows.rowCount ?? 0          // 0 = drained, loop sleeps until interval / wake
  }),
})
```

One step in flight per loop; steps repeat until 0 (cap `maxStepsPerTick`, default 100); a thrown
step is logged and retried next tick; stopped on module destroy. Each iteration ticks the watchdog.

## Loop watchdog registry

`LoopRegistry.registerLoop(name, intervalS, liveness)` / `tick(name)` / `snapshot()` (memory,
monotonic). `DrainLoops` registers and ticks for you; hand-written loops call it themselves.
HLT reads `snapshot()` (`lateBy > 0` = more than 3 × interval late) to raise `loop-stalled` and fail
`/livez` for `liveness: true` loops.
