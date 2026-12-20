import type { CuaContentBlock } from '../../dsh-capabilities/host/computer-use-adapter.js'

export const CUA_TOOLS = [
  {
    name: 'cua_get_api_reference',
    description: 'Return the complete DSH `cua` API reference (methods, signatures, and operating rules) that every `cua_run_code` program must follow. Call it before the first `cua_run_code` program of a conversation, and again whenever the reference is no longer in context or a program fails on an unknown `cua` method. Read-only: changes nothing on the desktop.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'cua_run_code',
    description: 'Run a TypeScript program in DSH Computer Use to observe and operate local desktop applications via the `cua` object. Call `cua_get_api_reference` first. Use top-level `await` and call `inspect(...)` to return text or screenshots (`window.getScreenshot()`). Program state persists across calls in this session; calls may trigger DSH user approval prompts. Every `cua.*` sub-call result is persisted into the DSH session log and retained in host memory: avoid polling loops or repeated full-window `getState` calls with large `maxElements`/`maxDepth` (prefer targeted queries, tighter bounds, or `window.getScreenshot()`, and call `cua_reset` when finished). This is for desktop applications on this machine; it cannot read the DSH side-panel terminals — for "the terminal" in the current workspace use terminal_list and terminal_read when they are available.',
    inputSchema: {
      type: 'object',
      properties: {
        description: {
          type: 'string',
          description: 'Clear, concise description of what this program does in active voice, 5-10 words (shown in the UI).',
        },
        code: {
          type: 'string',
          description: 'TypeScript program body using top-level await and `inspect(...)`.',
        },
        timeoutMs: {
          type: 'number',
          description: 'Optional positive elapsed-time budget in milliseconds, including nested tool and approval waits.',
        },
      },
      required: ['description', 'code'],
      additionalProperties: false,
    },
  },
  {
    name: 'cua_reset',
    description: 'Discard the retained DSH Computer Use program environment (variables, imports, and app/window handles) and cancel any running `cua_run_code` program. Saved application access grants and desktop apps are preserved.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
] as const

export const CUA_GUIDANCE = 'For observing or controlling local desktop applications on this machine through DSH Computer Use, use the codingns MCP tools cua_get_api_reference (call first to read the exact cua API), cua_run_code (TypeScript program with inspect(...) for text/screenshots), and cua_reset (clear retained program state). Avoid polling loops or repeated large getState snapshots (such as maxElements: 10000 / maxDepth: 150) inside one long session because every cua sub-call result is stored in the session log and kept in host memory; prefer targeted queries or screenshots and call cua_reset when done. Respect DSH user approval prompts and never bypass denied permissions.'

const CUA_TIMEOUT_MS = 600_000

export async function requestCua(
  fetcher: typeof fetch,
  url: string,
  token: string,
  toolName: string,
  args: unknown,
  signal?: AbortSignal,
): Promise<{ content: CuaContentBlock[]; isError: boolean }> {
  const timeout = AbortSignal.timeout(CUA_TIMEOUT_MS)
  try {
    const response = await fetcher(url + '/v1/cua', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ toolName, args: args ?? {} }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    const result = await response.json() as { ok?: boolean; content?: unknown }
    const content = sanitizeContent(result.content)
    return {
      content: content.length > 0
        ? content
        : [{ type: 'text', text: !response.ok || result.ok !== true ? 'DSH Computer Use access expired or unavailable.' : 'Completed without output.' }],
      isError: !response.ok || result.ok !== true,
    }
  } catch {
    return {
      content: [{ type: 'text', text: 'DSH Computer Use result unavailable. Verify the desktop state before retrying.' }],
      isError: true,
    }
  }
}

function sanitizeContent(raw: unknown): CuaContentBlock[] {
  if (!Array.isArray(raw)) return []
  const blocks: CuaContentBlock[] = []
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue
    const block = entry as Record<string, unknown>
    if (block.type === 'text' && typeof block.text === 'string') {
      blocks.push({ type: 'text', text: block.text })
    } else if (block.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string') {
      blocks.push({ type: 'image', data: block.data, mimeType: block.mimeType })
    }
  }
  return blocks
}
