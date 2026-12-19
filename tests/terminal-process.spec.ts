import assert from 'node:assert/strict'
import test from 'node:test'
import { TerminalRuntimeManager } from '../data/build/dist/host/terminal/runtime-manager.js'
import { CodingNsTerminalService } from '../data/build/dist/host/terminal/terminal-service.js'
import {
  InMemoryTerminalStorePersistence,
  CodingNsTerminalStore,
} from '../data/build/dist/host/terminal/terminal-store.js'
import {
  InMemoryTerminalProcessStorePersistence,
  TerminalProcessStore,
} from '../data/build/dist/host/terminal/terminal-process-store.js'
import { TerminalProcessService } from '../data/build/dist/host/terminal/terminal-process-service.js'
import { createTerminalProcessFeature } from '../data/build/dist/host/features/terminal-process.js'
import { CodingNsRpcTable } from '../data/build/dist/host/rpc-table.js'
import { FeatureResourceScopeImpl } from '../data/build/dist/features/registry.js'

class FakeRuntimeAdapter {
  runtimeTypes = ['local-pty']
  sessions = new Map()
  /** 模拟 backend 从持久 shell 拿到的真实退出码；缺失表示运行时丢失。 */
  exits = new Map()
  attachments = new Map()
  writes = []
  attachCount = 0
  nextPid = 1000

  async create({ session }) {
    const current = this.sessions.get(session.runtimeSessionKey)
    if (current) return this.identity(session, current.pid)
    const process = { pid: ++this.nextPid, session }
    this.sessions.set(session.runtimeSessionKey, process)
    this.exits.delete(session.runtimeSessionKey)
    return this.identity(session, process.pid)
  }

  async inspect(session) {
    const process = this.sessions.get(session.runtimeSessionKey)
    return this.identity(session, process?.pid ?? null, process !== undefined)
  }

  async attach(input) {
    this.attachCount += 1
    const id = `attachment-${this.attachments.size + 1}`
    this.attachments.set(id, input)
    return { attachmentId: id, identity: this.identity(input.session, this.sessions.get(input.session.runtimeSessionKey)?.pid ?? null) }
  }

  async write({ attachmentId, data }) {
    if (!this.attachments.has(attachmentId)) throw new Error('attach missing')
    this.writes.push(data)
  }
  async resize() {}
  async detach(id) { this.attachments.delete(id) }
  async terminate(session) { this.sessions.delete(session.runtimeSessionKey) }

  identity(session, pid, alive = pid !== null) {
    const exitCode = this.exits.get(session.runtimeSessionKey)
    return {
      alive,
      runtimeSessionKey: session.runtimeSessionKey,
      runtimePid: pid,
      shellPid: pid,
      ...(alive ? {} : { exitCode: exitCode ?? null }),
    }
  }
}

async function setup() {
  const adapter = new FakeRuntimeAdapter()
  const terminalService = new CodingNsTerminalService(
    new CodingNsTerminalStore(new InMemoryTerminalStorePersistence()),
    new TerminalRuntimeManager([adapter]),
    () => new Date('2026-09-23T00:00:00.000Z'),
  )
  await terminalService.initialize()
  const processService = new TerminalProcessService(
    new TerminalProcessStore(new InMemoryTerminalProcessStorePersistence()),
    {
      hostId: 'host-a',
      terminalService,
      resolveWorkspaceRoot: (workspaceId) => workspaceId === 'workspace-a' ? '/workspace/a' : null,
      now: () => new Date('2026-09-23T00:00:00.000Z'),
    },
  )
  await processService.initialize()
  return { adapter, terminalService, processService }
}

function profile() {
  return {
    id: 'dev', workspaceId: 'workspace-a', name: '开发服务', cwdRelative: 'web',
    command: '/usr/bin/node', args: ['server.js'], env: { NODE_ENV: 'development' },
    shell: { profileId: 'bash', path: '/bin/bash', args: ['-i'], name: 'bash' },
    runtimeType: 'local-pty', runtimeMode: 'pty',
  }
}

