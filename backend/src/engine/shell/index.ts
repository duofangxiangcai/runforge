// Public surface of the runtime shell. Import from 'engine/shell' (this file), not the inner files.
// The Nest module is imported from './engine-shell.module' directly (app.module only).
export { registerSchema, registeredSchemas, schemaOrder, applySchemas } from './schema-registry'
export type { SchemaUnit } from './schema-registry'
export { CLOCK, DbClock, addSeconds } from './clock'
export type { Clock, DbTime, Queryable } from './clock'
export { notify, WakeHub } from './wake'
export type { WakeHandler } from './wake'
export { DrainLoop, DrainLoops, withTransaction } from './drain-loop'
export type { DrainSpec } from './drain-loop'
export { LoopRegistry, LATE_FACTOR } from './loop-registry'
export type { LoopState } from './loop-registry'
