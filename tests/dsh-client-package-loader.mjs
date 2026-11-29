import { readFile } from 'node:fs/promises'

const packages = new Set([
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-slots',
])

export function resolve(specifier, context, nextResolve) {
  if (packages.has(specifier)) return nextResolve(`${specifier}/client`, context)
  return nextResolve(specifier, context)
}

export async function load(url, context, nextLoad) {
  if (!/\/dsh-client-ui-(?:primitives|slots)\/lib\/client\.js$/u.test(url)) return nextLoad(url, context)
  const entry = await readFile(new URL(url), 'utf8')
  const names = new Set(Array.from(entry.matchAll(/\bexports\.([A-Za-z_$][\w$]*)\s*=/gu), match => match[1]))
  // These Client entries register browser factories. Execute the published factories in Node
  // with the real React dependencies and package-relative chunk resolution.
  return { shortCircuit: true, format: 'module', source: `
    import { createRequire } from 'node:module'
    import { readFileSync } from 'node:fs'
    const require = createRequire(import.meta.url)
    const factories = new Map()
    const modules = new Map()
    const window = { addEventListener() {}, __ModuleLoader__: { load({ chunk, factory }) {
      factories.set(chunk === undefined ? '.' : './' + chunk, factory)
    } } }
    const document = new Proxy({}, { get(_target, key) {
      if (globalThis.document !== undefined) {
        const value = globalThis.document[key]
        return typeof value === 'function' ? value.bind(globalThis.document) : value
      }
      if (key === 'compatMode') return 'CSS1Compat'
      if (key === 'createElement') return () => ({
        set innerHTML(html) {
          const decoderRequire = createRequire(require.resolve('micromark-util-decode-string'))
          const { decodeNamedCharacterReference } = decoderRequire('decode-named-character-reference')
          this.textContent = decodeNamedCharacterReference(html.slice(1, -1)) || html
        },
      })
    } })
    function register(url) { new Function('window', 'document', readFileSync(url, 'utf8'))(window, document) }
    function load(specifier) {
      if (!specifier.startsWith('.')) return require(specifier)
      if (!modules.has(specifier)) modules.set(specifier, factories.get(specifier)(load))
      return modules.get(specifier)
    }
    load.async = async specifier => {
      if (specifier.startsWith('./') && !factories.has(specifier)) register(new URL(specifier, import.meta.url))
      return load(specifier)
    }
    register(new URL(import.meta.url))
    const client = load('.')
    ${[...names].map(name => `export const ${name} = client.${name}`).join('\n')}
  ` }
}
