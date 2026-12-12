/**
 * The query parameter an unconfirmed sign-out redirects with
 * (revocable-sessions spec: Sign-Out). Shared by the server, which sets it,
 * and `SignedOutNotice`, which reads it.
 */
export const SIGNED_OUT_PARAM = 'signed_out'
export const SIGNED_OUT_UNCONFIRMED_VALUE = 'unconfirmed'

export const SIGNED_OUT_UNCONFIRMED_MESSAGE =
  "You're signed out in this browser, but we couldn't confirm that your session ended on the server. If this is a shared device, change your password."
