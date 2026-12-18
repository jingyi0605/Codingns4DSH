import {
  CLOUD_COMPUTER_ERROR_CODES,
  CLOUD_COMPUTER_TOOL_NAMES,
  COMPUTER_BROWSER_ACTIONS,
  COMPUTER_DESKTOP_ACTIONS,
  COMPUTER_MANAGE_ACTIONS,
  COMPUTER_TERMINAL_ACTIONS,
  type CloudComputerToolName,
  type ComputerBrowserAction,
  type ComputerDesktopAction,
  type ComputerDesktopAppName,
  type ComputerManageAction,
  type ComputerTerminalAction,
  type DesktopActionStep,
  type SessionLockState,
} from '../../../shared/contracts/cloud-computer.js'
import { CloudComputerClientError } from './client.js'
import { saveScreenshotArtifact } from './frame-proxy.js'
import type { CloudComputerService } from './service.js'

export interface CloudComputerToolSchemaDescriptor {
  readonly name: CloudComputerToolName
  readonly description: string
  readonly parameters: Record<string, unknown>
}

export interface CloudComputerToolCallerContext {
  readonly dshSessionId: string
  readonly actorLabel?: string
  readonly workspaceDir?: string
  readonly includeBase64?: boolean
  readonly artifactRoot?: string
  readonly signal?: AbortSignal
}

export interface CloudComputerToolExecutionResult {
  readonly ok: boolean
  readonly action?: string
  readonly computerId?: string
  readonly desktopSessionId?: string
  readonly lock?: SessionLockState
  readonly screenshotPath?: string
  readonly screenshotBase64?: string
  readonly error_code?: string
  readonly message?: string
  readonly [key: string]: unknown
}

