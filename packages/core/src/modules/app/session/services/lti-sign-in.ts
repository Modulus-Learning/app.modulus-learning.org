import { v7 as uuidv7 } from 'uuid'

import { BaseService, method } from '@/lib/base-service.js'
import { ERR_UNAUTHORIZED } from '@/lib/errors.js'
import { ERR_LTI_IDENTITY_CONFLICT } from '../errors.js'
import { toSignInResult } from '../utils.js'
import type { CoreLogger } from '@/lib/logger.js'
import type {
  SessionMutations,
  SessionQueries,
  UserInsert,
  UserRecord,
} from '../repository/index.js'
import type { LtiCredentials, SignInResult } from '../schemas.js'

export class LtiSignInService extends BaseService {
  private queries: SessionQueries
  private mutations: SessionMutations

  constructor(deps: { logger: CoreLogger; queries: SessionQueries; mutations: SessionMutations }) {
    super(deps.logger, 'app', 'session')
    this.queries = deps.queries
    this.mutations = deps.mutations
  }

  @method
  async signInLti(credentials: LtiCredentials, isInstructor: boolean): Promise<SignInResult> {
    // - If there's already a Modulus account matching credentials.iss and sub, we use
    //   that account to log the user in.
    // - Otherwise, if credentials.email is defined and there's already a Modulus account matching
    //   that email address, we use _that_ account.
    // - Finally, if neither of the cases above holds, we create a new Modulus account and use it.

    // If there's already a Modulus user matching credentials.iss and credentials.sub, log that
    // user in.
    let user = await this.queries.findUserByLtiId(credentials.iss, credentials.sub)

    // If there was no such user, and credentials.email is defined, look for a Modulus user matching
    // credentials.email and log them in instead, and set that user's lti_iss and lti_sub to match
    // the values in credentials.
    //
    // Email linking is scoped: it links an account that has no LTI identity
    // yet, but never re-points an account already linked to a different LTI
    // identity. A signed email claim alone does not prove the account is the
    // same person's, so an existing link is never overwritten by one; the
    // launch is refused instead (a new account would collide with the email).
    // An account already linked to this same identity is not a conflict: a
    // concurrent launch may have linked it after the identity lookup above.
    if (user == null && credentials.email != null) {
      const byEmail = await this.queries.findUserByEmail(credentials.email)
      if (
        byEmail?.lti_iss != null &&
        byEmail.lti_sub != null &&
        (byEmail.lti_iss !== credentials.iss || byEmail.lti_sub !== credentials.sub)
      ) {
        this.refuseIdentityConflict(byEmail.id, credentials.iss)
      }
      user = byEmail
    }

    let isNewUser = false
    if (user == null) {
      const roles = isInstructor ? ['everyone', 'instructor'] : ['everyone', 'learner']
      const created = await this.createLTIUser(credentials, roles)
      if (created != null) {
        user = created
        isNewUser = true
        this.logger.info({ user_id: user.id }, 'created new user via lti')
      } else {
        // A concurrent launch created the account first; adopt the winning row and
        // continue as if we had found an existing user.
        user = await this.queries.findUserByLtiId(credentials.iss, credentials.sub)
      }
    }

    if (user == null) {
      throw ERR_UNAUTHORIZED({
        message: 'lti sign-in could not resolve a user',
        logExtra: { iss: credentials.iss },
      })
    }

    // The observed session version comes from the read that resolved the
    // account, before linkLtiIdentity or updateUser replace `user`: an unlink
    // committing in between would show up in the rows they return, and
    // issuance must refuse such a launch, not pass it.
    const observedVersion = user.session_version

    if (!isNewUser) {
      if (!user.is_enabled) {
        this.logger.warn(
          {
            user_id: user.id,
          },
          'lti login attempt by disabled user'
        )

        await this.mutations.recordLogin({
          time: new Date(),
          user_id: user.id,
          provider: 'lti',
          outcome: 'failed_disabled',
          ip_address: credentials.ip_address,
        })

        throw ERR_UNAUTHORIZED({
          message: `lti login attempt by disabled user ${user.id}`,
          logLevel: 'silent',
        })
      }

      const userUpdate: Partial<UserInsert> = {
        last_login: new Date(),
        last_provider: 'lti',
      }
      // Set user email based on credentials.email if it's not already set.
      if (user.email == null && credentials.email != null) {
        userUpdate.email = credentials.email
      }
      // Link the LTI identity to an account found by email that has none yet.
      // An account matched by issuer and subject already carries it. The link
      // is a conditional write, so a concurrent launch that linked a different
      // identity first wins and this launch is refused.
      if (user.lti_iss == null || user.lti_sub == null) {
        const linked = await this.mutations.linkLtiIdentity(
          user.id,
          credentials.iss,
          credentials.sub
        )
        if (linked == null) {
          this.refuseIdentityConflict(user.id, credentials.iss)
        }
        user = linked
      }
      user = await this.mutations.updateUser(user, userUpdate)

      // TODO: This doesn't need two queries, nor an unconditional write.
      if (isInstructor) {
        this.logger.info('adding instructor role to user', {
          user_id: user.id,
        })

        const roleIds = await this.queries.findRoleIdsByMachineName(['instructor'])
        await this.mutations.addUserToRoles(user.id, roleIds)
      }
    }

    this.logger.info(
      {
        user_id: user.id,
        ip_address: credentials.ip_address,
      },
      'user logged in successfully with lti'
    )

    await this.mutations.recordLogin({
      time: new Date(),
      user_id: user.id,
      provider: 'lti',
      outcome: 'success',
      ip_address: credentials.ip_address,
    })

    return toSignInResult(user, {
      sessionVersion: observedVersion,
      rememberMe: false,
      lti: { iss: credentials.iss, sub: credentials.sub },
    })
  }

  private refuseIdentityConflict(user_id: string, iss: string): never {
    this.logger.warn(
      { user_id, iss },
      'lti launch email matches an account linked to a different lti identity'
    )
    throw ERR_LTI_IDENTITY_CONFLICT({
      message: 'lti launch email belongs to an account linked to a different lti identity',
      logLevel: 'silent',
    })
  }

  private async createLTIUser(
    credentials: LtiCredentials,
    roles: string[]
  ): Promise<UserRecord | undefined> {
    const roleIds = await this.queries.findRoleIdsByMachineName(roles)

    const user = await this.mutations.createLtiUserIfAbsent({
      id: uuidv7(),
      full_name: credentials.name,
      email: credentials.email,
      lti_iss: credentials.iss,
      lti_sub: credentials.sub,
      is_enabled: true,
      last_login: new Date(),
      last_provider: 'lti',
      // TODO: More fields?
    })

    if (user == null) {
      return undefined
    }

    await this.mutations.addUserToRoles(user.id, roleIds)

    return user
  }
}
