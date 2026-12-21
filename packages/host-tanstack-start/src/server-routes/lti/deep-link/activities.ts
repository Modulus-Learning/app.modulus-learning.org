// Lists an activity code's activities for the deep-linking picker. Requires a
// verified learner session (the instructor's). An outage is 503, never 401.
export const handlers = {
  GET: async ({ request }: { request: Request }) => {
    const [{ getCoreCommands, getCoreUserRequestContext }, { isSessionUnavailable }] =
      await Promise.all([import('@/lib/core/start-adapter'), import('@/lib/session/route-guard')])
    let userAuth: Awaited<ReturnType<typeof getCoreUserRequestContext>>
    try {
      userAuth = await getCoreUserRequestContext()
    } catch (error) {
      if (!isSessionUnavailable(error)) throw error
      return Response.json(
        { status: 'failed', message: 'Temporarily unavailable' },
        { status: 503, headers: { 'Cache-Control': 'no-store' } }
      )
    }
    if (userAuth == null) {
      return Response.json({ status: 'failed', message: 'Not authenticated' }, { status: 401 })
    }

    const id = new URL(request.url).searchParams.get('id')
    if (!id) {
      return Response.json({ status: 'failed', message: 'Missing id' }, { status: 400 })
    }

    const core = await getCoreCommands()
    const result = await core.app.activities.getActivitiesByActivityCodeId(userAuth, id)
    if (!result.ok) {
      return Response.json(
        { status: 'failed', message: 'Error fetching activities' },
        { status: 500 }
      )
    }
    return Response.json({ status: 'success', activities: result.data.activities })
  },
}
