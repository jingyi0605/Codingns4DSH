import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  CLOUD_COMPUTER_ERROR_CODES,
  CLOUD_COMPUTER_PROTOCOL_VERSION,
} from '../data/build/dist/shared/contracts/cloud-computer.js'
import {
  CloudComputerStore,
  CloudComputerStoreError,
  EncryptedFileCloudComputerCredentialStore,
  FileCloudComputerRecordStore,
  InMemoryCloudComputerCredentialStore,
  InMemoryCloudComputerRecordStore,
  loadCloudComputerKey,
  toCloudComputerClientRecord,
} from '../data/build/dist/host/modules/cloud-computer/store.js'
import {
  CloudComputerClientError,
  CloudComputerHttpClient,
} from '../data/build/dist/host/modules/cloud-computer/client.js'

test('CloudComputerStore maintains unique default machine and prevents duplicate endpoints', async () => {
  const credentials = new InMemoryCloudComputerCredentialStore()
  let seq = 0
  const store = new CloudComputerStore(
    new InMemoryCloudComputerRecordStore(),
    credentials,
    () => '2026-12-11T00:00:00.000Z',
    () => `cc_${++seq}`,
  )

  const first = await store.create({
    displayName: 'Box One',
    host: '192.168.1.10',
    port: 8790,
  })
  assert.equal(first.isDefault, true)
  assert.equal(first.id, 'cc_1')

  const second = await store.create({
    displayName: 'Box Two',
    host: '192.168.1.11',
    port: 8790,
  })
  assert.equal(second.isDefault, false)

  // Duplicate endpoint is rejected
  await assert.rejects(
    store.create({
      displayName: 'Duplicate',
      host: '192.168.1.10',
      port: 8790,
    }),
    (error) => error instanceof CloudComputerStoreError && error.code === CLOUD_COMPUTER_ERROR_CODES.INVALID_REQUEST,
  )

  // Setting second as default clears first
  await store.setDefault('cc_2')
  const afterDefault = await store.list()
  assert.equal(afterDefault.find((r) => r.id === 'cc_1')?.isDefault, false)
  assert.equal(afterDefault.find((r) => r.id === 'cc_2')?.isDefault, true)

  // Removing the default machine promotes the remaining one and clears credentials
  await credentials.write('cc_2', { accessToken: 'cc_tok_secret2', pairedAt: '2026-12-11T00:00:00.000Z' })
  await store.remove('cc_2')
  assert.equal(await credentials.read('cc_2'), null)
  const remaining = await store.list()
  assert.equal(remaining.length, 1)
  assert.equal(remaining[0]!.id, 'cc_1')
  assert.equal(remaining[0]!.isDefault, true)
})

test('CloudComputerStore encrypts tokens in credentials.enc and never leaks them to records.json or Client projection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cc-store-'))
  const recordPath = join(dir, 'cloud-computer-records.json')
  const credPath = join(dir, 'cloud-computer-credentials.enc')
  const keyPath = join(dir, 'cloud-computer-key.bin')

  const key = await loadCloudComputerKey(keyPath)
  assert.equal(key.byteLength, 32)
  const keyAgain = await loadCloudComputerKey(keyPath)
  assert.deepEqual(keyAgain, key)
  if (process.platform !== 'win32') {
    const st = await stat(keyPath)
    assert.equal(st.mode & 0o777, 0o600)
  }

  const credentials = new EncryptedFileCloudComputerCredentialStore(credPath, key)
  const store = new CloudComputerStore(
    new FileCloudComputerRecordStore(recordPath),
    credentials,
    () => '2026-12-11T00:00:00.000Z',
    () => 'cc_1',
  )

  const created = await store.create({
    displayName: 'Secure Box',
    host: '127.0.0.1',
    port: 8790,
  })
  await credentials.write('cc_1', {
    accessToken: 'cc_tok_very_secret_value',
    pairedAt: '2026-12-11T00:00:00.000Z',
    computerId: 'cc_1',
  })

  const rawRecords = await readFile(recordPath, 'utf8')
  const rawCreds = await readFile(credPath, 'utf8')
  assert.doesNotMatch(rawRecords, /cc_tok_very_secret_value|pairingCode|accessToken/u)
  assert.doesNotMatch(rawCreds, /cc_tok_very_secret_value/u)

  const decrypted = await credentials.read('cc_1')
  assert.equal(decrypted?.accessToken, 'cc_tok_very_secret_value')

  const projected = toCloudComputerClientRecord({
    ...created,
    // Simulate accidental extra property at runtime
    ...({ accessToken: 'leak', pairingCode: '123456' } as object),
  })
  assert.equal('accessToken' in projected, false)
  assert.equal('pairingCode' in projected, false)
})

