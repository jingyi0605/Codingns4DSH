import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import {
  dshButtonStyle,
  dshFieldStyle,
  dshPopupSurfaceStyle,
  dshThemeColor,
} from '../data/build/dist/client/theme.js'
import { invalidateSubscriptionUsageCache } from '../data/build/dist/client/subscription-slot.js'
import '../data/build/dist/client/provider-icon-assets.js'
import { providerIconUrl, PROVIDER_DEFINITIONS } from '../data/build/dist/client/provider-icons.js'
import { PROVIDER_ICON_FILES, PROVIDER_ICON_PATH } from '../data/build/dist/shared/provider-icon-resources.js'
import { CODINGNS_VERSION } from '../data/build/dist/shared/contracts/version.js'

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

test('表单控件使用 DSH 真实主题令牌', () => {
  assert.match(String(dshFieldStyle.background), /--dsw-specific-input-major/u)
  assert.match(String(dshFieldStyle.color), /--dsw-alias-label-primary/u)
  assert.match(String(dshFieldStyle.border), /--dsw-alias-border-l2/u)
  assert.match(String(dshButtonStyle.background), /--dsw-alias-button-elevated-fill/u)
  assert.match(String(dshButtonStyle.color), /--dsw-alias-label-primary/u)
})

test('弹窗表面同时设置 DSH 背景、前景和阴影', () => {
  assert.match(String(dshThemeColor.menuBackground), /--dsw-alias-bg-layer-3/u)
  assert.match(String(dshThemeColor.menuBackground), /--dsw-specific-menu/u)
  assert.doesNotMatch(String(dshThemeColor.menuBackground), /--dsw-alias-bg-l1/u, 'bg-l1 不是 DSH 令牌，不能留在回退链里')
  assert.match(String(dshPopupSurfaceStyle.background), /--dsw-specific-menu/u)
  assert.match(String(dshPopupSurfaceStyle.color), /--dsw-alias-label-primary/u)
  assert.match(String(dshPopupSurfaceStyle.boxShadow), /--dsw-elevation-prominent/u)
  assert.match(dshThemeColor.overlay, /--dsw-alias-bg-mask-1/u)
})

test('主题桥接与 Git 面板不再引用任何幽灵令牌', async () => {
  const files = [
    'src/client/theme.ts',
    'src/client/git-management.ts',
    'src/client/git-panel-styles.ts',
    'src/client/git-history-graph.ts',
  ]
  const sources = await Promise.all(files.map((file) => readFile(join(projectRoot, file), 'utf8')))
  // 这些令牌在 DSH 0.2.0-rc.1 的 401 个已定义令牌中都不存在，一旦写入就只会落到兜底值。
  // 用词边界匹配，避免把真实令牌（如 --dsw-alias-state-success-primary）误判成前缀相同的幽灵令牌。
  const ghosts = ['--dsw-alias-bg-l1', '--dsw-alias-bg-l2', '--dsw-alias-bg-primary', '--dsw-alias-bg-secondary', '--dsw-alias-bg-tertiary', '--dsw-alias-button-elevated-hover', '--dsw-alias-interactive-bg-selected', '--dsw-alias-state-danger', '--dsw-alias-state-success', '--dsw-elevation-l1', '--dsw-font-mono', '--dsw-font-family-mono']
  for (const [index, source] of sources.entries()) {
    for (const ghost of ghosts) {
      assert.doesNotMatch(source, new RegExp(`${ghost}(?![\\w-])`, 'u'), `${files[index]} 引用了幽灵令牌 ${ghost}`)
    }
  }
})

