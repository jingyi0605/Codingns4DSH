import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CLOUD_COMPUTER_DEFAULT_IMAGE,
  CLOUD_COMPUTER_IMAGE_REPOSITORY,
  buildCloudComputerDockerRunCommand,
  buildCloudComputerDockerUpgradeCommand,
  buildCloudComputerVersionedImage,
} from '../data/build/dist/shared/contracts/cloud-computer.js'
import { CloudComputerLocalDockerManager } from '../data/build/dist/host/modules/cloud-computer/local-docker.js'

test('buildCloudComputerDockerRunCommand renders a single-line command targeting GHCR image with custom performance options', () => {
  const cmd = buildCloudComputerDockerRunCommand({
    port: 8791,
    pairingCode: 'CC-ABCD-2345',
    memoryLimit: '6g',
    cpus: '4',
    shmSize: '1g',
    pidsLimit: 2048,
    screenWidth: 1920,
    screenHeight: 1080,
    containerName: 'cc-gpu-box',
  })
  assert.match(cmd, /^docker run -d /)
  assert.match(cmd, /--name cc-gpu-box/)
  assert.match(cmd, /-p 8791:8790/)
  assert.match(cmd, /-e CLOUD_COMPUTER_PAIRING_CODE=CC-ABCD-2345/)
  assert.match(cmd, /--memory=6g --memory-swap=6g --cpus=4 --pids-limit=2048 --shm-size=1g/)
  assert.match(cmd, /-e CLOUD_COMPUTER_SCREEN_WIDTH=1920 -e CLOUD_COMPUTER_SCREEN_HEIGHT=1080/)
  assert.match(cmd, /-v cc_gpu_box_workspace:\/workspace/)
  assert.match(cmd, /-v cc_gpu_box_store:\/computer-store/)
  assert.ok(cmd.endsWith(CLOUD_COMPUTER_DEFAULT_IMAGE))
})