test('Host 先创建 pty 命令进程，再返回可附着终端和 ProcessInstance', async () => {
  const { adapter, processService } = await setup()
  await processService.createProfile(profile())
  const result = await processService.launch({ workspaceId: 'workspace-a', profileId: 'dev', dshSessionId: 'session-a', cols: 80, rows: 24 })

  assert.equal(result.instance.state, 'running')
  assert.equal(result.instance.resolvedCommand.cwd.replaceAll('\\', '/'), '/workspace/a/web')
  assert.equal(result.instance.pid, 1001)
  assert.equal(result.terminal.id, result.instance.terminalId)
  const runtimeSession = [...adapter.sessions.values()][0].session
  assert.equal(runtimeSession.commandPath, '/usr/bin/node')
  assert.deepEqual(runtimeSession.commandArgs, ['server.js'])
  assert.deepEqual(runtimeSession.commandEnv, { NODE_ENV: 'development' })
})

test('调试快捷启动先创建交互 Shell，再写入命令并保留 Shell', async () => {
  const { adapter, processService } = await setup()
  await processService.createProfile(profile())
  const result = await processService.launch({ workspaceId: 'workspace-a', profileId: 'dev', cols: 80, rows: 24, commandMode: 'shell-input' })

  assert.equal(result.instance.state, 'running')
  assert.equal(result.instance.pid, null)
  assert.equal(result.terminal.title, '开发服务(bash)')
  const runtimeSession = [...adapter.sessions.values()][0].session
  assert.equal(runtimeSession.commandPath, undefined)
  assert.equal(runtimeSession.commandArgs, undefined)
  assert.deepEqual(runtimeSession.commandEnv, { NODE_ENV: 'development' })
  assert.deepEqual(adapter.writes, ["'/usr/bin/node' 'server.js'\n"])
  assert.equal(adapter.attachCount, 1)
  assert.equal(adapter.attachments.size, 1)
})

test('停止 ProcessInstance 才会结束它对应的终端运行时', async () => {
  const { adapter, processService } = await setup()
  await processService.createProfile(profile())
  const launched = await processService.launch({ workspaceId: 'workspace-a', profileId: 'dev', cols: 80, rows: 24 })
  const stopped = await processService.stop(launched.instance.id)

  assert.equal(stopped.state, 'exited')
  assert.equal(adapter.sessions.size, 0)
})

test('PTY 自然退出会同步收敛 ProcessInstance 终态', async () => {
  const { adapter, processService } = await setup()
  await processService.createProfile(profile())
  const launched = await processService.launch({ workspaceId: 'workspace-a', profileId: 'dev', cols: 80, rows: 24 })
  const monitor = [...adapter.attachments.values()][0]
  // 运行时消失且 backend 报告真实退出码 3，才算"进程退出"。
  adapter.sessions.clear()
  adapter.exits.set(monitor.session.runtimeSessionKey, 3)
  monitor.onExit(3)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(processService.getInstance(launched.instance.id)?.state, 'exited')
  assert.equal(processService.getInstance(launched.instance.id)?.exitCode, 3)
})

test('连接层断开不会把 ProcessInstance 写成 exited', async () => {
  const { adapter, processService } = await setup()
  await processService.createProfile(profile())
  const launched = await processService.launch({ workspaceId: 'workspace-a', profileId: 'dev', cols: 80, rows: 24 })
  const monitor = [...adapter.attachments.values()][0]
  // 客户端以 1 退出但没有真实退出码：只能报告运行时丢失。
  adapter.sessions.clear()
  monitor.onExit(1)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(processService.getInstance(launched.instance.id)?.state, 'lost')
  assert.notEqual(processService.getInstance(launched.instance.id)?.exitCode, 1)
})

test('启动项工作目录不能越出 Workspace', async () => {
  const { processService } = await setup()
  await assert.rejects(
    processService.createProfile({ ...profile(), cwdRelative: '../outside' }),
    /Workspace 内相对路径/u,
  )
})

test('terminalProcess RPC 只转发启动意图并返回 Host 生成的实例', async () => {
  const { processService } = await setup()
  const rpc = new CodingNsRpcTable()
  const resources = new FeatureResourceScopeImpl()
  createTerminalProcessFeature().start({
    descriptor: createTerminalProcessFeature().descriptor,
    resources,
    services: { terminalProcesses: processService, rpc },
  })
  const target = rpc.resolve('terminalProcess/profile/create')
  assert.ok(target)
  await target.handler('profile/create', {
    id: 'dev', workspaceId: 'workspace-a', name: '开发服务', cwdRelative: 'web', command: '/usr/bin/node',
    args: ['server.js'], env: {}, runtimeType: 'local-pty', runtimeMode: 'pty',
    shell: { profileId: 'bash', path: '/bin/bash', args: ['-i'], name: 'bash' },
  })
  const launch = rpc.resolve('terminalProcess/launch')
  assert.ok(launch)
  const result = await launch.handler('launch', { workspaceId: 'workspace-a', profileId: 'dev', cols: 80, rows: 24 })
  assert.equal(result.instance.state, 'running')
  await resources.dispose()
})