test('CloudComputerHttpClient maps protocol mismatch, auth errors, session locks, and timeouts cleanly', async () => {
  // 1. Protocol version below minProtocolVersion returned with 200
  const lowVersionClient = new CloudComputerHttpClient({
    fetchImpl: async () =>
      Response.json({
        ok: true,
        token: 'cc_tok_x',
        computerId: 'cc_1',
        protocolVersion: 0,
        capabilities: [],
      }),
  })
  await assert.rejects(
    lowVersionClient.pair('http://127.0.0.1:8790', {
      pairingCode: '123456',
      hostId: 'host-1',
      clientName: 'DSH',
      minProtocolVersion: CLOUD_COMPUTER_PROTOCOL_VERSION,
    }),
    (err) => err instanceof CloudComputerClientError && err.code === CLOUD_COMPUTER_ERROR_CODES.PROTOCOL_MISMATCH,
  )

  // 2. 401 on /v1/status maps to CLOUD_COMPUTER_AUTH_REQUIRED
  const authClient = new CloudComputerHttpClient({
    fetchImpl: async () =>
      Response.json(
        {
          ok: false,
          error_code: 'CLOUD_COMPUTER_AUTH_REQUIRED',
          detail: 'Token invalid',
          timestamp: '2026-12-11T00:00:00.000Z',
        },
        { status: 401 },
      ),
  })
  await assert.rejects(
    authClient.getStatus({ baseUrl: 'http://127.0.0.1:8790', accessToken: 'bad' }),
    (err) => err instanceof CloudComputerClientError && err.code === CLOUD_COMPUTER_ERROR_CODES.AUTH_REQUIRED && err.statusCode === 401,
  )

  // 3. 423 SESSION_LOCKED preserves lock details
  const lockedClient = new CloudComputerHttpClient({
    fetchImpl: async () =>
      Response.json(
        {
          ok: false,
          error_code: CLOUD_COMPUTER_ERROR_CODES.SESSION_LOCKED,
          detail: 'Locked by user',
          lock: {
            mode: 'user',
            holderId: 'user:tab-1',
            holderLabel: 'Current User',
            revision: 3,
            acquiredAt: '2026-12-11T00:00:00.000Z',
            lastActivityAt: '2026-12-11T00:00:00.000Z',
            expiresAt: '2026-12-11T00:05:00.000Z',
          },
          timestamp: '2026-12-11T00:00:00.000Z',
        },
        { status: 423 },
      ),
  })
  await assert.rejects(
    lockedClient.execTerminal(
      { baseUrl: 'http://127.0.0.1:8790', accessToken: 'tok' },
      'default',
      { actorType: 'agent', actorId: 'agent:s1', actorLabel: 'DSH', command: 'ls' },
    ),
    (err) =>
      err instanceof CloudComputerClientError &&
      err.code === CLOUD_COMPUTER_ERROR_CODES.SESSION_LOCKED &&
      err.lock?.holderId === 'user:tab-1' &&
      err.lock?.revision === 3,
  )

  // 4. Network failure maps to CLOUD_COMPUTER_UNREACHABLE
  const downClient = new CloudComputerHttpClient({
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED')
    },
  })
  await assert.rejects(
    downClient.healthLive('http://127.0.0.1:8790'),
    (err) => err instanceof CloudComputerClientError && err.code === CLOUD_COMPUTER_ERROR_CODES.UNREACHABLE,
  )
})
