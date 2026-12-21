import type { Config } from '@/config.js'
import type { SessionDomain, SessionOrigin } from './types.js'

/**
 * The absolute lifetime, in seconds, of a session: 48 hours by default for a
 * learner session created by an LTI launch, 30 days for any other learner
 * session, and 7 days for admins. Measured from session creation.
 */
export const sessionLifetimeSeconds = (
  settings: Config['sessions'],
  domain: SessionDomain,
  origin: SessionOrigin
): number => {
  if (domain === 'admin') return settings.adminMaxAgeSeconds
  return origin === 'lti' ? settings.userLtiMaxAgeSeconds : settings.userMaxAgeSeconds
}
