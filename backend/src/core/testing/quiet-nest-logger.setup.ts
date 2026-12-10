// Jest `setupFiles` entry: the code under test logs through Nest's `Logger`, and those lines are not
// test output. A spec that drives an error path makes the service log ERROR and WARN by design, so a
// full run printed some 9,500 such lines (1.5 MB of test:backend's job log, pipeline 31944) around
// the few that say what failed, and the runner cuts a job log at 4 MB.
//
// Nest writes through process.stdout, not through `console`, so jest's --silent does not reach it.
// Here every Logger call goes to a sink instead. Specs keep what they rely on:
// - a spy on `Logger.prototype.warn` (and the other levels) still sees every call, because the
//   prototype method runs before it hands the line to the sink;
// - a spec that installs its own logger (`Logger.overrideLogger(pino)`, `app.useLogger(...)`) gets
//   it, so the log-context specs still read real output;
// - only `@nestjs/testing`'s TestingLogger, which `Test.createTestingModule().compile()` installs
//   and which prints every error, is replaced by the sink as well.
//
// JEST_NEST_LOGS=1 turns this off, for reading a failing spec's logs locally.
import { Logger, type LoggerService } from '@nestjs/common'

if (process.env.JEST_NEST_LOGS !== '1') {
  const sink: LoggerService = {
    log: () => undefined,
    error: () => undefined,
    warn: () => undefined,
    debug: () => undefined,
    verbose: () => undefined,
    fatal: () => undefined,
  }
  const override = Logger.overrideLogger.bind(Logger)
  Logger.overrideLogger = (logger) =>
    override(
      logger === true || (logger as object)?.constructor?.name === 'TestingLogger' ? sink : logger,
    )
  override(sink)
}
