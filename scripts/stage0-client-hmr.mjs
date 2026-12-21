import { statSync } from 'node:fs'

export const name = 'codingns-stage0-client-hmr'
export const inject = ['clientModules', 'webServer']
export const EVENTS_ENDPOINT = '/plugins/events'
const DEFAULT_POLL_INTERVAL_MS = 500

/** Browser performs a full page reload instead of modules.entries.reload to avoid stale terminal registrations. */
export const reloadScript = `(() => {
  const source = new EventSource('plugins/events');
  const packageId = '@jingyi0605/dsh-more-agents';
  let revision;
  let timer;
  source.addEventListener('message', (event) => {
    let frame;
    try { frame = JSON.parse(event.data); } catch { return; }
    if (!frame || typeof frame !== 'object') return;
    const next = frame.type === 'rebuilt' && frame.id === packageId
      ? frame.rev
      : frame.type === 'graph' && Array.isArray(frame.graph?.entries)
        ? frame.graph.entries.find((entry) => entry.id === packageId)?.rev
        : undefined;
    if (typeof next !== 'string' || next === revision) return;
    if (revision !== undefined || frame.type === 'rebuilt') {
      clearTimeout(timer);
      timer = setTimeout(() => { source.close(); location.reload(); }, 1000);
    }
    revision = next;
  });
  addEventListener('pagehide', () => { clearTimeout(timer); source.close(); }, { once: true });
})();`

function sseData(frame) {
  return `data: ${JSON.stringify(frame)}\n\n`
}

function bundleStat(path) {
  const bundle = statSync(path)
  return {
    mtimeMs: bundle.mtimeMs,
    ctimeMs: bundle.ctimeMs,
    size: bundle.size,
  }
}

function sameBundleStat(left, right) {
  return left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs
    && left.size === right.size
}

function minimalGraph(clientModules) {
  const entries = clientModules.graph()?.entries
  return {
    entries: Array.isArray(entries)
      ? entries.map((entry) => ({ id: entry.id, rev: entry.rev }))
      : [],
  }
}

/**
 * Self-contained Stage0 client HMR bridge built on public `clientModules` and `webServer` services.
 * Avoids coupling to `@deepseek-ai/dsh-client-hmr`'s internal package layout and transport protocol.
 */
export async function apply(ctx, config = {}) {
  const pollIntervalMs = typeof config.pollIntervalMs === 'number' && config.pollIntervalMs >= 1
    ? config.pollIntervalMs
    : DEFAULT_POLL_INTERVAL_MS
  const warn = (error) => {
    if (typeof ctx.logger?.warn === 'function') ctx.logger.warn(error)
    else console.warn('codingns-stage0-client-hmr:', error)
  }

  const watched = new Map()

  const publish = (id, watch, current) => {
    try {
      ctx.clientModules.rebuilt(id)
    } catch (error) {
      if (error && typeof error === 'object' && error.code === 'ENOENT') {
        watch.dirty = true
        return
      }
      warn(error)
    }
    watch.mtimeMs = current.mtimeMs
    watch.ctimeMs = current.ctimeMs
    watch.size = current.size
    watch.dirty = false
  }

  const watchRow = (id, baseline) => {
    const watch = { ...baseline, dirty: false }
    watched.set(id, watch)
    let current
    try {
      current = bundleStat(baseline.path)
    } catch (error) {
      watch.dirty = true
      if (!(error && typeof error === 'object' && error.code === 'ENOENT')) warn(error)
      return
    }
    if (!sameBundleStat(current, watch)) publish(id, watch, current)
  }

  const pollWatches = () => {
    for (const [id, watch] of watched) {
      let current
      try {
        current = bundleStat(watch.path)
      } catch (error) {
        watch.dirty = true
        if (!(error && typeof error === 'object' && error.code === 'ENOENT')) warn(error)
        continue
      }
      if (!watch.dirty && sameBundleStat(current, watch)) continue
      publish(id, watch, current)
    }
  }

  const syncWatches = () => {
    const rows = new Map()
    const entries = ctx.clientModules.graph()?.entries ?? []
    for (const row of entries) {
      const watch = ctx.clientModules.artifactBaseline(row.id)
      if (watch !== undefined) rows.set(row.id, watch)
    }
    for (const [id, watch] of watched) {
      if (rows.get(id)?.path === watch.path) continue
      watched.delete(id)
    }
    for (const [id, watch] of rows) {
      if (!watched.has(id)) watchRow(id, watch)
    }
  }

  ctx.effect(() => {
    syncWatches()
    const unsubscribe = ctx.clientModules.onGraphChanged(syncWatches)
    const timer = setInterval(pollWatches, pollIntervalMs)
    timer.unref?.()
    return () => {
      unsubscribe()
      clearInterval(timer)
      watched.clear()
    }
  }, 'codingns-stage0-client-hmr: bundle watches')

  const connections = new Set()
  const broadcast = (frame) => {
    const line = sseData(frame)
    for (const res of connections) {
      if (res.writableEnded || res.destroyed) {
        connections.delete(res)
        continue
      }
      try {
        res.write(line)
      } catch {
        connections.delete(res)
      }
    }
  }

  const publishGraph = () => {
    broadcast({ type: 'graph', graph: minimalGraph(ctx.clientModules) })
  }

  const connect = (req, res) => {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      'connection': 'keep-alive',
    })
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    const detach = () => {
      connections.delete(res)
    }
    connections.add(res)
    res.on('close', detach)
    res.on('error', detach)
    res.write(': connected\n\n')
    res.write(sseData({ type: 'graph', graph: minimalGraph(ctx.clientModules) }))
  }

  ctx.effect(() => {
    const disposeRoute = ctx.webServer.register({
      kind: 'exact',
      path: EVENTS_ENDPOINT,
      handler: (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405)
          res.end()
          return
        }
        connect(req, res)
      },
    })
    const unsubscribeGraph = ctx.clientModules.onGraphChanged(publishGraph)
    const unsubscribeRebuilt = ctx.clientModules.onRebuilt((id, rev) => {
      broadcast({ type: 'rebuilt', id, rev })
    })
    return () => {
      unsubscribeGraph()
      unsubscribeRebuilt()
      disposeRoute()
      for (const res of connections) res.destroy?.()
      connections.clear()
    }
  }, 'codingns-stage0-client-hmr: /plugins/events channel')

  ctx.on('webserver/index-inject', (table) => {
    table.push({ kind: 'script', placement: 'head', text: reloadScript })
  })
}
