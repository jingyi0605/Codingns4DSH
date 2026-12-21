import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  BrowserController,
  type PlaywrightBrowserLike,
  type PlaywrightPageLike,
} from '../src/browser-controller.js'
import { CLOUD_COMPUTER_ERROR_CODES, DaemonHttpError } from '../src/contracts.js'
import { DesktopController } from '../src/desktop-controller.js'
import { LockManager } from '../src/lock-manager.js'
import { buildSessionEnv, SessionManager } from '../src/session-manager.js'
import { TerminalFileController } from '../src/terminal-file-controller.js'

const execFileAsync = promisify(execFile)

test('DesktopController: xdotool actions, abort releases all keys, and MJPEG stops when viewers leave', async () => {
  const lockManager = new LockManager()
  const sessionManager = new SessionManager({ lockManager, dryRun: true })
  await sessionManager.init()

  const recordedCommands: Array<{ cmd: string; args: readonly string[] }> = []
  let feedStopCount = 0
  let emitFrame: ((buf: Buffer) => void) | undefined

  const desktop = new DesktopController({
    sessionManager,
    lockManager,
    captureScreenshotFn: async () => Buffer.from('PNG_BYTES'),
    runCommand: async (_session, cmd, args, opts) => {
      recordedCommands.push({ cmd, args })
      if (args.includes('click') && opts.signal) {
        // Simulate long-running xdotool interrupted by user takeover
        await new Promise((_resolve, reject) => {
          opts.signal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      return Buffer.alloc(0)
    },
    mjpegFeedFactory: (_session, _fps, onFrame) => {
      emitFrame = onFrame
      return () => {
        feedStopCount += 1
      }
    },
  })

  // Read-only screenshot works even when locked by someone else
  await lockManager.mutateLock({
    sessionId: 'default',
    actorType: 'user',
    actorId: 'viewer-1',
    actorLabel: 'User',
    mode: 'takeover',
  })
  const shot = await desktop.captureScreenshot('default')
  assert.equal(shot.toString(), 'PNG_BYTES')

  await lockManager.release({ sessionId: 'default', actorId: 'viewer-1' })

  // Start agent action, then user takeover aborts it and triggers full key/mouse release
  const actionPromise = desktop.performActions(
    'default',
    { actorType: 'agent', actorId: 'agent-1', actorLabel: 'Agent 1' },
    [{ action: 'click', x: 100, y: 200 }],
  )
  await new Promise((r) => setTimeout(r, 20))

  await lockManager.mutateLock({
    sessionId: 'default',
    actorType: 'user',
    actorId: 'viewer-1',
    actorLabel: 'User',
    mode: 'takeover',
  })

  await assert.rejects(() => actionPromise)
  const releaseCmd = recordedCommands.find(
    (entry) => entry.cmd === 'xdotool' && entry.args[0] === 'keyup' && entry.args.includes('mouseup'),
  )
  assert.ok(releaseCmd, 'Expected full keyup/mouseup release after abort')

  // MJPEG stream lifecycle: starts on subscribe and stops automatically when last viewer leaves
  const ac = new AbortController()
  const { stream, close } = desktop.openMjpegStream('default', 4, ac.signal)
  assert.equal(desktop.hasActiveFeed('default'), true)
  assert.equal(sessionManager.getSessionInfo('default').viewerCount, 1)

  emitFrame?.(Buffer.from('--cloud-computer-frame\r\nContent-type: image/jpeg\r\n\r\nJPG\r\n'))
  const reader = stream.getReader()
  const chunk = await reader.read()
  assert.equal(chunk.done, false)
  assert.ok(chunk.value && chunk.value.length > 0)

  close()
  assert.equal(desktop.hasActiveFeed('default'), false)
  assert.equal(sessionManager.getSessionInfo('default').viewerCount, 0)
  assert.equal(feedStopCount, 1)

  // stopAllFeeds() must immediately close waiting subscribers (e.g. during restart / snapshot jump)
  const ac2 = new AbortController()
  const stream2 = desktop.openMjpegStream('default', 4, ac2.signal)
  assert.equal(sessionManager.getSessionInfo('default').viewerCount, 1)
  const reader2 = stream2.stream.getReader()
  const pendingRead = reader2.read()
  desktop.stopAllFeeds()
  const ended = await pendingRead
  assert.equal(ended.done, true)
  assert.equal(desktop.hasActiveFeed('default'), false)
  assert.equal(sessionManager.getSessionInfo('default').viewerCount, 0)
  assert.equal(feedStopCount, 2)
})

test('BrowserController: read-only actions bypass lock, writes enforce lock & takeover abort', async () => {
  const lockManager = new LockManager()
  const sessionManager = new SessionManager({ lockManager, dryRun: true })
  await sessionManager.init()

  let currentUrl = 'about:blank'
  const fakePage: PlaywrightPageLike = {
    url: () => currentUrl,
    title: async () => 'Test Page',
    goto: async (url) => {
      currentUrl = url
    },
    goBack: async () => undefined,
    screenshot: async () => Buffer.from('FAKE_PNG'),
    bringToFront: async () => undefined,
    close: async () => undefined,
    locator: () => ({
      click: async () => undefined,
      dblclick: async () => undefined,
      hover: async () => undefined,
      fill: async () => undefined,
      type: async () => undefined,
      press: async () => undefined,
      selectOption: async () => [],
      dragTo: async () => undefined,
      setInputFiles: async () => undefined,
      first: function () {
        return this
      },
    }),
    keyboard: { press: async () => undefined },
    evaluate: (async () => []) as PlaywrightPageLike['evaluate'],
    waitForTimeout: async () => undefined,
    on: () => undefined,
    isClosed: () => false,
  }
  const fakeBrowser: PlaywrightBrowserLike = {
    contexts: () => [{ pages: () => [fakePage], newPage: async () => fakePage }],
    close: async () => undefined,
    isConnected: () => true,
  }

  const browser = new BrowserController({
    sessionManager,
    lockManager,
    connectOverCDP: async () => fakeBrowser,
  })

  // User locks session
  await lockManager.mutateLock({
    sessionId: 'default',
    actorType: 'user',
    actorId: 'viewer-1',
    actorLabel: 'User',
    mode: 'takeover',
  })

  // Agent read-only screenshot succeeds without holding lock
  const shot = await browser.call('default', {
    action: 'screenshot',
    actorType: 'agent',
    actorId: 'agent-1',
    actorLabel: 'Agent 1',
  })
  assert.equal(shot.ok, true)
  assert.equal(shot.screenshotBase64, Buffer.from('FAKE_PNG').toString('base64'))

  // Agent write action (navigate) rejected while user holds lock
  await assert.rejects(
    () =>
      browser.call('default', {
        action: 'navigate',
        args: { url: 'https://example.com' },
        actorType: 'agent',
        actorId: 'agent-1',
        actorLabel: 'Agent 1',
      }),
    (err: unknown) =>
      err instanceof DaemonHttpError &&
      err.errorCode === CLOUD_COMPUTER_ERROR_CODES.SESSION_LOCKED,
  )

  // Release lock -> agent auto-acquires and navigates
  await lockManager.release({ sessionId: 'default', actorId: 'viewer-1' })
  const nav = await browser.call('default', {
    action: 'navigate',
    args: { url: 'https://example.com' },
    actorType: 'agent',
    actorId: 'agent-1',
    actorLabel: 'Agent 1',
  })
  assert.equal(nav.url, 'https://example.com')
  assert.equal(lockManager.getLock('default').holderId, 'agent:agent-1')
})

test('TerminalFileController: path traversal block, exec process-group kill on takeover, and PTY write revocation without killing shell', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-term-'))
  const wsDir = join(dir, 'workspace')
  const outsideFile = join(dir, 'secret.txt')
  await mkdir(wsDir, { recursive: true })
  await writeFile(outsideFile, 'top-secret', 'utf8')
  await symlink(outsideFile, join(wsDir, 'escape-link'))

  const lockManager = new LockManager()
  const sessionManager = new SessionManager({
    lockManager,
    workspaceRoot: wsDir,
    boxHome: join(dir, 'home'),
    dryRun: true,
  })
  await sessionManager.init()

  const controller = new TerminalFileController({
    sessionManager,
    lockManager,
    workspaceRoot: wsDir,
  })

  try {
    // Path traversal & symlink escape rejected
    await assert.rejects(
      () => controller.readFile('default', '../secret.txt'),
      (err: unknown) =>
        err instanceof DaemonHttpError &&
        err.errorCode === CLOUD_COMPUTER_ERROR_CODES.PATH_OUT_OF_BOUNDS,
    )
    await assert.rejects(
      () => controller.readFile('default', 'escape-link'),
      (err: unknown) =>
        err instanceof DaemonHttpError &&
        err.errorCode === CLOUD_COMPUTER_ERROR_CODES.PATH_OUT_OF_BOUNDS,
    )

    // Atomic file write & read
    const writeRes = await controller.writeFile(
      'default',
      { actorType: 'agent', actorId: 'agent-1', actorLabel: 'Agent 1' },
      'hello/world.txt',
      'hello cloud computer',
    )
    assert.equal(writeRes.bytesWritten, 20)
    assert.equal(await readFile(join(wsDir, 'hello/world.txt'), 'utf8'), 'hello cloud computer')

    // Exec aborted on user takeover
    const execPromise = controller.exec('default', {
      command: 'sleep 30',
      actorType: 'agent',
      actorId: 'agent-1',
      actorLabel: 'Agent 1',
    })
    await new Promise((r) => setTimeout(r, 150))
    await lockManager.mutateLock({
      sessionId: 'default',
      actorType: 'user',
      actorId: 'viewer-1',
      actorLabel: 'User',
      mode: 'takeover',
    })
    await assert.rejects(
      () => execPromise,
      (err: unknown) =>
        err instanceof DaemonHttpError &&
        err.errorCode === CLOUD_COMPUTER_ERROR_CODES.SESSION_LOCKED,
    )
    await lockManager.release({ sessionId: 'default', actorId: 'viewer-1' })

    // PTY: agent starts shell, user takeover revokes agent write access WITHOUT killing the shell
    const started = await controller.startPty({
      sessionId: 'default',
      actorType: 'agent',
      actorId: 'agent-1',
      actorLabel: 'Agent 1',
    })
    assert.equal(started.running, true)

    await controller.writePty({
      sessionId: 'default',
      ptyId: started.ptyId,
      input: 'echo AGENT_LINE\n',
      actorType: 'agent',
      actorId: 'agent-1',
      actorLabel: 'Agent 1',
    })
    await new Promise((r) => setTimeout(r, 200))

    // User takes over
    await lockManager.mutateLock({
      sessionId: 'default',
      actorType: 'user',
      actorId: 'viewer-1',
      actorLabel: 'User',
      mode: 'takeover',
    })

    const ptyRec = controller.getPtyRecordForTest(started.ptyId)!
    assert.equal(ptyRec.running, true, 'Interactive shell must remain alive after takeover')
    assert.equal(ptyRec.writeRevoked, true, 'Agent write permission must be revoked')

    // Agent can no longer write to PTY
    await assert.rejects(
      () =>
        controller.writePty({
          sessionId: 'default',
          ptyId: started.ptyId,
          input: 'echo SHOULD_FAIL\n',
          actorType: 'agent',
          actorId: 'agent-1',
          actorLabel: 'Agent 1',
        }),
      (err: unknown) =>
        err instanceof DaemonHttpError &&
        err.errorCode === CLOUD_COMPUTER_ERROR_CODES.SESSION_LOCKED,
    )

    // User who now holds the lock CAN continue typing in the same PTY!
    await controller.writePty({
      sessionId: 'default',
      ptyId: started.ptyId,
      input: 'echo USER_TOOK_OVER\n',
      actorType: 'user',
      actorId: 'viewer-1',
      actorLabel: 'User',
    })
    await new Promise((r) => setTimeout(r, 250))

    const output = controller.readPty('default', started.ptyId, 0)
    assert.equal(output.running, true)
    assert.ok(output.output.includes('AGENT_LINE'))
    assert.ok(output.output.includes('USER_TOOK_OVER'))

    await controller.terminateAllPtys()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('SessionManager.ensureBrowserRunning: fast-fails with stderr on early crash and terminates hung browser on timeout', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-browser-launch-'))
  const crashScript = join(dir, 'crash-launch.sh')
  const hangScript = join(dir, 'hang-launch.sh')
  await writeFile(
    crashScript,
    '#!/bin/sh\necho "GLib: creating thread gdbus: Resource temporarily unavailable" >&2\nexit 133\n',
    'utf8',
  )
  await chmod(crashScript, 0o755)
  await writeFile(hangScript, '#!/bin/sh\nsleep 30\n', 'utf8')
  await chmod(hangScript, 0o755)

  try {
    // 1. Early crash must fail fast (well under 3s) and include exit code + stderr summary
    const lock1 = new LockManager()
    const sm1 = new SessionManager({
      lockManager: lock1,
      dryRun: true,
      workspaceRoot: dir,
      boxHome: dir,
      screenLaunchPath: crashScript,
    })
    await sm1.init()
    const runtime1 = sm1.getSession('default')
    ;(runtime1 as { cdpPort: number }).cdpPort = 59391
    ;(sm1 as unknown as { dryRun: boolean }).dryRun = false

    const startedAt = Date.now()
    await assert.rejects(
      () => sm1.ensureBrowserRunning('default', 8_000),
      (err: unknown) =>
        err instanceof DaemonHttpError &&
        err.errorCode === CLOUD_COMPUTER_ERROR_CODES.BROWSER_UNAVAILABLE &&
        err.message.includes('exit code 133') &&
        err.message.includes('Resource temporarily unavailable'),
    )
    assert.ok(Date.now() - startedAt < 3_000, 'Expected early crash to fail fast instead of waiting full timeout')
    assert.equal(runtime1.browserProcess, null)
    assert.equal(runtime1.browserRunning, false)

    // 2. Hung process without CDP must be terminated on timeout and cleared from session
    const lock2 = new LockManager()
    const sm2 = new SessionManager({
      lockManager: lock2,
      dryRun: true,
      workspaceRoot: dir,
      boxHome: dir,
      screenLaunchPath: hangScript,
    })
    await sm2.init()
    const runtime2 = sm2.getSession('default')
    ;(runtime2 as { cdpPort: number }).cdpPort = 59392
    ;(sm2 as unknown as { dryRun: boolean }).dryRun = false

    await assert.rejects(
      () => sm2.ensureBrowserRunning('default', 400),
      (err: unknown) =>
        err instanceof DaemonHttpError &&
        err.errorCode === CLOUD_COMPUTER_ERROR_CODES.BROWSER_UNAVAILABLE &&
        err.message.includes('timed out after 400ms and terminated'),
    )
    assert.equal(runtime2.browserProcess, null)
    assert.equal(runtime2.browserRunning, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('buildSessionEnv: passes through non-empty proxy env vars without leaking unrelated secrets', async () => {
  const lockManager = new LockManager()
  const sessionManager = new SessionManager({ lockManager, dryRun: true })
  await sessionManager.init()
  const session = sessionManager.getSession('default')

  const env = buildSessionEnv(session, {
    LANG: 'en_US.UTF-8',
    HTTP_PROXY: 'http://10.0.0.1:7890',
    HTTPS_PROXY: 'http://10.0.0.1:7890',
    NO_PROXY: 'localhost,127.0.0.1',
    ALL_PROXY: 'socks5://10.0.0.1:7891',
    http_proxy: 'http://10.0.0.2:7890',
    https_proxy: '   ',
    no_proxy: '',
    all_proxy: 'socks5://10.0.0.2:7891',
    CLOUD_COMPUTER_PAIRING_CODE: 'SECRET-PAIRING-CODE',
    UNRELATED_SECRET: 'do-not-leak',
  })

  assert.equal(env.LANG, 'en_US.UTF-8')
  assert.equal(env.HTTP_PROXY, 'http://10.0.0.1:7890')
  assert.equal(env.HTTPS_PROXY, 'http://10.0.0.1:7890')
  assert.equal(env.NO_PROXY, 'localhost,127.0.0.1')
  assert.equal(env.ALL_PROXY, 'socks5://10.0.0.1:7891')
  assert.equal(env.http_proxy, 'http://10.0.0.2:7890')
  assert.equal(env.https_proxy, undefined)
  assert.equal(env.no_proxy, undefined)
  assert.equal(env.all_proxy, 'socks5://10.0.0.2:7891')
  assert.equal(env.CLOUD_COMPUTER_PAIRING_CODE, undefined)
  assert.equal(env.UNRELATED_SECRET, undefined)
})

test('screen-launch and chromium-webgl config enable SwiftShader fallback for interactive and headless Chromium', async () => {
  const testDir = dirname(fileURLToPath(import.meta.url))
  const cloudComputerDir = resolve(testDir, '../../../..')
  const screenLaunchPath = join(cloudComputerDir, 'scripts/screen-launch')
  const chromiumWebglConfig = join(cloudComputerDir, 'config/chromium-webgl')

  const tempDir = await mkdtemp(join(tmpdir(), 'cc-screen-launch-'))
  const fakeChrome = join(tempDir, 'google-chrome')
  await writeFile(fakeChrome, '#!/bin/sh\nprintf "%s\\n" "$@"\n', 'utf8')
  await chmod(fakeChrome, 0o755)

  try {
    const interactive = await execFileAsync('/bin/sh', [screenLaunchPath, 'chromium', 'http://localhost:8765/index.html'], {
      env: {
        ...process.env,
        CLOUD_COMPUTER_TOOLS_DIR: tempDir,
        CLOUD_COMPUTER_BROWSER_PROFILE: join(tempDir, 'profile'),
        CLOUD_COMPUTER_BROWSER_DEBUG_PORT: '9300',
      },
    })
    const interactiveArgs = interactive.stdout.trim().split('\n')
    assert.ok(interactiveArgs.includes('--enable-unsafe-swiftshader'))
    assert.ok(interactiveArgs.includes('--remote-debugging-port=9300'))
    assert.equal(interactiveArgs.at(-1), 'http://localhost:8765/index.html')

    const headless = await execFileAsync(
      '/bin/sh',
      [screenLaunchPath, 'chromium', '--headless=new', '--dump-dom', 'http://localhost:8765/index.html'],
      {
        env: {
          ...process.env,
          CLOUD_COMPUTER_TOOLS_DIR: tempDir,
        },
      },
    )
    const headlessArgs = headless.stdout.trim().split('\n')
    assert.ok(headlessArgs.includes('--enable-unsafe-swiftshader'))
    assert.ok(headlessArgs.includes('--headless=new'))

    const configCheck = await execFileAsync(
      '/bin/sh',
      ['-c', `CHROMIUM_FLAGS="--existing"; . "${chromiumWebglConfig}"; printf "%s" "$CHROMIUM_FLAGS"`],
    )
    assert.ok(configCheck.stdout.includes('--existing'))
    assert.ok(configCheck.stdout.includes('--enable-unsafe-swiftshader'))
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})
