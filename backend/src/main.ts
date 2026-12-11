import 'dotenv/config'
import { Logger } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { WsAdapter } from '@nestjs/platform-ws'
import { Logger as PinoLogger } from 'nestjs-pino'
import { AppModule } from './app.module'
import { GLOBAL_PREFIX, configureApp, configureLifecycle } from './bootstrap'
import { appRole } from './core/app-role'
import { exitOnStartupFailure } from './core/logging/fatal-startup'
import { loggingConfig } from './core/logging/logging.config'
import { installUnhandledRejectionLogger } from './core/logging/unhandled-rejection'
import { displayProxy, installProxyDispatcher } from './core/net/outbound-proxy'
import { installExtraCa } from './core/tls/extra-ca'
import { listenPort } from './listen-port'

const logger = new Logger('Bootstrap')

async function bootstrap() {
  // A background promise that slipped past its own .catch is logged, never a process exit.
  installUnhandledRejectionLogger()

  // Before anything starts: a bad APP_ROLE throws here, never falls back to `all` (core/app-role).
  const role = appRole()

  // Right after the role, same rule: a bad LOG_* value throws here, before Nest starts. The
  // logging module reuses this one read (core/logging/logging.config).
  const logging = loggingConfig()

  // Before any outbound TLS: extend the CA store from EXTRA_CA_CERT_FILE (see core/tls/extra-ca).
  const extraCa = installExtraCa()

  // Before any outbound request: install the proxy dispatcher. It has to precede
  // NestFactory.create, not follow it: CoreModule.onModuleInit already reads the environment and
  // any module's init may make the first call, and a call that slips past the dispatcher does not
  // fail. It connects directly and then times out, which reads as the remote being down.
  const proxy = installProxyDispatcher()

  // abortOnError false: by default Nest calls process.exit(1) itself when `create` fails, which
  // skips the catch below and leaves the buffered logs unprinted (a silent exit).
  // rawBody: SWP's webhook endpoint verifies HMAC signatures over the exact bytes (D-13.2).
  const app = await NestFactory.create(AppModule, {
    bufferLogs: true,
    abortOnError: false,
    rawBody: true,
  })
  app.useLogger(app.get(PinoLogger))

  // The startup facts go out only now, through pino: `bufferLogs` holds what Nest logs during
  // `create`, not lines logged before it, so earlier they would print as plain text instead of
  // JSON lines. A failure before this point still prints through `bootstrap().catch` below.
  logger.log(`APP_ROLE=${role}`)
  logger.log(`LOG_SYSTEM_ENABLED=${logging.enabled} LOG_LEVEL=${logging.level}`)
  if (extraCa) logger.log(`Extra CA installed from ${process.env.EXTRA_CA_CERT_FILE}`)
  if (proxy) {
    // Scheme + host, never the URL verbatim: an authenticated forward proxy carries its credential
    // in the userinfo, and this line is at `log` level in every environment (see displayProxy).
    logger.log(
      `Outbound proxy ${displayProxy(proxy.httpProxy)}; direct: ` +
        `${proxy.bypass.join(', ') || '(nothing)'}`,
    )
  }

  app.useWebSocketAdapter(new WsAdapter(app))

  // Cookies, the artifact result body reader, the global /api prefix and CORS: all of it in one
  // importable function so a test can apply the identical wiring to a real Nest app (see
  // bootstrap.ts). It must run before `listen()`: that is what puts the artifact reader ahead of
  // Nest's own 100 KB json parser.
  configureApp(app)
  // Shutdown hooks, so a SIGTERM runs every module's destroy/shutdown hook (see bootstrap.ts).
  configureLifecycle(app)

  const port = listenPort(process.env.PORT)
  await app.listen(port)

  // The port and the prefix only: the address a client reaches this at (a service name, an ingress
  // with TLS) is the deployment's to know, and `localhost` here misled anyone reading a pod's log.
  logger.log(`Workbench API listening on port ${port}, prefix /${GLOBAL_PREFIX}`)
}

bootstrap().catch((err: unknown) => exitOnStartupFailure(err))
