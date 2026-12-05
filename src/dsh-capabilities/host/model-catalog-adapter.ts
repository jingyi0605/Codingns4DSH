/**
 * 统一读取 DSH Host 模型目录：
 * - DSH >=0.2.3-alpha.4：`ctx.modelController.catalog()`（由 `@deepseek-ai/dsh-api-settings-controller` 提供）
 * - DSH <=0.2.3-alpha.3：`ctx.sessionController.modelCatalog()`
 *
 * 业务与适配器统一消费这个边界函数，避免在多处散落版本分支。
 */
export type DshModelCatalogReader = () => Promise<unknown>

interface ContextLike {
  get?(name: string): unknown
}

function readService(context: unknown, name: string): Record<string, unknown> | undefined {
  if (typeof context !== 'object' || context === null) return undefined
  let value: unknown
  if (typeof (context as ContextLike).get === 'function') {
    try {
      value = (context as ContextLike).get!(name)
    } catch {
      value = undefined
    }
  } else {
    value = (context as Record<string, unknown>)[name]
  }
  return isRecord(value) ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 从单个控制器对象中提取目录读取函数（兼容直接传入 `modelController` 或 `sessionController` 的调用方）。
 */
export function readModelCatalogFromController(controller: unknown): DshModelCatalogReader | undefined {
  if (!isRecord(controller)) return undefined
  if (typeof controller.catalog === 'function') {
    const fn = controller.catalog as () => Promise<unknown>
    return () => fn.call(controller)
  }
  if (typeof controller.modelCatalog === 'function') {
    const fn = controller.modelCatalog as () => Promise<unknown>
    return () => fn.call(controller)
  }
  return undefined
}

/**
 * 从 DSH Host Context 解析可用的模型目录读取函数。
 * 优先使用 `modelController.catalog()`，缺失时回退到 `sessionController.modelCatalog()`。
 */
export function resolveHostModelCatalogReader(
  context: unknown,
  fallbackController?: unknown,
): DshModelCatalogReader | undefined {
  const fromModels = readModelCatalogFromController(readService(context, 'modelController'))
  if (fromModels !== undefined) return fromModels
  const fromFallback = readModelCatalogFromController(fallbackController)
  if (fromFallback !== undefined) return fromFallback
  return readModelCatalogFromController(readService(context, 'sessionController'))
}