test('CloudComputerLocalDockerManager probes ready, missing CLI, and stopped daemon states', async () => {
  const readyMgr = new CloudComputerLocalDockerManager({
    runDocker: async () => ({ code: 0, stdout: '27.4.1\n', stderr: '' }),
    probePort: async (port: number) => port !== 8790,
  })
  const readyEnv = await readyMgr.probeEnvironment(new Set([8791]))
  assert.equal(readyEnv.available, true)
  assert.equal(readyEnv.daemonRunning, true)
  assert.equal(readyEnv.dockerVersion, '27.4.1')
  assert.equal(readyEnv.suggestedPort, 8792)
  assert.equal(readyEnv.defaultImage, CLOUD_COMPUTER_DEFAULT_IMAGE)

  const missingMgr = new CloudComputerLocalDockerManager({
    runDocker: async () => ({ code: -1, stdout: '', stderr: 'ENOENT', notFound: true }),
    probePort: async () => true,
  })
  const missingEnv = await missingMgr.probeEnvironment()
  assert.equal(missingEnv.available, false)
  assert.equal(missingEnv.daemonRunning, false)

  const stoppedMgr = new CloudComputerLocalDockerManager({
    runDocker: async () => ({ code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' }),
    probePort: async () => true,
  })
  const stoppedEnv = await stoppedMgr.probeEnvironment()
  assert.equal(stoppedEnv.available, true)
  assert.equal(stoppedEnv.daemonRunning, false)
  assert.match(stoppedEnv.error ?? '', /Cannot connect/)
})

test('CloudComputerLocalDockerManager pulls missing image, starts container, controls lifecycle, and removes container+volumes', async () => {
  const calls: Array<readonly string[]> = []
  const stages: string[] = []
  let healthCalls = 0

  const manager = new CloudComputerLocalDockerManager({
    runDocker: async (args: readonly string[]) => {
      calls.push(args)
      if (args[0] === 'version') return { code: 0, stdout: '27.4.1\n', stderr: '' }
      if (args[0] === 'image' && args[1] === 'inspect') return { code: 1, stdout: '', stderr: 'No such image' }
      return { code: 0, stdout: 'ok\n', stderr: '' }
    },
    probePort: async () => true,
    fetchImpl: (async () => {
      healthCalls += 1
      return new Response(JSON.stringify({ ok: healthCalls >= 2 }), {
        status: healthCalls >= 2 ? 200 : 503,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch,
    waitReadyTimeoutMs: 5_000,
    waitPollIntervalMs: 10,
  })

  const installed = await manager.installContainer({
    memoryLimit: '3g',
    cpus: '2',
    onProgress: (stage: string) => stages.push(stage),
  })

  assert.deepEqual(stages, ['pulling', 'creating', 'waiting'])
  assert.match(installed.metadata.containerName, /^dsh-cc-[0-9a-f]{6}$/)
  assert.match(installed.pairingCode, /^CC-[A-Z0-9]{4}-[A-Z0-9]{4}$/)
  assert.equal(installed.metadata.image, CLOUD_COMPUTER_DEFAULT_IMAGE)
  assert.equal(installed.metadata.port, 8790)
  assert.ok(calls.some((c) => c[0] === 'pull' && c[1] === CLOUD_COMPUTER_DEFAULT_IMAGE))
  assert.ok(calls.some((c) => c[0] === 'run' && c.includes('127.0.0.1:8790:8790') && c.includes('1024')))

  await manager.controlContainer(installed.metadata.containerName, 'stop')
  await manager.controlContainer(installed.metadata.containerName, 'start')
  await manager.removeContainer(installed.metadata.containerName, {
    removeVolumes: true,
    volumePrefix: installed.metadata.volumePrefix,
  })

  assert.ok(calls.some((c) => c[0] === 'stop' && c[1] === installed.metadata.containerName))
  assert.ok(calls.some((c) => c[0] === 'start' && c[1] === installed.metadata.containerName))
  assert.ok(calls.some((c) => c[0] === 'rm' && c[1] === '-f' && c[2] === installed.metadata.containerName))
  assert.ok(
    calls.some(
      (c) =>
        c[0] === 'volume' &&
        c[1] === 'rm' &&
        c.includes(`${installed.metadata.volumePrefix}_workspace`) &&
        c.includes(`${installed.metadata.volumePrefix}_store`),
    ),
  )
})

test('buildCloudComputerVersionedImage and buildCloudComputerDockerUpgradeCommand preserve volumes without resetting pairing code', () => {
  assert.equal(
    buildCloudComputerVersionedImage('0.2.0'),
    `${CLOUD_COMPUTER_IMAGE_REPOSITORY}:0.2.0`,
  )
  assert.equal(
    buildCloudComputerVersionedImage('0.2.0', 'localhost:5000/team/cc:0.1.0'),
    'localhost:5000/team/cc:0.2.0',
  )
  assert.equal(
    buildCloudComputerVersionedImage('0.2.0', `${CLOUD_COMPUTER_IMAGE_REPOSITORY}@sha256:abcdef`),
    `${CLOUD_COMPUTER_IMAGE_REPOSITORY}:0.2.0`,
  )

  const upgradeCmd = buildCloudComputerDockerUpgradeCommand({
    image: `${CLOUD_COMPUTER_IMAGE_REPOSITORY}:0.2.0`,
    containerName: 'cc-prod',
    port: 8792,
    memoryLimit: '4g',
    cpus: '4',
    screenWidth: 1920,
    screenHeight: 1080,
  })
  assert.match(upgradeCmd, /^docker pull ghcr\.io\/jingyi0605\/codingns4dsh-cloud-computer:0\.2\.0 && docker rm -f cc-prod && docker run -d /)
  assert.match(upgradeCmd, /-p 8792:8790/)
  assert.match(upgradeCmd, /-v cc_prod_workspace:\/workspace/)
  assert.match(upgradeCmd, /-v cc_prod_store:\/computer-store/)
  assert.doesNotMatch(upgradeCmd, /CLOUD_COMPUTER_PAIRING_CODE/)
})

test('CloudComputerLocalDockerManager.upgradeContainer pulls target image and recreates container preserving volumes', async () => {
  const calls: Array<readonly string[]> = []
  const stages: string[] = []
  const manager = new CloudComputerLocalDockerManager({
    runDocker: async (args: readonly string[]) => {
      calls.push(args)
      if (args[0] === 'version') return { code: 0, stdout: '27.4.1\n', stderr: '' }
      if (args[0] === 'inspect' && args[1] === '-f' && args[2] === '{{.Image}}') {
        return { code: 0, stdout: 'sha256:old-image-id\n', stderr: '' }
      }
      return { code: 0, stdout: 'ok\n', stderr: '' }
    },
    probePort: async () => true,
    fetchImpl: (async () =>
      new Response(JSON.stringify({ ok: true, version: '0.2.0', protocolVersion: 1 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch,
    waitReadyTimeoutMs: 2_000,
    waitPollIntervalMs: 10,
  })

  const result = await manager.upgradeContainer({
    metadata: {
      containerName: 'dsh-cc-123456',
      image: `${CLOUD_COMPUTER_IMAGE_REPOSITORY}:0.1.0`,
      volumePrefix: 'dsh_cc_123456',
      memoryLimit: '3g',
      cpus: '2',
      port: 8790,
    },
    targetImage: `${CLOUD_COMPUTER_IMAGE_REPOSITORY}:0.2.0`,
    screenWidth: 1600,
    screenHeight: 900,
    onProgress: (stage: string) => stages.push(stage),
  })

  assert.deepEqual(stages, ['pulling', 'stopping', 'recreating', 'waiting'])
  assert.equal(result.metadata.image, `${CLOUD_COMPUTER_IMAGE_REPOSITORY}:0.2.0`)
  assert.equal(result.previousImage, `${CLOUD_COMPUTER_IMAGE_REPOSITORY}:0.1.0`)
  assert.ok(calls.some((c) => c[0] === 'pull' && c[1] === `${CLOUD_COMPUTER_IMAGE_REPOSITORY}:0.2.0`))
  assert.ok(calls.some((c) => c[0] === 'rm' && c[1] === '-f' && c[2] === 'dsh-cc-123456'))
  assert.ok(!calls.some((c) => c[0] === 'volume' && c[1] === 'rm'), 'Upgrade must never delete persistent volumes')
  const runCall = calls.find((c) => c[0] === 'run')!
  assert.ok(runCall)
  assert.ok(runCall.includes('dsh_cc_123456_store:/computer-store'))
  assert.ok(runCall.includes('CLOUD_COMPUTER_SCREEN_WIDTH=1600'))
  assert.ok(!runCall.some((arg) => arg.startsWith('CLOUD_COMPUTER_PAIRING_CODE=')))
})

test('CloudComputerLocalDockerManager.upgradeContainer rolls back to previous image if upgraded container fails to start', async () => {
  const calls: Array<readonly string[]> = []
  const stages: string[] = []
  let runCount = 0
  const manager = new CloudComputerLocalDockerManager({
    runDocker: async (args: readonly string[]) => {
      calls.push(args)
      if (args[0] === 'version') return { code: 0, stdout: '27.4.1\n', stderr: '' }
      if (args[0] === 'inspect' && args[1] === '-f' && args[2] === '{{.Image}}') {
        return { code: 0, stdout: 'sha256:old-good-image\n', stderr: '' }
      }
      if (args[0] === 'run') {
        runCount += 1
        if (runCount === 1) {
          return { code: 1, stdout: '', stderr: 'broken entrypoint in new image' }
        }
        return { code: 0, stdout: 'container-id\n', stderr: '' }
      }
      return { code: 0, stdout: 'ok\n', stderr: '' }
    },
    probePort: async () => true,
    fetchImpl: (async () =>
      new Response(JSON.stringify({ ok: true, version: '0.1.0', protocolVersion: 1 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch,
    waitReadyTimeoutMs: 2_000,
    waitPollIntervalMs: 10,
  })

  await assert.rejects(
    () =>
      manager.upgradeContainer({
        metadata: {
          containerName: 'dsh-cc-abcdef',
          image: `${CLOUD_COMPUTER_IMAGE_REPOSITORY}:0.1.0`,
          volumePrefix: 'dsh_cc_abcdef',
          memoryLimit: '3g',
          cpus: '2',
          port: 8790,
        },
        targetImage: `${CLOUD_COMPUTER_IMAGE_REPOSITORY}:0.2.0`,
        onProgress: (stage: string) => stages.push(stage),
      }),
    /broken entrypoint in new image/,
  )

  assert.ok(stages.includes('rolling_back'))
  const runCalls = calls.filter((c) => c[0] === 'run')
  assert.equal(runCalls.length, 2)
  assert.equal(runCalls[0]![runCalls[0]!.length - 1], `${CLOUD_COMPUTER_IMAGE_REPOSITORY}:0.2.0`)
  assert.equal(runCalls[1]![runCalls[1]!.length - 1], 'sha256:old-good-image')
})
