import * as vm from 'node:vm'

/**
 * The worker's real `process.env`, which is not the one a spec sees. Jest runs each test file in a
 * vm context whose `process.env` is a COPY of the worker's environment. `child_process` is a core
 * module of the worker, so a child spawned without an explicit `env` option inherits the worker's
 * real environment and never sees what the spec wrote into its copy; the variables libuv adds to a
 * Windows child's explicit env come from there too. `vm.runInThisContext` evaluates in the worker's
 * main context, where `process` is the real one. Outside jest the two are the same object.
 */
export function workerProcessEnv(): NodeJS.ProcessEnv {
  return (vm.runInThisContext('process') as NodeJS.Process).env
}
