const NO_STORE = { 'Cache-Control': 'private, no-cache, no-store, max-age=0, must-revalidate' }

/**
 * The learner session, verification-only (spec: Legacy Session Endpoints).
 * The body is unchanged — the session payload or `null` — but this handler
 * never refreshes or writes a cookie. Whether an expired session could be
 * renewed is reported in `x-modulus-session-renewable`; renewal itself is the
 * explicit, coordinated server function. When the session couldn't be
 * checked (an outage) the answer is 503 with no body, never `null`.
 */
export const handlers = {
  GET: async () => {
    const { getUserSessionState } = await import('@/lib/session/context')
    const state = await getUserSessionState()
    if (state.status === 'unavailable') {
      return new Response(null, { status: 503, headers: NO_STORE })
    }
    return Response.json(state.status === 'valid' ? state.session : null, {
      headers: {
        ...NO_STORE,
        'x-modulus-session-renewable': state.status === 'renewable' ? 'true' : 'false',
      },
    })
  },
}