export const CLOUD_COMPUTER_TOOL_SCHEMAS: readonly CloudComputerToolSchemaDescriptor[] = [
  {
    name: CLOUD_COMPUTER_TOOL_NAMES.MANAGE,
    description:
      'Manage Cloud Computers, desktop sessions, exclusive session locks, and workspace files (/workspace). Actions: list_computers, list_sessions, create_session, lock_status, acquire_lock, release_lock, list_files, read_file, write_file, upload_file, download_file. Use upload_file/download_file to transfer local files, binaries, or entire directories directly between the Host disk and Cloud Computer /workspace (streaming tar.gz automatically for directories; never base64-chunk files through write_file or terminal). Omit computerId/desktopSessionId to use the DSH session binding or default computer/session.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...COMPUTER_MANAGE_ACTIONS] },
        computerId: { type: 'string', description: 'Target Cloud Computer ID (optional; defaults to bound or default computer).' },
        desktopSessionId: { type: 'string', description: 'Target desktop session ID (optional; defaults to bound or "default").' },
        name: { type: 'string', description: 'Display name when creating a desktop session.' },
        width: { type: 'number', description: 'Desktop width for create_session.' },
        height: { type: 'number', description: 'Desktop height for create_session.' },
        cwd: { type: 'string', description: 'Initial working directory for create_session.' },
        path: { type: 'string', description: 'Workspace-relative path inside Cloud Computer /workspace for list_files/read_file/write_file/upload_file/download_file (optional for upload_file; defaults to basename of localPath).' },
        localPath: { type: 'string', description: 'Host local file or directory path for upload_file/download_file (absolute, ~/..., or relative to the current workspace).' },
        content: { type: 'string', description: 'UTF-8 text content for write_file.' },
        exclude: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional glob or segment patterns to skip when transferring a directory (e.g. [".git", "node_modules", "*.log"]).',
        },
        overwrite: { type: 'boolean', description: 'Whether download_file may overwrite an existing local file (defaults to true).' },
        expectedRevision: { type: 'number', description: 'Optional expected lock revision for optimistic concurrency.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: CLOUD_COMPUTER_TOOL_NAMES.DESKTOP,
    description:
      'Inspect and control the Cloud Computer graphical desktop (XFCE4). Read-only actions: screenshot, clipboard_read. Write actions (require/acquire exclusive session lock): click, double_click, right_click, move, drag, type, key, scroll, wait, open_app, clipboard_write. Screenshots are saved to a readable PNG path on the Host.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...COMPUTER_DESKTOP_ACTIONS] },
        computerId: { type: 'string' },
        desktopSessionId: { type: 'string' },
        expectedRevision: { type: 'number' },
        x: { type: 'number' },
        y: { type: 'number' },
        x2: { type: 'number' },
        y2: { type: 'number' },
        path: {
          type: 'array',
          items: {
            type: 'object',
            properties: { x: { type: 'number' }, y: { type: 'number' } },
            required: ['x', 'y'],
          },
        },
        button: { type: 'string', enum: ['left', 'middle', 'right'] },
        count: { type: 'number' },
        holdDurationMs: { type: 'number' },
        modifiers: { type: 'string' },
        text: { type: 'string' },
        key: { type: 'string' },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        amount: { type: 'number' },
        durationMs: { type: 'number' },
        app: { type: 'string', enum: ['chromium', 'thunar', 'terminal', 'editor'] },
        args: { type: 'array', items: { type: 'string' } },
        steps: { type: 'array', items: { type: 'object' } },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: CLOUD_COMPUTER_TOOL_NAMES.BROWSER,
    description:
      'Control the Cloud Computer managed Chromium browser via CDP/Playwright. Read-only actions: snapshot, find, screenshot, console_messages, tabs (list). Write actions acquire the exclusive session lock: navigate, navigate_back, click, type, fill_form, select_option, hover, drag, press_key, tabs (new/select/close), handle_dialog, file_upload, wait_for, run_code.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...COMPUTER_BROWSER_ACTIONS] },
        computerId: { type: 'string' },
        desktopSessionId: { type: 'string' },
        expectedRevision: { type: 'number' },
        url: { type: 'string' },
        viewId: { type: 'string' },
        target: { type: 'string' },
        ref: { type: 'string' },
        startTarget: { type: 'string' },
        endTarget: { type: 'string' },
        text: { type: 'string' },
        query: { type: 'string' },
        depth: { type: 'number' },
        clear: { type: 'boolean' },
        submit: { type: 'boolean' },
        values: { type: 'array', items: { type: 'string' } },
        fields: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              target: { type: 'string' },
              value: { type: 'string' },
              type: { type: 'string' },
            },
            required: ['target', 'value'],
          },
        },
        key: { type: 'string' },
        button: { type: 'string', enum: ['left', 'middle', 'right'] },
        doubleClick: { type: 'boolean' },
        fullPage: { type: 'boolean' },
        tabAction: { type: 'string', enum: ['list', 'new', 'select', 'close'] },
        tabIndex: { type: 'number' },
        accept: { type: 'boolean' },
        promptText: { type: 'string' },
        paths: { type: 'array', items: { type: 'string' } },
        waitMs: { type: 'number' },
        waitText: { type: 'string' },
        waitTextGone: { type: 'string' },
        code: { type: 'string' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: CLOUD_COMPUTER_TOOL_NAMES.TERMINAL,
    description:
      'Execute commands or manage interactive PTY sessions inside the Cloud Computer (as operational user box). Read-only: pty_read. Write actions (require exclusive session lock): exec, pty_start, pty_write, pty_kill.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...COMPUTER_TERMINAL_ACTIONS] },
        computerId: { type: 'string' },
        desktopSessionId: { type: 'string' },
        expectedRevision: { type: 'number' },
        command: { type: 'string' },
        cwd: { type: 'string' },
        timeoutMs: { type: 'number' },
        ptyId: { type: 'string' },
        input: { type: 'string' },
        cols: { type: 'number' },
        rows: { type: 'number' },
        offset: { type: 'number' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
] as const

export async function executeCloudComputerTool(
  service: CloudComputerService,
  toolName: CloudComputerToolName | string,
  args: Record<string, unknown>,
  caller: CloudComputerToolCallerContext,
): Promise<CloudComputerToolExecutionResult> {
  const dshSessionId = caller.dshSessionId.trim() || 'anonymous'
  const actorId = `agent:${dshSessionId}`
  const actorLabel = caller.actorLabel?.trim() || `DSH · ${dshSessionId.slice(0, 8)}`
  const computerId = optionalString(args.computerId)
  const desktopSessionId = optionalString(args.desktopSessionId)
  const expectedRevision =
    typeof args.expectedRevision === 'number' && Number.isInteger(args.expectedRevision)
      ? args.expectedRevision
      : undefined

  const actor = {
    actorType: 'agent' as const,
    actorId,
    actorLabel,
    dshSessionId,
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  }

  try {
    let result: CloudComputerToolExecutionResult
    switch (toolName) {
      case CLOUD_COMPUTER_TOOL_NAMES.MANAGE:
        result = await executeManageTool(service, args, {
          ...actor,
          ...(computerId !== undefined ? { computerId } : {}),
          ...(desktopSessionId !== undefined ? { desktopSessionId } : {}),
          ...(caller.workspaceDir !== undefined ? { workspaceDir: caller.workspaceDir } : {}),
          ...(caller.signal !== undefined ? { signal: caller.signal } : {}),
        })
        break

      case CLOUD_COMPUTER_TOOL_NAMES.DESKTOP:
        result = await executeDesktopTool(service, args, {
          ...actor,
          ...(computerId !== undefined ? { computerId } : {}),
          ...(desktopSessionId !== undefined ? { desktopSessionId } : {}),
          includeBase64: caller.includeBase64 === true,
          ...(caller.artifactRoot !== undefined ? { artifactRoot: caller.artifactRoot } : {}),
          ...(caller.signal !== undefined ? { signal: caller.signal } : {}),
        })
        break

      case CLOUD_COMPUTER_TOOL_NAMES.BROWSER:
        result = await executeBrowserTool(service, args, {
          ...actor,
          ...(computerId !== undefined ? { computerId } : {}),
          ...(desktopSessionId !== undefined ? { desktopSessionId } : {}),
          includeBase64: caller.includeBase64 === true,
          ...(caller.artifactRoot !== undefined ? { artifactRoot: caller.artifactRoot } : {}),
        })
        break

      case CLOUD_COMPUTER_TOOL_NAMES.TERMINAL:
        result = await executeTerminalTool(service, args, {
          ...actor,
          ...(computerId !== undefined ? { computerId } : {}),
          ...(desktopSessionId !== undefined ? { desktopSessionId } : {}),
        })
        break

      default:
        return {
          ok: false,
          error_code: CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
          message: `Unknown Cloud Computer tool: ${toolName}`,
        }
    }
    if (
      dshSessionId !== 'anonymous' &&
      typeof result.computerId === 'string' &&
      result.computerId !== '' &&
      typeof result.desktopSessionId === 'string' &&
      result.desktopSessionId !== ''
    ) {
      service.bindDshSession(dshSessionId, result.computerId, result.desktopSessionId)
    }
    return result
  } catch (error) {
    const actionField = typeof args.action === 'string' ? { action: args.action } : {}
    if (error instanceof CloudComputerClientError) {
      if (error.code === CLOUD_COMPUTER_ERROR_CODES.SESSION_LOCKED) {
        const holder = error.lock?.holderLabel ?? error.lock?.holderId ?? 'another actor'
        const mode = error.lock?.mode ?? 'locked'
        const expiresAt = error.lock?.expiresAt ?? 'unknown'
        return {
          ok: false,
          ...actionField,
          error_code: CLOUD_COMPUTER_ERROR_CODES.SESSION_LOCKED,
          ...(error.lock !== undefined ? { lock: error.lock } : {}),
          message:
            `Desktop session is locked (${mode}) by ${holder} until ${expiresAt}. ` +
            'Read-only operations (screenshot, snapshot, find, console_messages, list_files, read_file, download_file, pty_read, clipboard_read) remain available, ' +
            'or you can create/switch to another desktop session with computer_manage(create_session) or retry after the holder releases control.',
        }
      }
      return {
        ok: false,
        ...actionField,
        error_code: error.code,
        ...(error.lock !== undefined ? { lock: error.lock } : {}),
        message: error.message,
      }
    }
    return {
      ok: false,
      ...actionField,
      error_code: CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

async function executeManageTool(
  service: CloudComputerService,
  args: Record<string, unknown>,
  ctx: {
    readonly actorType: 'agent'
    readonly actorId: string
    readonly actorLabel: string
    readonly dshSessionId: string
    readonly expectedRevision?: number
    readonly computerId?: string
    readonly desktopSessionId?: string
    readonly workspaceDir?: string
    readonly signal?: AbortSignal
  },
): Promise<CloudComputerToolExecutionResult> {
  const action = String(args.action ?? '') as ComputerManageAction
  switch (action) {
    case 'list_computers': {
      const computers = await service.listComputers()
      return {
        ok: true,
        action,
        computers,
        message: `Found ${computers.length} Cloud Computer(s).`,
      }
    }
    case 'list_sessions': {
      const route = await service.resolveRouting(ctx)
      const sessions = await service.listSessions(route.computerId)
      return {
        ok: true,
        action,
        computerId: route.computerId,
        sessions,
        message: `Found ${sessions.length} desktop session(s) on ${route.computerId}.`,
      }
    }
    case 'create_session': {
      const route = await service.resolveRouting(ctx)
      const name = optionalString(args.name)
      const cwd = optionalString(args.cwd)
      const session = await service.createSession(route.computerId, {
        ...(name !== undefined ? { name } : {}),
        ...(typeof args.width === 'number' ? { width: args.width } : {}),
        ...(typeof args.height === 'number' ? { height: args.height } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
      })
      service.bindDshSession(ctx.dshSessionId, route.computerId, session.id)
      return {
        ok: true,
        action,
        computerId: route.computerId,
        desktopSessionId: session.id,
        session,
        message: `Created and bound desktop session "${session.id}" on ${route.computerId}.`,
      }
    }
    case 'lock_status': {
      const route = await service.resolveRouting(ctx)
      const lock = await service.getLock(route.computerId, route.desktopSessionId)
      return {
        ok: true,
        action,
        computerId: route.computerId,
        desktopSessionId: route.desktopSessionId,
        lock,
        message: `Lock mode: ${lock.mode}${lock.holderLabel ? ` (${lock.holderLabel})` : ''}, rev=${lock.revision}.`,
      }
    }
    case 'acquire_lock': {
      const res = await service.acquireLock(ctx)
      return {
        ok: true,
        action,
        computerId: res.computerId,
        desktopSessionId: res.desktopSessionId,
        lock: res.lock,
        message: `Acquired exclusive lock on ${res.computerId}/${res.desktopSessionId} (rev=${res.lock.revision}).`,
      }
    }
    case 'release_lock': {
      const res = await service.releaseLock(ctx)
      return {
        ok: true,
        action,
        computerId: res.computerId,
        desktopSessionId: res.desktopSessionId,
        lock: res.lock,
        message: `Released lock on ${res.computerId}/${res.desktopSessionId}.`,
      }
    }
    case 'list_files': {
      const res = await service.listFiles({
        ...ctx,
        path: optionalString(args.path) ?? '.',
      })
      return {
        ok: true,
        action,
        computerId: res.computerId,
        desktopSessionId: res.desktopSessionId,
        path: res.path,
        entries: res.entries,
        message: `Listed ${res.entries.length} entry/entries in "${res.path}".`,
      }
    }
    case 'read_file': {
      const targetPath = optionalString(args.path)
      if (!targetPath) {
        return {
          ok: false,
          action,
          error_code: CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
          message: 'path is required for read_file',
        }
      }
      const res = await service.readFile({ ...ctx, path: targetPath })
      return {
        ok: true,
        action,
        computerId: res.computerId,
        desktopSessionId: res.desktopSessionId,
        path: res.path,
        content: res.content,
        size: res.size,
      }
    }
    case 'write_file': {
      const targetPath = optionalString(args.path)
      if (!targetPath) {
        return {
          ok: false,
          action,
          error_code: CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
          message: 'path is required for write_file',
        }
      }
      const res = await service.writeFile({
        ...ctx,
        path: targetPath,
        content: typeof args.content === 'string' ? args.content : '',
      })
      return {
        ok: true,
        action,
        computerId: res.computerId,
        desktopSessionId: res.desktopSessionId,
        path: res.path,
        bytesWritten: res.bytesWritten,
        lock: res.lock,
        message: `Wrote ${res.bytesWritten} bytes to "${res.path}".`,
      }
    }
    case 'upload_file': {
      const localPath = optionalString(args.localPath)
      if (!localPath) {
        return {
          ok: false,
          action,
          error_code: CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
          message: 'localPath is required for upload_file',
        }
      }
      const remotePath = optionalString(args.path)
      const exclude = Array.isArray(args.exclude)
        ? args.exclude.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
        : undefined
      const res = await service.uploadFile({
        ...ctx,
        localPath,
        ...(remotePath !== undefined ? { path: remotePath } : {}),
        ...(exclude !== undefined && exclude.length > 0 ? { exclude } : {}),
      })
      return {
        ok: true,
        action,
        computerId: res.computerId,
        desktopSessionId: res.desktopSessionId,
        kind: res.kind,
        localPath: res.localPath,
        path: res.path,
        bytesTransferred: res.bytesTransferred,
        filesTransferred: res.filesTransferred,
        ...(res.archiveBytes !== undefined ? { archiveBytes: res.archiveBytes } : {}),
        ...(res.sha256 !== undefined ? { sha256: res.sha256 } : {}),
        transferMode: res.transferMode,
        lock: res.lock,
        message:
          res.kind === 'directory'
            ? `Uploaded directory "${res.localPath}" (${res.filesTransferred} files, ${res.bytesTransferred} bytes) to "/workspace/${res.path === '.' ? '' : res.path}".`
            : `Uploaded file "${res.localPath}" (${res.bytesTransferred} bytes) to "/workspace/${res.path}".`,
      }
    }
    case 'download_file': {
      const remotePath = optionalString(args.path)
      if (!remotePath) {
        return {
          ok: false,
          action,
          error_code: CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
          message: 'path is required for download_file',
        }
      }
      const localPath = optionalString(args.localPath)
      if (!localPath) {
        return {
          ok: false,
          action,
          error_code: CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
          message: 'localPath is required for download_file',
        }
      }
      const exclude = Array.isArray(args.exclude)
        ? args.exclude.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
        : undefined
      const overwrite = typeof args.overwrite === 'boolean' ? args.overwrite : undefined
      const res = await service.downloadFile({
        ...ctx,
        path: remotePath,
        localPath,
        ...(exclude !== undefined && exclude.length > 0 ? { exclude } : {}),
        ...(overwrite !== undefined ? { overwrite } : {}),
      })
      return {
        ok: true,
        action,
        computerId: res.computerId,
        desktopSessionId: res.desktopSessionId,
        kind: res.kind,
        localPath: res.localPath,
        path: res.path,
        bytesTransferred: res.bytesTransferred,
        filesTransferred: res.filesTransferred,
        ...(res.archiveBytes !== undefined ? { archiveBytes: res.archiveBytes } : {}),
        ...(res.sha256 !== undefined ? { sha256: res.sha256 } : {}),
        transferMode: res.transferMode,
        message:
          res.kind === 'directory'
            ? `Downloaded directory "/workspace/${res.path === '.' ? '' : res.path}" (${res.filesTransferred} files, ${res.bytesTransferred} bytes) to "${res.localPath}".`
            : `Downloaded file "/workspace/${res.path}" (${res.bytesTransferred} bytes) to "${res.localPath}".`,
      }
    }
    default:
      return {
        ok: false,
        action,
        error_code: CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        message: `Unsupported computer_manage action: ${String(args.action)}`,
      }
  }
}

async function executeDesktopTool(
  service: CloudComputerService,
  args: Record<string, unknown>,
  ctx: {
    readonly actorType: 'agent'
    readonly actorId: string
    readonly actorLabel: string
    readonly dshSessionId: string
    readonly expectedRevision?: number
    readonly computerId?: string
    readonly desktopSessionId?: string
    readonly includeBase64: boolean
    readonly artifactRoot?: string
    readonly signal?: AbortSignal
  },
): Promise<CloudComputerToolExecutionResult> {
  const action = String(args.action ?? '') as ComputerDesktopAction
  if (action === 'screenshot') {
    const res = await service.captureScreenshot({
      ...(ctx.computerId !== undefined ? { computerId: ctx.computerId } : {}),
      ...(ctx.desktopSessionId !== undefined ? { desktopSessionId: ctx.desktopSessionId } : {}),
      dshSessionId: ctx.dshSessionId,
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    })
    const saved = await saveScreenshotArtifact(res.png, {
      ...(ctx.artifactRoot !== undefined ? { artifactRoot: ctx.artifactRoot } : {}),
      prefix: `desktop-${res.desktopSessionId}`,
    })
    return {
      ok: true,
      action,
      computerId: res.computerId,
      desktopSessionId: res.desktopSessionId,
      screenshotPath: saved.path,
      ...(ctx.includeBase64 ? { screenshotBase64: Buffer.from(res.png).toString('base64') } : {}),
      message: `Desktop screenshot captured (${saved.bytesWritten} bytes) and saved to ${saved.path}`,
    }
  }

  if (action === 'clipboard_read') {
    const res = await service.readClipboard(ctx)
    return {
      ok: true,
      action,
      computerId: res.computerId,
      desktopSessionId: res.desktopSessionId,
      clipboardText: res.text,
      message: `Clipboard text (${res.text.length} chars) read.`,
    }
  }

  if (action === 'clipboard_write') {
    const res = await service.writeClipboard({
      ...ctx,
      text: typeof args.text === 'string' ? args.text : '',
    })
    return {
      ok: true,
      action,
      computerId: res.computerId,
      desktopSessionId: res.desktopSessionId,
      lock: res.lock,
      message: 'Clipboard updated.',
    }
  }

  if (!COMPUTER_DESKTOP_ACTIONS.includes(action)) {
    return {
      ok: false,
      action,
      error_code: CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      message: `Unsupported computer_desktop action: ${String(args.action)}`,
    }
  }

  const steps: DesktopActionStep[] = Array.isArray(args.steps) && args.steps.length > 0
    ? (args.steps as DesktopActionStep[])
    : [buildDesktopStep(action, args)]

  const res = await service.performDesktopActions({
    ...ctx,
    steps,
  })

  let screenshotPath: string | undefined
  let screenshotBase64: string | undefined
  if (typeof res.screenshotBase64 === 'string' && res.screenshotBase64.length > 0) {
    const buf = Buffer.from(res.screenshotBase64, 'base64')
    const saved = await saveScreenshotArtifact(buf, {
      ...(ctx.artifactRoot !== undefined ? { artifactRoot: ctx.artifactRoot } : {}),
      prefix: `desktop-${res.desktopSessionId}`,
    })
    screenshotPath = saved.path
    if (ctx.includeBase64) screenshotBase64 = res.screenshotBase64
  }

  return {
    ok: true,
    action,
    computerId: res.computerId,
    desktopSessionId: res.desktopSessionId,
    lock: res.lock,
    ...(screenshotPath !== undefined ? { screenshotPath } : {}),
    ...(screenshotBase64 !== undefined ? { screenshotBase64 } : {}),
    message:
      screenshotPath !== undefined
        ? `Executed desktop ${action}; screenshot saved to ${screenshotPath}`
        : `Executed desktop ${action}.`,
  }
}

function buildDesktopStep(action: ComputerDesktopAction, args: Record<string, unknown>): DesktopActionStep {
  return {
    action,
    ...(typeof args.x === 'number' ? { x: args.x } : {}),
    ...(typeof args.y === 'number' ? { y: args.y } : {}),
    ...(typeof args.x2 === 'number' ? { x2: args.x2 } : {}),
    ...(typeof args.y2 === 'number' ? { y2: args.y2 } : {}),
    ...(Array.isArray(args.path) ? { path: args.path as { x: number; y: number }[] } : {}),
    ...(args.button === 'left' || args.button === 'middle' || args.button === 'right'
      ? { button: args.button }
      : {}),
    ...(typeof args.count === 'number' ? { count: args.count } : {}),
    ...(typeof args.holdDurationMs === 'number' ? { holdDurationMs: args.holdDurationMs } : {}),
    ...(typeof args.modifiers === 'string' ? { modifiers: args.modifiers } : {}),
    ...(typeof args.text === 'string' ? { text: args.text } : {}),
    ...(typeof args.key === 'string' ? { key: args.key } : {}),
    ...(args.direction === 'up' || args.direction === 'down' || args.direction === 'left' || args.direction === 'right'
      ? { direction: args.direction }
      : {}),
    ...(typeof args.amount === 'number' ? { amount: args.amount } : {}),
    ...(typeof args.durationMs === 'number' ? { durationMs: args.durationMs } : {}),
    ...(typeof args.app === 'string' ? { app: args.app as ComputerDesktopAppName } : {}),
    ...(Array.isArray(args.args)
      ? { args: args.args.filter((item): item is string => typeof item === 'string') }
      : {}),
  }
}

async function executeBrowserTool(
  service: CloudComputerService,
  args: Record<string, unknown>,
  ctx: {
    readonly actorType: 'agent'
    readonly actorId: string
    readonly actorLabel: string
    readonly dshSessionId: string
    readonly expectedRevision?: number
    readonly computerId?: string
    readonly desktopSessionId?: string
    readonly includeBase64: boolean
    readonly artifactRoot?: string
  },
): Promise<CloudComputerToolExecutionResult> {
  const action = String(args.action ?? '') as ComputerBrowserAction
  if (!COMPUTER_BROWSER_ACTIONS.includes(action)) {
    return {
      ok: false,
      action,
      error_code: CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
      message: `Unsupported computer_browser action: ${String(args.action)}`,
    }
  }

  const browserArgs: Record<string, unknown> = {}
  for (const key of [
    'url',
    'viewId',
    'target',
    'ref',
    'startTarget',
    'endTarget',
    'text',
    'query',
    'depth',
    'clear',
    'submit',
    'values',
    'fields',
    'key',
    'button',
    'doubleClick',
    'fullPage',
    'tabAction',
    'tabIndex',
    'accept',
    'promptText',
    'paths',
    'waitMs',
    'waitText',
    'waitTextGone',
    'code',
  ]) {
    if (args[key] !== undefined) {
      browserArgs[key] = args[key]
    }
  }

  const res = await service.callBrowser({
    ...ctx,
    action,
    args: browserArgs,
  })

  const rawBase64 = typeof res.screenshotBase64 === 'string' ? res.screenshotBase64 : undefined
  const output: Record<string, unknown> = { ...res }
  delete output.screenshotBase64

  if (rawBase64 && rawBase64.length > 0) {
    const buf = Buffer.from(rawBase64, 'base64')
    const saved = await saveScreenshotArtifact(buf, {
      ...(ctx.artifactRoot !== undefined ? { artifactRoot: ctx.artifactRoot } : {}),
      prefix: `browser-${res.desktopSessionId}`,
    })
    output.screenshotPath = saved.path
    if (ctx.includeBase64) {
      output.screenshotBase64 = rawBase64
    }
    output.message = `Browser screenshot captured (${saved.bytesWritten} bytes) and saved to ${saved.path}`
  }

  return {
    ok: true,
    action,
    ...output,
  }
}

async function executeTerminalTool(
  service: CloudComputerService,
  args: Record<string, unknown>,
  ctx: {
    readonly actorType: 'agent'
    readonly actorId: string
    readonly actorLabel: string
    readonly dshSessionId: string
    readonly expectedRevision?: number
    readonly computerId?: string
    readonly desktopSessionId?: string
  },
): Promise<CloudComputerToolExecutionResult> {
  const action = String(args.action ?? '') as ComputerTerminalAction
  switch (action) {
    case 'exec': {
      const command = typeof args.command === 'string' ? args.command : ''
      if (!command.trim()) {
        return {
          ok: false,
          action,
          error_code: CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
          message: 'command is required for exec',
        }
      }
      const cwd = optionalString(args.cwd)
      const res = await service.execTerminal({
        ...ctx,
        command,
        ...(cwd !== undefined ? { cwd } : {}),
        ...(typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}),
      })
      return {
        ok: true,
        action,
        computerId: res.computerId,
        desktopSessionId: res.desktopSessionId,
        lock: res.lock,
        exitCode: res.exitCode,
        signal: res.signal,
        stdout: res.stdout,
        stderr: res.stderr,
      }
    }
    case 'pty_start': {
      const cwd = optionalString(args.cwd)
      const res = await service.startPty({
        ...ctx,
        ...(cwd !== undefined ? { cwd } : {}),
        ...(typeof args.cols === 'number' ? { cols: args.cols } : {}),
        ...(typeof args.rows === 'number' ? { rows: args.rows } : {}),
      })
      return {
        ok: true,
        action,
        computerId: res.computerId,
        desktopSessionId: res.desktopSessionId,
        ptyId: res.ptyId,
        running: res.running === true,
        lock: res.lock,
      }
    }
    case 'pty_write': {
      const ptyId = optionalString(args.ptyId)
      if (!ptyId) {
        return {
          ok: false,
          action,
          error_code: CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
          message: 'ptyId is required for pty_write',
        }
      }
      const res = await service.writePty({
        ...ctx,
        ptyId,
        ...(typeof args.input === 'string' ? { input: args.input } : {}),
        ...(typeof args.cols === 'number' ? { cols: args.cols } : {}),
        ...(typeof args.rows === 'number' ? { rows: args.rows } : {}),
      })
      return {
        ok: true,
        action,
        computerId: res.computerId,
        desktopSessionId: res.desktopSessionId,
        ptyId: res.ptyId,
        running: res.running === true,
        lock: res.lock,
      }
    }
    case 'pty_read': {
      const ptyId = optionalString(args.ptyId)
      if (!ptyId) {
        return {
          ok: false,
          action,
          error_code: CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
          message: 'ptyId is required for pty_read',
        }
      }
      const res = await service.readPty({
        ...ctx,
        ptyId,
        ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
      })
      return {
        ok: true,
        action,
        computerId: res.computerId,
        desktopSessionId: res.desktopSessionId,
        ptyId: res.ptyId,
        running: res.running,
        exitCode: res.exitCode,
        output: res.output,
        nextOffset: res.nextOffset,
        writeRevoked: res.writeRevoked,
      }
    }
    case 'pty_kill': {
      const ptyId = optionalString(args.ptyId)
      if (!ptyId) {
        return {
          ok: false,
          action,
          error_code: CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
          message: 'ptyId is required for pty_kill',
        }
      }
      const res = await service.killPty({ ...ctx, ptyId })
      return {
        ok: true,
        action,
        computerId: res.computerId,
        desktopSessionId: res.desktopSessionId,
        ptyId: res.ptyId,
        killed: res.killed === true,
        lock: res.lock,
      }
    }
    default:
      return {
        ok: false,
        action,
        error_code: CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
        message: `Unsupported computer_terminal action: ${String(args.action)}`,
      }
  }
}

/**
 * Creates the 4 native DSH `tools.register` definitions backed by CloudComputerService.
 * Native DSH tools always persist screenshots to a Host temp path and return text summaries.
 */
export function createNativeCloudComputerTools(
  service: CloudComputerService,
  options: {
    readonly artifactRoot?: string
    readonly resolveActorLabel?: (dshSessionId: string, agent: unknown) => string
    readonly resolveWorkspaceDir?: (dshSessionId: string, agent: unknown) => string | undefined
  } = {},
): readonly Record<string, unknown>[] {
  return CLOUD_COMPUTER_TOOL_SCHEMAS.map((schema) => ({
    name: schema.name,
    description: schema.description,
    parameters: schema.parameters,
    output: {
      schema: { type: 'object' },
      render: (_args: unknown, result: unknown) => [
        { type: 'text', text: formatCloudComputerToolText(result) },
      ],
    },
    isConcurrencySafe: () => true,
    async execute(args: Record<string, unknown>, exec: { readonly signal?: AbortSignal; readonly agent?: unknown }) {
      const dshSessionId = readAgentSessionId(exec.agent)
      if (!dshSessionId) {
        throw new Error('Native Cloud Computer tool is missing the DSH session identity')
      }
      const actorLabel = options.resolveActorLabel?.(dshSessionId, exec.agent)
        ?? `DSH Agent`
      const workspaceDir = options.resolveWorkspaceDir?.(dshSessionId, exec.agent)
      return executeCloudComputerTool(service, schema.name, args, {
        dshSessionId,
        actorLabel,
        ...(workspaceDir !== undefined ? { workspaceDir } : {}),
        includeBase64: false,
        ...(options.artifactRoot !== undefined ? { artifactRoot: options.artifactRoot } : {}),
        ...(exec.signal !== undefined ? { signal: exec.signal } : {}),
      })
    },
  }))
}

export function formatCloudComputerToolText(result: unknown): string {
  if (typeof result === 'string') return result
  return JSON.stringify(result, null, 2)
}

function readAgentSessionId(agent: unknown): string {
  if (typeof agent !== 'object' || agent === null) return ''
  const value = agent as {
    readonly id?: unknown
    readonly session?: { readonly header?: { readonly id?: unknown } }
  }
  const headerId = value.session?.header?.id
  if (typeof headerId === 'string' && headerId.trim()) return headerId.trim()
  return typeof value.id === 'string' ? value.id.trim() : ''
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}