test('Git 面板的交互态由注入样式表提供且使用真实令牌', async () => {
  const source = await readFile(join(projectRoot, 'src/client/git-panel-styles.ts'), 'utf8')
  // 内联样式无法表达伪类，因此悬停/按下/聚焦/禁用必须落在注入的样式表里。
  // 禁用态统一走 `disabled` 常量插值，所以按引用次数统计而不是按字面量。
  const count = (pattern: RegExp): number => (source.match(pattern) ?? []).length
  assert.ok(count(/:hover:not\(:disabled\)/gu) >= 4, `悬停态覆盖不足：${count(/:hover:not\(:disabled\)/gu)}`)
  assert.ok(count(/:active:not\(:disabled\)/gu) >= 4, `按下态覆盖不足：${count(/:active:not\(:disabled\)/gu)}`)
  assert.ok(count(/:focus-visible/gu) >= 4, `聚焦态覆盖不足：${count(/:focus-visible/gu)}`)
  assert.ok(count(/\$\{disabled\}/gu) >= 5, `禁用态覆盖不足：${count(/\$\{disabled\}/gu)}`)
  assert.match(source, /--dsw-alias-interactive-bg-hover/u)
  assert.match(source, /--dsw-alias-interactive-bg-active/u)
  assert.match(source, /--dsw-focus-ring-width/u)
  assert.match(source, /--dsw-focus-ring-color/u)
  assert.match(source, /opacity:\.4;cursor:not-allowed/u)
  assert.match(source, /prefers-reduced-motion/u)
})

