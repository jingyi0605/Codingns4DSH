export interface ScheduleSchema {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export const SCHEDULE_GUIDANCE = 'Use the available DSH schedule_create, schedule_list, schedule_view and schedule_edit tools for reminders and automations. Only create or change tasks on explicit user request, including prior explicit authorization for a running task. Choose this_session to keep this external Agent. New conversations use the DSH preset. Check the latest updatedAt before edits and verify uncertain results before retrying.'

export async function requestSchedule(fetcher: typeof fetch, url: string, token: string, body: unknown, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(260_000)
  try {
    const response = await fetcher(url + '/v1/schedule', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    const result = await response.json() as { ok?: boolean; text?: string }
    return { content: [{ type: 'text' as const, text: result.text ?? 'DSH Schedule access expired.' }], isError: !response.ok || result.ok !== true }
  } catch {
    return { content: [{ type: 'text' as const, text: 'Schedule result unavailable. Check task state before retrying.' }], isError: true }
  }
}
