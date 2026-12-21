import { ERR_FORBIDDEN } from './errors.js'

export class UserAuth {
  /**
   * @param sessionVersion The session version of the verified learner session
   *   (`checkAccess`'s `valid` result). A live session's version always
   *   equals the account's. An authorization code stores it (revocable-sessions
   *   spec: Agent Tokens).
   */
  constructor(
    public readonly id: string,
    public readonly abilities: string[],
    public readonly sessionVersion: number
  ) {}

  hasAbility(ability: string) {
    return this.abilities.includes(ability)
  }

  assertAbility(ability: string, message = `missing required ability: ${ability}`) {
    if (!this.abilities.includes(ability)) {
      // TODO: Should this and related methods below include a stack trace?
      throw ERR_FORBIDDEN({ message: message })
    }
  }

  assertAbilities(
    abilities: string[],
    message: (ability: string) => string = (ability) => `missing required ability: ${ability}`
  ) {
    for (const ability of abilities) {
      if (!this.abilities.includes(ability)) {
        throw ERR_FORBIDDEN({ message: message(ability) })
      }
    }
  }
}

export class AdminAuth {
  constructor(
    public readonly admin_id: string,
    public readonly admin_abilities: string[]
  ) {}

  hasAdminAbility(ability: string) {
    return this.admin_abilities.includes(ability)
  }

  assertAdminAbility(ability: string, message = `missing required ability: ${ability}`) {
    if (!this.admin_abilities.includes(ability)) {
      throw ERR_FORBIDDEN({ message: message })
    }
  }

  assertAdminAbilities(
    abilities: string[],
    message: (ability: string) => string = (ability) => `missing required ability: ${ability}`
  ) {
    for (const ability of abilities) {
      if (!this.admin_abilities.includes(ability)) {
        throw ERR_FORBIDDEN({ message: message(ability) })
      }
    }
  }
}

/**
 * A verified agent token. `sv` is the account session version the token was
 * issued under; renewal refuses it once the account's version has moved on
 * (revocable-sessions spec: Agent Tokens).
 */
export class AgentAuth {
  constructor(
    public readonly user_id: string,
    public readonly activity_id: string,
    public readonly scope_id: string,
    public readonly renew_after: number,
    public readonly sv: number
  ) {}
}
