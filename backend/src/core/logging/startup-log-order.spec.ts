import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// main.ts runs `bootstrap()` on import, so its order is checked in the source. Nest's `bufferLogs`
// holds only what is logged during `NestFactory.create`; a line logged before it goes out through
// Nest's plain-text logger and never reaches the file or VictoriaLogs as a JSON line.
describe('main.ts startup log order', () => {
  const source = readFileSync(join(__dirname, '..', '..', 'main.ts'), 'utf8')
  const body = source.slice(source.indexOf('async function bootstrap()'))
  const useLogger = body.indexOf('app.useLogger(')

  it('logs nothing in bootstrap before pino is the app logger', () => {
    expect(useLogger).toBeGreaterThan(0)
    expect(body.slice(0, useLogger)).not.toMatch(/\blogger\.(log|warn|error|debug|verbose)\(/)
  })

  it('still logs the role, the logging switch and the proxy after it', () => {
    const after = body.slice(useLogger)
    for (const fact of ['APP_ROLE=', 'LOG_SYSTEM_ENABLED=', 'Outbound proxy', 'Extra CA installed'])
      expect(after).toContain(fact)
  })
})
