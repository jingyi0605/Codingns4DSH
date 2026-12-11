import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { AptTracker } from './apt-tracker.js'

async function main(): Promise<void> {
  const mode = process.argv[2] ?? 'post'
  const storeRoot = process.env.CLOUD_COMPUTER_STORE_ROOT ?? '/computer-store'
  const tracker = new AptTracker({ storeRoot })

  await mkdir(join(storeRoot, 'apt', 'archives', 'partial'), { recursive: true, mode: 0o700 })
  await mkdir(join(storeRoot, 'apt', 'lists', 'partial'), { recursive: true, mode: 0o700 })

  if (mode === 'post') {
    await tracker.recordCurrentPackages()
  }
}

main().catch((error) => {
  console.warn('[cloud-computer apt-hook]', error instanceof Error ? error.message : String(error))
})