async function createManualTerminal(terminalService, terminalId, dshSessionId) {
  return terminalService.create({
    scope: { hostId: 'host-a', workspaceId: 'workspace-a', dshSessionId },
    terminalId,
    runtimeType: 'local-pty',
    shell: profile().shell,
    cwd: '/workspace/a',
    cols: 80,
    rows: 24,
  })
}

test('Agent 能看到并读写用户手动打开的侧栏终端，且区分来源', async () => {
  const { adapter, terminalService, processService } = await setup()
  adapter.captureHistory = async () => 'manual output'
  await createManualTerminal(terminalService, 'manual-1', 'session-a')
  await processService.createProfile(profile())
  const launched = await processService.launch({ workspaceId: 'workspace-a', profileId: 'dev', dshSessionId: 'session-a', cols: 80, rows: 24 })

  const visible = processService.listWorkspaceTerminalsForSession('workspace-a', 'session-a')
  assert.deepEqual(visible.map((terminal) => [terminal.id, terminal.origin]).sort(), [
    [launched.terminal.id, 'launch'],
    ['manual-1', 'manual'],
  ].sort())
  // 手动终端按工作区共享：同工作区的其他会话也能看到，与侧栏一致。
  assert.deepEqual(processService.listWorkspaceTerminalsForSession('workspace-a', 'session-b').map((terminal) => terminal.id), ['manual-1'])

  assert.deepEqual(await processService.readSessionTerminalOutput('workspace-a', 'session-b', 'manual-1', 1024), { text: 'manual output', truncated: false })
  await processService.writeSessionTerminalInput('workspace-a', 'session-b', 'manual-1', 'ls\r')
  assert.deepEqual(adapter.writes, ['ls\r'])
})

test('其他会话的调试启动实例不会被当成手动终端泄露', async () => {
  const { processService } = await setup()
  await processService.createProfile(profile())
  const launched = await processService.launch({ workspaceId: 'workspace-a', profileId: 'dev', dshSessionId: 'session-a', cols: 80, rows: 24 })

  assert.deepEqual(processService.listWorkspaceTerminalsForSession('workspace-a', 'session-b'), [])
  await assert.rejects(processService.readSessionTerminalOutput('workspace-a', 'session-b', launched.terminal.id, 1024), /不属于该会话/u)
  await assert.rejects(processService.writeSessionTerminalInput('workspace-a', 'session-b', launched.terminal.id, 'x'), /不属于该会话/u)
})

test('已关闭的手动终端和其他工作区的终端不会出现在 Agent 列表里', async () => {
  const { terminalService, processService } = await setup()
  await createManualTerminal(terminalService, 'manual-1', 'session-a')
  await terminalService.close({ hostId: 'host-a', workspaceId: 'workspace-a', dshSessionId: 'session-a', terminalId: 'manual-1' })

  assert.deepEqual(processService.listWorkspaceTerminalsForSession('workspace-a', 'session-a'), [])
  await assert.rejects(processService.writeSessionTerminalInput('workspace-a', 'session-a', 'manual-1', 'x'), /不属于该会话/u)
})

test('按会话绑定的终端只对自己的会话可见，且不需要工作区根目录', async () => {
  const { terminalService, processService } = await setup()
  await terminalService.create({
    scope: { hostId: 'host-a', workspaceId: 'session:session-a', dshSessionId: 'session-a' },
    terminalId: 'own-1',
    runtimeType: 'local-pty',
    shell: profile().shell,
    cwd: '/workspace/a',
    cols: 80,
    rows: 24,
  })

  assert.deepEqual(processService.listWorkspaceTerminalsForSession('session:session-a', 'session-a').map((terminal) => terminal.id), ['own-1'])
  // 别的会话不能借用 `session:session-a` 这个范围，也不能把它当成普通工作区去查。
  assert.throws(() => processService.listWorkspaceTerminalsForSession('session:session-a', 'session-b'), /工作区不可用/u)
})
