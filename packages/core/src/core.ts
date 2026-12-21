import { assertLmsAdapter, type LmsAdapter } from '@modulus-learning/lti'
import { type Logger as PinoLogger, pino } from 'pino'

import { connect } from './database/index.js'
import { checkSchema } from './database/schema-scripts/boot-check.js'
import { DBManagerImpl, TXManagerImpl } from './lib/db-manager.js'
import { DebugMailer, NodeMailer } from './lib/email/services/mailer.js'
import { EmailTemplates } from './lib/email/services/templates.js'
import { JWTSigner, JWTVerifier } from './lib/jwt/services.js'
import { type CoreLogger, createCoreLogger } from './lib/logger.js'
import { LtiKeyStore } from './lib/lti-keystore.js'
import { AsyncRegistry } from './lib/registry.js'
import { CoreUtils } from './lib/utils.js'
import { createActivityRegistrationRegistry } from './modules/activity-registration/index.js'
import { createAdminRegistry, getAdminCommands } from './modules/admin/index.js'
import { createAgentRegistry, getAgentCommands } from './modules/agent/index.js'
import { createAppRegistry, getAppCommands } from './modules/app/index.js'
import { startHousekeepingWorker } from './workers/housekeeping.js'
import { startScoreSubmissionWorker } from './workers/score-submission.js'
import type { Config, UrlBuilder } from './config.js'

const createJwtSigner = (deps: { logger: CoreLogger; config: Config }) =>
  JWTSigner.create(deps.logger, deps.config.jwt)

const createJwtVerifier = (deps: { logger: CoreLogger; config: Config }) =>
  JWTVerifier.create({ logger: deps.logger, config: deps.config.jwt })

const createDBPool = (deps: { config: Config }) => connect(deps.config.postgres)

const createEmailTemplates = (deps: { logger: CoreLogger; config: Config }) =>
  new EmailTemplates(deps.logger, deps.config.email.templateDirectory)

const createMailer = (deps: {
  logger: CoreLogger
  config: Config
  emailTemplates: EmailTemplates
}) => {
  if (deps.config.email.debugOnly) {
    return new DebugMailer(deps.logger, deps.emailTemplates)
  }
  return new NodeMailer(deps.logger, deps.config.email, deps.emailTemplates)
}

/**
 * Creates the core registry with all commands, services, and dependencies wired
 * up (but not yet initialized).
 *
 * Insertion order is load-bearing and compile-checked: `compose()` walks
 * providers in order and each sees only what came before it.  This is why
 * `activityRegistration` is nested ahead of the three actor domains -- all of
 * them reach it, and a registry nested after `app` could not be injected into
 * an app service.
 */
const createCoreRegistry = (urlBuilder: UrlBuilder, config: Config, lmsAdapter: LmsAdapter) => {
  return new AsyncRegistry()
    .addValue('config', config)
    .addValue('urlBuilder', urlBuilder)
    .addValue('lmsAdapter', lmsAdapter)
    .addFactory('logger', createCoreLogger)
    .addFactory('jwtSign', createJwtSigner)
    .addFactory('jwtVerify', createJwtVerifier)
    .addAsyncClass('ltiKeyStore', LtiKeyStore)
    .addClass('utils', CoreUtils)
    .addFactory('dbPool', createDBPool)
    .addClass('db', DBManagerImpl)
    .addClass('tx', TXManagerImpl)
    .addFactory('emailTemplates', createEmailTemplates)
    .addFactory('mailer', createMailer)

    .addNested('activityRegistration', createActivityRegistrationRegistry())

    .addNested('app', createAppRegistry())
    .addNested('admin', createAdminRegistry())
    .addNested('agent', createAgentRegistry())
}

/**
 * The core commands facade -- the set of method calls that consuming
 * applications are permitted to make into core services.  Each method is a
 * Command, i.e. a function with some associated metadata (see lib/utils.ts).
 */
export type CoreCommands = {
  app: ReturnType<typeof getAppCommands>
  admin: ReturnType<typeof getAdminCommands>
  agent: ReturnType<typeof getAgentCommands>
}

/**
 * A function that can be called to stop a background job or worker loop.
 */
export type StopHandle = () => Promise<void>

/**
 * A fully initialized core instance, providing both the commands facade and a
 * function to start background workers. The registry is internal and not
 * exposed to consumers.
 */
export type CoreInstance = {
  commands: CoreCommands
  startBackgroundJobs: () => StopHandle
}

export type InitOptions = {
  pinoLogger?: PinoLogger
  urlBuilder: UrlBuilder
  config: Config
  /** The installation's LMS adapter, e.g. `canvasAdapter()` from `@modulus-learning/lms-canvas`. */
  lms: LmsAdapter
}

/**
 * Initializes the core registry and returns a CoreInstance with both
 * the commands facade and a startBackgroundJobs function.
 *
 * In a single-instance deployment, the consuming application should call
 * this once, use `instance.commands` for request handling, and call
 * `instance.startBackgroundJobs()` to start the background worker loops.
 */
export const initCore = async ({
  pinoLogger = pino({ level: 'info' }),
  urlBuilder,
  config,
  lms,
}: InitOptions): Promise<CoreInstance> => {
  const lmsAdapter = assertLmsAdapter(lms)

  await checkSchema({
    connectionString: config.postgres.connectionString,
    mode: config.postgres.schemaCheck,
    allowNewer: config.postgres.allowNewerSchema,
    logger: pinoLogger,
  })

  const registry = await createCoreRegistry(urlBuilder, config, lmsAdapter).compose({ pinoLogger })

  const commands: CoreCommands = {
    app: getAppCommands(registry.app),
    admin: getAdminCommands(registry.admin),
    agent: getAgentCommands(registry.agent),
  }

  const startBackgroundJobs = (): StopHandle => {
    const stopScoreSubmission = startScoreSubmissionWorker(registry.app.lti.scoreSubmissionManager)
    const stopHousekeeping = startHousekeepingWorker({
      logger: registry.logger,
      intervalMs: config.jobs.housekeepingIntervalSeconds * 1000,
      sessionRetentionMs: config.sessions.retentionSeconds * 1000,
      mutations: {
        agentAuth: registry.agent.auth.mutations,
        lti: registry.app.lti.mutations,
        registration: registry.app.registration.mutations,
        account: registry.app.account.mutations,
        userSessions: registry.app.session.sessionStore,
        adminSessions: registry.admin.session.sessionStore,
      },
    })

    return async () => {
      await Promise.allSettled([stopScoreSubmission(), stopHousekeeping()])
    }
  }

  return { commands, startBackgroundJobs }
}
