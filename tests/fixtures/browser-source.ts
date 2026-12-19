import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { build } from 'tsdown'

/** 将被测入口及其模块依赖一起送入无头浏览器，不读写 Stage0 产物。 */
export async function browserSource(t: TestContext, entry: string): Promise<string> {
  const [bundle] = await build({
    config: false, entry: [entry], platform: 'browser', format: 'iife', globalName: 'clientModule',
    write: false, clean: false, dts: false, sourcemap: false, logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"production"' },
    deps: { alwaysBundle: () => true, onlyBundle: false },
  })
  assert.ok(bundle)
  t.after(() => bundle[Symbol.asyncDispose]())
  const script = bundle.chunks.find(chunk => chunk.type === 'chunk')
  assert.ok(script && script.type === 'chunk')
  return script.code
}