test('所有弹层组件复用跨 DSH 版本的实底主题令牌', async () => {
  const files = [
    'src/client/account-bar.ts',
    'src/client/debug/ui.ts',
    'src/client/workspace-session-archive-dom.ts',
    'src/client/subscription-slot.ts',
  ]
  const sources = await Promise.all(files.map((file) => readFile(join(projectRoot, file), 'utf8')))
  for (const source of sources) assert.doesNotMatch(source, /background:\s*['"]var\(--dsw-specific-menu/u)
})

test('所有 Client 表单不再引用不存在的旧主题令牌', async () => {
  const files = [
    'src/client/settings-section.ts',
    'src/client/features/lan-access-panel.ts',
    'src/client/features/reverse-proxy-panel.ts',
    'src/client/features/cli-adapters.ts',
    'src/client/features/workspace-session-enhancement-panel.ts',
    'src/client/workspace-session-logo-dom.ts',
    'src/client/cli-slots.ts',
  ]
  const sources = await Promise.all(files.map((file) => readFile(join(projectRoot, file), 'utf8')))
  const source = sources.join('\n')

  assert.doesNotMatch(source, /--dsw-alias-(?:bg-primary|bg-secondary|border-primary)/u)
  assert.equal(source.includes('dshSettingsFieldStyle'), true)
  assert.equal(source.includes('dshSettingsButtonStyle'), true)
  assert.equal(source.includes('dshPopupSurfaceStyle'), true)
  assert.equal(source.includes(dshThemeColor.labelPrimary), false, '组件应复用主题样式或令牌对象，不应复制令牌字符串')
})

test('切换外部 Agent 时模型选择器立即显示可访问的旋转加载状态', async () => {
  const source = await readFile(join(projectRoot, 'src/client/cli-slots.ts'), 'utf8')

  assert.match(source, /@keyframes codingns4dsh-cli-spin/u)
  assert.match(source, /className: 'codingns4dsh-cli-spinner'/u)
  assert.match(source, /'aria-busy': loading/u)
  assert.match(source, /role: loading \? 'status'/u)
  assert.match(source, /catalogState\?\.adapterId === selection\.adapterId/u)
  assert.match(source, /正在加载模型列表…/u)
  assert.match(source, /disabled: triggerDisabled/u)
  assert.match(source, /const triggerDisabled = !loading && modelUnavailable/u)
})

test('Agent 选择器位于模型左侧并显示完整 Provider Logo', async () => {
  const [slotSource, iconSource, bundleSource] = await Promise.all([
    readFile(join(projectRoot, 'src/client/cli-slots.ts'), 'utf8'),
    readFile(join(projectRoot, 'src/client/provider-icons.ts'), 'utf8'),
    readFile(join(projectRoot, 'data/build/dist/client/bundle.js'), 'utf8'),
  ])

  assert.match(slotSource, /id: 'codingns4dsh-agent',[\s\S]*?order: -20/u)
  assert.match(slotSource, /id: 'codingns4dsh-model',[\s\S]*?order: -10/u)
  assert.doesNotMatch(slotSource, /slots\.inject\('conversation\.input\.left'/u)
  assert.match(slotSource, /className: 'codingns4dsh-agent-trigger'/u)
  assert.match(slotSource, /className: 'codingns4dsh-agent-option'/u)
  assert.match(slotSource, /role: 'menuitemradio'/u)
  assert.match(slotSource, /CIRCULAR_PROVIDER_ICON_IDS = new Set\(\['gemini', 'grok'\]\)/u)
  assert.match(slotSource, /CIRCULAR_PROVIDER_ICON_IDS\.has\(adapterId\) \? \{ \.\.\.style, borderRadius: '50%' \} : style/u)
  // Agent 触发器、不支持项展开、模型触发器各使用一次。
  assert.equal(slotSource.match(/createElement\(NativeDropdownChevron/g)?.length, 3)
  assert.match(slotSource, /createElement\(NativeDropdownChevron, \{ open, locked \}\)/u)
  assert.match(slotSource, /viewBox: '0 0 14 14'/u)
  assert.match(slotSource, /M11\.8486 5\.5L11\.4238 5\.92383/u)
  assert.match(slotSource, /M10\.5 6V4\.75a3\.5 3\.5 0 0 0-7 0V6H3a1 1 0 0 0-1 1v4/u)
  assert.match(slotSource, /transform: !locked && open \?/u)
  assert.doesNotMatch(slotSource, /⌄/u)

  for (const [adapterId, filename] of Object.entries(PROVIDER_ICON_FILES)) {
    // 上游品牌也可以拥有图标，不必同时注册为可执行的 Agent。
    // Logo 已改为按需请求；验证每个 Provider 的真实 URL，而不是要求恢复首包内联图片。
    assert.equal(providerIconUrl(adapterId), `${PROVIDER_ICON_PATH}${filename}?v=${encodeURIComponent(CODINGNS_VERSION)}`)
    assert.ok(bundleSource.includes(filename), `Client 入口缺少 Logo 资源：${filename}`)
  }
  assert.ok(bundleSource.includes(PROVIDER_ICON_PATH), 'Client 入口应注册按需加载 Logo 的资源路径')
  for (const adapterId of Object.keys(PROVIDER_DEFINITIONS)) assert.ok(providerIconUrl(adapterId), `${adapterId} 缺少 Logo 映射`)
  assert.equal(PROVIDER_DEFINITIONS.r4, undefined)
  assert.notEqual(providerIconUrl('r4'), providerIconUrl('zcode'))
})

test('输入工具栏放不下时按 DSH 判定收起模型字段，超长名称保持滚动展示', async () => {
  const [source, quickPhraseSource] = await Promise.all([
    readFile(join(projectRoot, 'src/client/cli-slots.ts'), 'utf8'),
    readFile(join(projectRoot, 'src/client/quick-phrase-slot.ts'), 'utf8'),
  ])

  // 放不下时由 DSH 给控制行加 data-model-compact；插件不能强制 nowrap，
  // 否则工具行改为压缩权限/规划组，测量口径失真且内容溢出重叠。
  assert.doesNotMatch(source, /flex-wrap:nowrap!important/u)
  assert.match(source, /\[data-composer-card\] \[data-model-compact\] \.codingns4dsh-model-root \.codingns4dsh-model-name,/u)
  assert.match(source, /\[data-composer-card\] \[data-model-compact\] \.codingns4dsh-model-root \.codingns4dsh-model-effort\{display:none!important\}/u)
  assert.match(source, /\[data-composer-card\] \[data-model-compact\] \.codingns4dsh-model-root \.codingns4dsh-model-icon\{display:block!important;flex:none\}/u)
  // 收起图标经适配层解析，不绑定具体 DSH 版本的导出名。
  assert.match(source, /resolveDataIcon\(\)/u)
  assert.doesNotMatch(source, /IconDataOutline/u)
  assert.match(source, /className: 'codingns4dsh-model-icon'/u)
  assert.match(source, /className: 'codingns4dsh-model-effort'/u)
  assert.match(source, /data-composer-card\].*width:0;flex:1 1 0/u)
  assert.match(source, /codingns4dsh-model-root/u)
  assert.match(source, /const nativeTriggerStyle = \{ width: '100%'/u)
  assert.match(source, /@keyframes codingns4dsh-cli-model-scroll/u)
  assert.match(source, /ResizeObserver/u)
  assert.match(source, /data-overflow.*String\(scrollDistance > 0\)/u)
  assert.match(source, /const modelNameStyle = \{ minWidth: 0, maxWidth: 150, flex: '0 1 150px'/u)
  assert.doesNotMatch(source, /const modelNameStyle = \{[^}]*textOverflow/u)
  assert.match(source, /const agentRootStyle = \{[^}]*flex: '0 0 auto'/u)
  assert.match(source, /const agentTriggerLabelStyle = \{ flex: '0 0 auto', whiteSpace: 'nowrap'/u)
  // 顺序兜底：权限/规划组固定排在快捷短语之后，不依赖 JS 挂载时序。
  assert.match(quickPhraseSource, /\[data-composer-card\] \[class\*="_modes"\]\{order:\$\{QUICK_PHRASE_PERMISSION_ORDER\}\}/u)
})

test('快捷短语模态框层级高于宿主侧栏', async () => {
  const source = await readFile(join(projectRoot, 'src/client/quick-phrase-slot.ts'), 'utf8')
  assert.match(source, /const QUICK_PHRASE_MODAL_Z_INDEX = 10001/u)
  assert.match(source, /zIndex: QUICK_PHRASE_MODAL_Z_INDEX/u)
  assert.match(source, /zIndex: QUICK_PHRASE_MODAL_Z_INDEX \+ 1/u)
})

test('上下文计量 dock 保留稳定行高，避免数值投影短暂缺失时工具栏抖动', async () => {
  const source = await readFile(join(projectRoot, 'src/client/cli-slots.ts'), 'utf8')
  assert.match(source, /\[data-composer-card\] \+ div\{box-sizing:border-box;min-height:26px;align-items:center\}/u)
  assert.match(source, /svg\[viewBox="0 0 14 14"\] circle:last-child\{transition:stroke-dasharray \.18s ease,stroke \.18s ease\}/u)
})

test('订阅悬浮框按内容自适应且不产生横向滚动', async () => {
  const source = await readFile(join(projectRoot, 'src/client/subscription-slot.ts'), 'utf8')
  assert.match(source, /width: 'max-content'/u)
  assert.match(source, /maxWidth: 'min\(400px, calc\(100vw - 24px\)\)'/u)
  assert.match(source, /tableLayout: 'fixed'/u)
  assert.match(source, /overflow: 'visible'/u)
  assert.doesNotMatch(source, /sub2apiTableScrollStyle = \{ overflowX:/u)
})

test('Antigravity 与 CodeBuddy 会话启用订阅用量查询并显示底部入口', async () => {
  const source = await readFile(join(projectRoot, 'src/client/subscription-slot.ts'), 'utf8')
  assert.match(source, /adapterId is 'antigravity' \| 'command-code' \| 'codex' \| 'claude-code' \| 'codebuddy'/u)
  // 逐项断言而不是匹配整条 `||` 链：适配器增删会改变顺序，但不该让本用例失效。
  for (const adapterId of ['antigravity', 'claude-code', 'codebuddy', 'codebuddy-cn', 'dsh']) {
    assert.match(source, new RegExp(`adapterId === '${adapterId}'`, 'u'), `订阅入口缺少 ${adapterId} 适配器`)
  }
  // 查询经共享加载器合并并发请求，组件与加载器两端都必须接通。
  assert.match(source, /loadUsage\(props\.rpc, cacheKey,/u)
  assert.match(source, /callCliRpc<unknown>\(props\.rpc, 'subscription'/u)
  // 当前 Provider/模型变化后必须跳过配置短缓存，不能把旧上游继续投影到订阅入口。
  assert.match(source, /loadCliSessionConfig\(props\.rpc, sessionId, \{ force: true \}\)/u)
})

test('订阅弹层展示账号名并按会话模型区分配额组', async () => {
  const source = await readFile(join(projectRoot, 'src/client/subscription-slot.ts'), 'utf8')
  // 账号名来自上游可确认的登录标识，拿不到时整行不渲染
  assert.match(source, /usage\.accountName\?\.trim\(\) \|\| null/u)
  assert.match(source, /accountName !== null && createElement\('span', \{ style: accountMetaStyle \}, accountName\)/u)
  // 生效档位与账号持有的付费档位不一致时两个都要显示
  assert.match(source, /const paidPlanLabel = usage\.paidPlanType\?\.trim\(\) \|\| null/u)
  assert.match(source, /planText !== null && createElement\('span'/u)
  // Antigravity 的 Gemini 与 Claude/GPT 是两个独立配额组：读取键与请求都必须带模型
  assert.match(source, /const cacheKey = JSON\.stringify\(\[adapterId, selection\.providerId \?\? '', selection\.modelId \?\? '', sessionId, selection\.providerSessionId \?\? ''\]\)/u)
  assert.match(source, /callCliRpc<unknown>\(props\.rpc, 'subscription', payload/u)
  assert.match(source, /sessionId,\r?\n\s+adapterId,/u)
  assert.match(source, /\.\.\.\(selection\.modelId \? \{ modelId: selection\.modelId \} : \{\}\)/u)
})

test('订阅弹层按上游分组渲染多组额度', async () => {
  const source = await readFile(join(projectRoot, 'src/client/subscription-slot.ts'), 'utf8')
  // 分组存在时展开全部组；没有分组才退回单组 primary/secondary/monthly
  assert.match(source, /const quotaGroups = usage\.groups \?\? \[\]/u)
  assert.match(source, /quotaGroups\.length > 0/u)
  assert.match(source, /formatSubscriptionGroupLabel\(group, t\)/u)
  assert.match(source, /formatSubscriptionGroupWindowLabel\(entry, t\)/u)
  // 已知分组名走词条，未知分组回退上游展示名
  assert.match(source, /if \(group\.id === 'gemini'\) return t\('usage\.quotaGroupGemini'\)/u)
  assert.match(source, /if \(group\.id === 'third-party'\) return t\('usage\.quotaGroupThirdParty'\)/u)
})

test('思考档位随模型切换显式回落默认值，不把旧档位漏给不支持它的模型', async () => {
  const source = await readFile(join(projectRoot, 'src/client/cli-slots.ts'), 'utf8')
  // 切到 Claude 这类没有档位的模型时必须显式写 `default`：省略会让 Host 保留旧值，
  // 继续给该模型下发 `--effort` 并让整轮被 CLI 拒绝。
  assert.match(source, /effortId: nextEffort \?\? 'default'/u)
  assert.match(source, /effortId: effort \?\? 'default'/u)
  // 目录已加载但当前模型不声明该档位时，显示也不能再沿用旧值
  assert.match(source, /efforts\.includes\(storedEffort\)/u)
})

test('官方余额统一复用适配器 Logo，并以进度条和到期倒计时展示', async () => {
  const source = await readFile(join(projectRoot, 'src/client/subscription-slot.ts'), 'utf8')
  assert.match(source, /const adapterIconSource = providerIconUrl\(adapterId \?\? 'dsh'\)/u)
  assert.match(source, /const providerBalanceRemaining = providerBalance === undefined \? null : balancePercent\(providerBalance\.remaining, providerBalance\.total\)/u)
  assert.match(source, /providerBalanceRemaining !== null\s*\? createRemainingRing\(providerBalanceRemaining\)/u)
  assert.match(source, /usage\.providerBalancePlanLabel/u)
  assert.match(source, /usage\.planName\?\.trim\(\)/u)
  assert.match(source, /role: 'progressbar'/u)
  assert.match(source, /function summarizeProviderBalance/u)
  assert.match(source, /function formatExpiryCountdown/u)
  assert.match(source, /usage\.expiresIn/u)
  assert.doesNotMatch(source, /src: deepseekIconSource, alt: '', width: 18, height: 18[\s\S]*deepseekIconSource !== undefined/u)
})

test('Codex 订阅展示重置次数与点数，并经确认模态框触发重置', async () => {
  const source = await readFile(join(projectRoot, 'src/client/subscription-slot.ts'), 'utf8')
  assert.match(source, /usage\.creditBalanceLabel/u)
  assert.match(source, /usage\.resetCreditsLabel/u)
  assert.match(source, /usage\.resetCreditsExpiresAt/u)
  assert.match(source, /usage\.resetButton/u)
  assert.match(source, /'subscription\/reset'/u)
  assert.match(source, /createElement\(ResetConfirmDialog/u)
  assert.match(source, /useDismissOnOutsidePointer\(resetDialogRef, resetOpen && !resetPending, closeResetDialog\)/u)
  assert.match(source, /'aria-modal': true/u)
  assert.match(source, /invalidateSubscriptionUsageCache\(subscriptionUsageCache, adapterId, providerId\)/u)
  assert.match(source, /refreshRef\.current = poll\.refresh/u)
  // 点数保留两位小数，重置次数与图标按钮同一行。
  assert.match(source, /formatCreditBalance\(credits\.balance\)/u)
  assert.match(source, /numeric\.toFixed\(2\)/u)
  assert.match(source, /resetCreditsValueGroupStyle/u)
  assert.match(source, /function ResetIcon\(\)/u)
  assert.match(source, /'aria-label': t\('usage\.resetButton'\)/u)
  // 图标按钮的伪类只能落在注入样式表里，内联样式无法表达。
  assert.match(source, /\.codingns4dsh-subscription-reset:hover:not\(:disabled\)/u)
  assert.match(source, /\.codingns4dsh-subscription-reset:disabled\{opacity:\.4;cursor:not-allowed\}/u)
})

test('订阅重置清理当前账号的所有模型缓存，并保留其他账号与 Agent', () => {
  const cache = new Map([
    ['codex|official|gpt-a', '旧模型 A 额度'],
    ['codex|official|gpt-b', '旧模型 B 额度'],
    ['codex|official|', '旧默认模型额度'],
    ['codex|official-other|gpt-a', '另一账号额度'],
    ['codex||gpt-a', '未指定提供商的额度'],
    ['claude-code|official|claude', '其他 Agent 额度'],
    [JSON.stringify(['codex', 'official', 'gpt-c', 'session-1', '']), 'JSON 键同账号额度'],
    [JSON.stringify(['codex', '', 'gpt-d', 'session-2', '']), 'JSON 键默认提供商额度'],
    [JSON.stringify(['antigravity', '', 'gemini-4-neon', 'session-3', '']), '其他 Agent JSON 键'],
  ])
  invalidateSubscriptionUsageCache(cache, 'codex', 'official')
  assert.deepEqual([...cache.keys()], [
    'codex|official-other|gpt-a',
    'codex||gpt-a',
    'claude-code|official|claude',
    JSON.stringify(['codex', '', 'gpt-d', 'session-2', '']),
    JSON.stringify(['antigravity', '', 'gemini-4-neon', 'session-3', '']),
  ])
  invalidateSubscriptionUsageCache(cache, 'codex', null)
  assert.deepEqual([...cache.keys()], [
    'codex|official-other|gpt-a',
    'claude-code|official|claude',
    JSON.stringify(['antigravity', '', 'gemini-4-neon', 'session-3', '']),
  ])
  invalidateSubscriptionUsageCache(cache, 'missing', null)
  assert.equal(cache.size, 3)
})

test('Agent settings reuse provider logos and keep compact rows responsive', async () => {
  const source = await readFile(join(projectRoot, 'src/client/features/cli-adapters.ts'), 'utf8')
  assert.match(source, /import \{ providerIconUrl \} from '\.\.\/provider-icons\.js'/u)
  assert.match(source, /className: cliAdapterClass\.icon/u)
  assert.match(source, /createElement\('img', \{[\s\S]*src: icon/u)
  assert.match(source, /@media \(max-width:768px\)/u)
  assert.match(source, /\.\$\{cliAdapterClass\.row\}\{display:flex;/u)
  assert.match(source, /\.\$\{cliAdapterClass\.metadata\}\{[^}]*flex-wrap:wrap/u)
  assert.match(source, /white-space:normal;overflow-wrap:anywhere/u)
  const narrowLayout = source.match(/@media \(max-width:260px\)\{[\s\S]*?\n\}/u)?.[0] ?? ''
  assert.match(narrowLayout, /\.\$\{cliAdapterClass\.row\}\{flex-wrap:wrap/u)
  assert.match(narrowLayout, /\.\$\{cliAdapterClass\.main\}\{flex-basis:100%\}/u)
  assert.match(narrowLayout, /\.\$\{cliAdapterClass\.actions\}\{margin-left:auto\}/u)
})
