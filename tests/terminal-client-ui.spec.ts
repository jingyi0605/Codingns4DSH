import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import ts from 'typescript'
import { createHookRenderer } from './fixtures/react-hook-renderer.js'
import { CodingNsXtermView } from '../src/client/terminal/xterm-view.js'

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

test('终端入口复用 DSH 内置按钮与菜单，不退回原生表单控件', async () => {
  const source = await readFile(join(projectRoot, 'src/client/terminal/ui.ts'), 'utf8')

  assert.match(source, /Button,[\s\S]*Menu,/u)
  // 0.2.0 只导出 Regular/Medium 图标变体；入口必须经适配器解析，不能绑定旧导出名。
  assert.match(source, /resolveChevronDownIcon\(\)/u)
  assert.doesNotMatch(source, /IconChevronDownOutline(?:14|Regular|Medium)/u)
  assert.match(source, /variant: 'ghost'/u)
  assert.match(source, /icon: createElement\(resolvePlusIcon\(\)\)/u)
  assert.doesNotMatch(source, /createElement\(['"]select['"]/u)
  assert.doesNotMatch(source, /border:\s*['"]1px solid currentColor/u)
})

test('隐藏终端连续输出保持 React 快照引用，关闭调试时仅写屏和确认', async (t) => {
  const source = await readFile(join(projectRoot, 'src/client/terminal/xterm-view.ts'), 'utf8')
  const body = source.slice(source.indexOf('function renderTerminalSurface('), source.indexOf('function TerminalStatus('))
  const js = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const render = new Function('terminalDebugEnabled', js + '\nreturn renderTerminalSurface')(() => false)
  let snapshot: any = { phase: 'connected', writable: true, info: { state: 'running', cols: 80, rows: 24 } }
  const subscribe = () => () => undefined
  const ack: number[] = []
  const view = { state: { subscribe, getSnapshot: () => snapshot }, acknowledge: (revision: number) => ack.push(revision) }
  const ui = createHookRenderer(CodingNsXtermView, {
    active: false, visible: false, view, settings: { subscribe, getSnapshot: () => ({}) },
  } as never)
  t.after(() => ui.dispose())
  const read = () => (ui.render().props as any).children[0].props.state
  const first = read()
  let writes = 0
  const surface = { lastRevision: 0, terminal: {
    options: {}, buffer: { active: { baseY: 1 } },
    element: { dataset: {}, querySelector() { assert.fail('调试关闭时不应查询 viewport 或读取布局') } },
    write(data: string, done: () => void) { assert.equal(data, 'text'); writes++; done() },
  } }
  for (let revision = 1; revision <= 100; revision++) {
    snapshot = { ...snapshot, render: { revision, frame: { type: 'output', data: 'text' } } }
    render(surface, view)
    assert.equal(read(), first)
  }
  assert.equal(writes, 100)
  assert.deepEqual(ack, Array.from({ length: 100 }, (_, i) => i + 1))
  for (const change of [{ writable: false }, { error: 'error' }, { phase: 'disconnected' }, { info: { state: 'exited', exitCode: 1 } }]) {
    const previous = read()
    snapshot = { ...snapshot, ...change }
    assert.notEqual(read(), previous)
    assert.equal(read().render, undefined)
  }
})

test('聚合页内终端列表支持双击重命名', async () => {
  const source = await readFile(join(projectRoot, 'src/client/terminal/ui.ts'), 'utf8')

  assert.match(source, /function TerminalListRow/u)
  assert.match(source, /onDoubleClick:[ \t]*\(\) => setEditing\(true\)/u)
  assert.match(source, /terminalClass\.listClose/u)
  assert.match(source, /event\.preventDefault\(\)[\s\S]*event\.stopPropagation\(\)/u)
})

test('消息列表会话头部不再显示终端恢复按钮', async () => {
  const source = await readFile(join(projectRoot, 'src/client/terminal/ui.ts'), 'utf8')
  assert.doesNotMatch(source, /conversation\.session\.header\.actions/u)
  assert.doesNotMatch(source, /TerminalRecovery/u)
})

test('终端布局和 xterm 默认值与 DSH 0.1.6 内置终端一致', async () => {
  const [styles, xterm] = await Promise.all([
    readFile(join(projectRoot, 'src/client/terminal/styles.ts'), 'utf8'),
    readFile(join(projectRoot, 'src/client/terminal/xterm-view.ts'), 'utf8'),
  ])

  assert.match(styles, /guideEntry\}\{[^}]*border-radius:var\(--dsw-radius-xl\)/u)
  assert.match(styles, /padding-top:8px/u)
  assert.match(styles, /screen\}\{[^}]*padding:0/u)
  assert.match(styles, /--dsw-alias-bg-base/u)
  assert.match(styles, /--dsw-alias-label-primary/u)
  // 聚合页是横向 flex 容器；终端项必须允许收缩，否则 xterm 的旧列宽会把移动端撑出视口。
  assert.match(styles, /root\}\{[^}]*width:0[^}]*min-width:0/u)
  assert.match(styles, /screen\}\{[^}]*width:100%[^}]*min-width:0/u)
  assert.match(xterm, /minimumContrastRatio:\s*4\.5/u)
  assert.match(xterm, /fontSize:\s*appearance\.fontSize \?\? 13/u)
  assert.match(xterm, /ui-monospace, SFMono-Regular, Menlo, Consolas, monospace/u)
  assert.match(xterm, /isSnapshot && host\.clientWidth > 0[\s\S]*fitTerminal\(terminal, fit, view\)/u)
  assert.match(xterm, /normalizeTerminalSnapshot\(render\.frame\.screen\)/u)
  assert.match(xterm, /value\.replace\(\/\\r\?\\n\/gu, '\\r\\n'\)/u)
  // 首帧之后字体和移动端容器才可能稳定；必须连续重排，历史顶部行也要按新列数布局。
  assert.match(xterm, /schedulePostAttachReflow/u)
  assert.match(xterm, /resolveTerminalDimensions/u)
  assert.match(xterm, /root\.clientWidth/u)
  assert.match(xterm, /boxSizing: 'border-box'/u)
  assert.match(xterm, /paddingLeft: 8/u)
  assert.match(xterm, /paddingRight: 8/u)
  // 列宽必须取自渲染服务的 cell 尺寸；.xterm-char-measure-element 被 DOM renderer
  // 的宽度缓存复用，内容会变成最近测量的任意字符（如中文全角），用它推列宽会让
  // 移动端列数近乎减半，文本提前换行并留下大片右侧空白。
  assert.match(xterm, /resolveRendererCell/u)
  assert.match(xterm, /_renderService\?\.dimensions/u)
  assert.match(xterm, /fallback\.cols - 1/u)
  assert.match(xterm, /const scrollbarInset =/u)
  assert.match(xterm, /TERMINAL_CONTENT_EDGE_GAP - scrollbarInset/u)
  assert.doesNotMatch(xterm, /measureWidth/u)
  assert.match(xterm, /if \(host\.clientWidth === 0 \|\| host\.clientHeight === 0\)/u)
  // xterm 的字宽缓存用 32 个连续字符测量宽度，Chrome 对连续全角标点默认做标点
  // 压缩（「。」从 13px 压到 6.72px），letter-spacing 被多补约 6.3px/处，中文行
  // 标点密集时渲染内容向右累积溢出网格宽度，行尾一两个字被裁剪。测量容器与渲染
  // 行必须同时用 space-all 关闭标点压缩，字宽测量才会与单字实际渲染一致。
  assert.match(xterm, /\.xterm-width-cache-measure-container,\.xterm-rows\{text-spacing-trim:space-all\}/u)
})

test('视图激活与回到前台时夺回终端尺寸所有权', async () => {
  const [modelSource, xtermSource] = await Promise.all([
    readFile(join(projectRoot, 'src/client/terminal/model.ts'), 'utf8'),
    readFile(join(projectRoot, 'src/client/terminal/xterm-view.ts'), 'utf8'),
  ])

  // force 允许在本地尺寸未变时重发一次：tmux 窗口尺寸可能已被其它客户端或本视图
  // 更早的宽度改写，不重发就会保留旧宽度，历史行按旧宽度排版而超出容器被裁剪。
  assert.match(modelSource, /resize\(cols: number, rows: number, options\?: \{ readonly force\?: boolean \}\)/u)
  assert.match(modelSource, /if \(options\?\.force !== true && sameResize\(this\.lastResize, request\)\) return/u)
  // 只在"激活边沿"和"回到前台"触发夺回，且带最小间隔；不响应 Host 尺寸变化本身，
  // 避免多个客户端看到对方尺寸后互相夺回形成振荡。
  assert.match(xtermSource, /const becameActive = active && visible && !previousActiveRef\.current/u)
  assert.match(xtermSource, /TERMINAL_SIZE_CLAIM_INTERVAL_MS = 1000/u)
  assert.match(xtermSource, /addEventListener\('visibilitychange', onVisibilityChange\)/u)
  assert.match(xtermSource, /fitTerminal\(terminal, fit, view, claim \? \{ force: true \} : undefined\)/u)
  assert.match(xtermSource, /view\.resize\(terminal\.cols, terminal\.rows, options\)/u)
})

test('终端外观设置按实际值展示且光标闪烁位于字号之前', async () => {
  const source = await readFile(join(projectRoot, 'src/client/features/terminal-enhancement-panel.ts'), 'utf8')
  const blinkIndex = source.indexOf("createElement(Field, { label: t('terminal.cursorBlink') }")
  const fontSizeIndex = source.indexOf("createElement(NumberField, { label: t('terminal.fontSize'),")
  assert.ok(blinkIndex >= 0 && fontSizeIndex >= 0 && blinkIndex < fontSizeIndex)
  assert.match(source, /background: appearance\.background \?\? '#111111'/u)
  assert.match(source, /fontSize: appearance\.fontSize \?\? 13/u)
  assert.match(source, /scrollback: appearance\.scrollback \?\? 1000/u)
  assert.doesNotMatch(source, /inheritLabel/u)
})

test('xterm 不会用 Shell 默认标题覆盖调试终端标题', async () => {
  const source = await readFile(join(projectRoot, 'src/client/terminal/xterm-view.ts'), 'utf8')

  assert.match(source, /preserveHostTitle/u)
  assert.match(source, /state\.info\.title !== state\.info\.shell\.name/u)
  assert.match(source, /if \(!preserveHostTitle\) void view\.rename\(value\)/u)
})

test('终端 UI 通过聚合库存恢复跨会话页签', async () => {
  const source = await readFile(join(projectRoot, 'src/client/terminal/ui.ts'), 'utf8')

  assert.match(source, /inventoryRevision/u)
  assert.match(source, /recoverSession\(sessionId\)/u)
  assert.match(source, /ctx\.slots\.inject\('sidebar\.right\.tab\.guide\.entry'/u)
})

test('聚合页关闭按钮只按 terminalId 关闭目标 Host 终端', async () => {
  const source = await readFile(join(projectRoot, 'src/client/terminal/ui.ts'), 'utf8')

  assert.match(source, /webTerminals\.closeTerminal\(String\(sessionId\), item\.id\)/u)
  assert.doesNotMatch(source, /closeTerminalTabs/u)
})

test('新建终端入口打开聚合页并使用一次性自动创建标记', async () => {
  const source = await readFile(join(projectRoot, 'src/client/terminal/ui.ts'), 'utf8')

  assert.match(source, /params: \{ autoCreate: true \}/u)
  assert.match(source, /params: \{ autoCreate: true, shellPath: path \}/u)
  assert.match(source, /params\.autoCreate/u)
})

test('终端页从 DSH navigation 快照读取自动创建参数', async () => {
  const source = await readFile(join(projectRoot, 'src/client/terminal/ui.ts'), 'utf8')

  assert.match(source, /navigation\.getSnapshot\(\)/u)
  assert.match(source, /const params = isRecord\(snapshot\) \? snapshot\.params : undefined/u)
  assert.doesNotMatch(source, /navigationRevision > 0/u)
  assert.match(source, /typeof tab\.id === 'string'/u)
})

test('终端入口登记本地创建意图并由库存恢复清理空页签', async () => {
  const source = await readFile(join(projectRoot, 'src/client/terminal/ui.ts'), 'utf8')

  assert.match(source, /markPendingAutoCreateIntent\(String\(sessionId\)\)/u)
  assert.match(source, /hasPendingAutoCreateIntent\(String\(sessionId\)\)/u)
  assert.doesNotMatch(source, /setTimeout\(\(\) => info\.tab\.actions\.close\(\), 300\)/u)
})

test('终端类型按 kind 只保留一个聚合页签', async () => {
  const source = await readFile(join(projectRoot, 'src/client/terminal/ui.ts'), 'utf8')

  assert.match(source, /kind: TERMINAL_KIND,[\s\S]*multiple: false,[\s\S]*keepMounted: true/u)
  assert.match(source, /terminalClass\.aggregateRoot/u)
})

test('聚合页终端列表位于顶部横向标签栏，不占用内容区侧向空间', async () => {
  const [styles, source] = await Promise.all([
    readFile(join(projectRoot, 'src/client/terminal/styles.ts'), 'utf8'),
    readFile(join(projectRoot, 'src/client/terminal/ui.ts'), 'utf8'),
  ])

  assert.match(styles, /aggregateRoot\}\{[^}]*flex-direction:column/u)
  assert.match(styles, /list\}\{[^}]*overflow-x:auto/u)
  assert.match(styles, /list\}\{[^}]*height:40px[^}]*align-items:center/u)
  assert.match(styles, /listRow\}\{[^}]*height:28px/u)
  assert.match(styles, /newButton\}\{[^}]*width:30px[^}]*max-height:30px/u)
  assert.match(source, /className: terminalClass\.newButton,[\s\S]*icon: createElement\(resolvePlusIcon\(\)\),[\s\S]*'aria-label': t\('terminal\.new'\)/u)
  assert.doesNotMatch(styles, /list\}\{[^}]*width:180px/u)
})

test('终端标签栏在 PC 与移动端均提供刷新按钮和最右侧工具入口', async () => {
  const [styles, source] = await Promise.all([
    readFile(join(projectRoot, 'src/client/terminal/styles.ts'), 'utf8'),
    readFile(join(projectRoot, 'src/client/terminal/ui.ts'), 'utf8'),
  ])

  assert.match(source, /listActions[\s\S]*className: terminalClass\.refreshButton[\s\S]*className: terminalClass\.toolsButton/u)
  assert.doesNotMatch(source, /terminalClass\.refreshButton\s*\}\s*\$\{terminalClass\.desktopOnly\}/u)
  assert.match(source, /terminalClass\.toolsButton[\s\S]*aria-expanded/u)
  assert.match(source, /terminalClass\.toolsPanel/u)
  assert.match(source, /resolveToolIcon\(\)/u)
  assert.match(source, /variant: 'toolbar'/u)
  assert.doesNotMatch(source, /function TerminalToolIcon/u)
  assert.doesNotMatch(source.match(/function TerminalToolsPanel[\s\S]*?\n\}/u)?.[0] ?? '', /resolveRefreshIcon|onRefresh|refreshing/u)
  assert.doesNotMatch(styles, /desktopOnly|mobileOnly/u)
})

test('终端工具栏保留修饰键并发送常用控制字符', async () => {
  const source = await readFile(join(projectRoot, 'src/client/terminal/ui.ts'), 'utf8')

  assert.match(source, /holdCtrl/u)
  assert.match(source, /holdAlt/u)
  assert.match(source, /holdWin/u)
  assert.match(source, /view\.write\(terminalShortcutData\(kind, heldModifiers\)\)/u)
  assert.match(source, /String\.fromCharCode\(command\.charCodeAt\(0\) - 96\)/u)
  assert.match(source, /c: 'c'/u)
})

test('终端修饰键标签按 Host 平台切换，不依赖浏览器平台', async () => {
  const [source, contract, typert] = await Promise.all([
    readFile(join(projectRoot, 'src/client/terminal/ui.ts'), 'utf8'),
    readFile(join(projectRoot, 'src/shared/contracts/terminal.ts'), 'utf8'),
    readFile(join(projectRoot, 'src/typert.host.ts'), 'utf8'),
  ])

  assert.match(source, /environment\?\.platform/u)
  assert.match(source, /platform === 'darwin'.*Cmd/u)
  assert.match(source, /platform === 'linux'.*Super/u)
  assert.match(source, /return 'Win'/u)
  assert.match(contract, /platform\?: 'darwin' \| 'linux' \| 'win32' \| 'unsupported'/u)
  assert.match(typert, /platform: z\.union\(\[z\.literal\('darwin'\)/u)
})

test('聚合页始终渲染页内终端列表导航', async () => {
  const source = await readFile(join(projectRoot, 'src/client/terminal/ui.ts'), 'utf8')

  // 终端内容和列表必须由同一个库存分支渲染；如果只恢复单个 xterm
  // 视图，用户将看不到用于切换多个 Host 终端的顶部标签栏。
  assert.match(source, /createElement\('nav',\s*\{\s*className:\s*terminalClass\.list/u)
  assert.match(source, /terminals\.map\(\(item\) => createElement\(TerminalListRow/u)
  assert.match(source, /terminals\.map\(\(item\) => createElement\(CodingNsXtermView/u)
})

test('聚合页读取服务库存并串行收敛刷新，避免卡片复用旧列表', async () => {
  const source = await readFile(join(projectRoot, 'src/client/terminal/ui.ts'), 'utf8')

  assert.match(source, /const reloadSequence = useRef\(0\)/u)
  assert.match(source, /if \(sequence === reloadSequence\.current\) setLoading\(false\)/u)
  assert.match(source, /const terminals = webTerminals\.inventoryForSession\(String\(sessionId\)\)/u)
  assert.doesNotMatch(source, /setTerminals/u)
})

test('聚合页常驻挂载所有终端视图，切换标签只隐藏当前视图', async () => {
  const [uiSource, xtermSource] = await Promise.all([
    readFile(join(projectRoot, 'src/client/terminal/ui.ts'), 'utf8'),
    readFile(join(projectRoot, 'src/client/terminal/xterm-view.ts'), 'utf8'),
  ])

  assert.match(uiSource, /terminals\.map\(\(item\) => createElement\(CodingNsXtermView/u)
  assert.match(uiSource, /const activeId = selected\?\.id \?\? terminals\[0\]\?\.id/u)
  assert.match(uiSource, /active: item\.id === activeId/u)
  assert.match(uiSource, /visible: info\.tab\.visible/u)
  assert.match(xtermSource, /surfaces\.get\(view, \(\) => createTerminalSurface/u)
  assert.match(xtermSource, /target\.replaceChildren\(surface\.host\)/u)
  assert.match(xtermSource, /if \(surface\.owner !== target\) return/u)
  assert.match(xtermSource, /const releaseState = view\.state\.subscribe\(\(\) => renderTerminalSurface/u)
  assert.match(xtermSource, /const releaseMount = view\.mount\(\)/u)
  assert.doesNotMatch(xtermSource, /terminal\.resize\(state\.info\.cols, state\.info\.rows\)/u)
  assert.match(xtermSource, /style: active \? undefined : \{ display: 'none' \}/u)
})

test('聚合页隐藏时不卸载内部列表和终端视图', async () => {
  const source = await readFile(join(projectRoot, 'src/client/terminal/ui.ts'), 'utf8')

  assert.match(source, /keepMounted: true/u)
  assert.doesNotMatch(source, /if \(!info\.tab\.visible\) return null/u)
  assert.match(source, /visible: info\.tab\.visible/u)
})

test('终端 Guide Entry 交给 Slots 注入器处理延迟声明', async () => {
  const source = await readFile(join(projectRoot, 'src/client/terminal/ui.ts'), 'utf8')

  assert.match(source, /disposers\.push\(ctx\.slots\.inject\('sidebar\.right\.tab\.guide\.entry'/u)
  assert.doesNotMatch(source, /guideEntrySlot/u)
})

test('运行时丢失显示重建入口而不是假的进程退出', async () => {
  const source = await readFile(join(projectRoot, 'src/client/terminal/xterm-view.ts'), 'utf8')
  // lost 是终态：给"重建终端"，不能再给只会重复失败的"重新连接"。
  assert.match(source, /const lost = state\.info\?\.state === 'lost'/u)
  assert.match(source, /terminalView\.rebuild/u)
  assert.match(source, /const retry = !ended && !lost/u)
  // 状态文案必须区分"运行时丢失"和"进程已退出"。
  assert.match(source, /if \(state\.info\?\.state === 'lost'\) return t\('terminalView\.lost'\)/u)
})

test('客户端在连接层断开时自动重连，终态才停下', async () => {
  const source = await readFile(join(projectRoot, 'src/client/terminal/model.ts'), 'utf8')
  // 流结束/异常但终端仍在运行 -> 退避重连。
  assert.match(source, /if \(this\.isRunning\(\)\) this\.scheduleReconnect\(\)/u)
  assert.match(source, /private scheduleReconnect\(\): void/u)
  // 真正收到画面后重置退避，避免长时间使用后重连变慢。
  assert.match(source, /this\.reconnectAttempts = 0/u)
})

test('终端输入会过滤设备识别回显并支持鼠标与触摸历史滚动', async () => {
  const source = await readFile(join(projectRoot, 'src/client/terminal/xterm-view.ts'), 'utf8')

  // resident 重放期间 xterm 可能重复回答 DA 查询；这些响应进入 shell
  // 后会被 zsh 回显成“1;2c0;276;0c”等异常字符。
  assert.match(source, /stripTerminalDeviceAttributeResponses\(data\)/u)
  // 移动端通过触摸位移换算为 xterm 行滚动，不能让浏览器默认滚动抢走事件。
  assert.match(source, /touchstart/u)
  assert.match(source, /touchmove/u)
  assert.match(source, /terminal\.scrollLines\(lines\)/u)
  assert.match(source, /touchVelocityLinesPerMs/u)
  assert.match(source, /requestAnimationFrame\(step\)/u)
  assert.match(source, /TERMINAL_TOUCH_MOMENTUM_FRICTION/u)
  assert.match(source, /TERMINAL_TOUCH_MOMENTUM_MAX_DURATION_MS/u)
  assert.match(source, /TERMINAL_TOUCH_MOMENTUM_RELEASE_IDLE_MS/u)
  assert.match(source, /const nextVelocity = clampNumber/u)
  assert.match(source, /松手时沿上一次手势方向继续滚动/u)
  assert.match(source, /Math\.abs\(deltaY\) <= Math\.abs\(deltaX\)/u)
  const wheelSource = source.match(/const wheel = \(event: WheelEvent\): boolean => \{[\s\S]*?\r?\n\s*\}\r?\n\s*terminal\.attachCustomWheelEventHandler\(wheel\)/u)?.[0]
  assert.ok(wheelSource, '未找到终端滚轮处理器')
  assert.match(wheelSource, /terminal\.buffer\.active\.baseY > 0/u)
  assert.match(wheelSource, /return true/u)
  assert.doesNotMatch(wheelSource, /terminal\.scrollLines\(/u)
  assert.match(source, /terminal\.onScroll\(/u)
  assert.match(source, /TERMINAL_SCROLLBAR_HIDE_DELAY_MS = 3000/u)
  assert.match(source, /dataset\.codingnsScrollbar = 'visible'/u)
  assert.match(source, /dataset\.codingnsScrollbar = 'hidden'/u)
  assert.match(source, /event\.preventDefault\(\)/u)
  assert.match(source, /state\.environment\?\.scrollback \?\? 1000/u)
  assert.match(source, /addEventListener\('touchmove', touchMove, \{ passive: false \}\)/u)
  assert.match(source, /removeEventListener\('touchmove', touchMove\)/u)
  assert.match(source, /scrollbar-gutter:stable/u)
  assert.match(source, /touch-action:pan-y/u)
  assert.match(source, /overscroll-behavior:contain/u)
  assert.match(source, /-webkit-overflow-scrolling:touch/u)
  assert.match(source, /scrollbar\.vertical\{width:6px!important/u)
  assert.match(source, /data-codingns-scrollbar="visible"[^}]*opacity:\.7!important/u)
  assert.match(source, /transition:opacity 180ms ease!important/u)
  assert.match(source, /::-webkit-scrollbar-thumb/u)
})

test('移动端虚拟键盘出现时终端宿主收缩到可视视口之上', async () => {
  const source = await readFile(join(projectRoot, 'src/client/terminal/xterm-view.ts'), 'utf8')

  // 布局视口不会随软键盘收缩，必须按 visualViewport 的高度裁剪宿主，
  // 并监听 scroll（iOS 可能先平移可视视口，再触发 resize）。
  assert.ok(source.includes("window.addEventListener('resize', scheduleMeasure)"))
  assert.ok(source.includes("window.removeEventListener('resize', scheduleMeasure)"))
  assert.ok(source.includes("visualViewport?.addEventListener('resize', handleViewportChange)"))
  assert.match(source, /syncTerminalViewport\(host\)/u)
  assert.match(source, /if \(active\) syncTerminalViewport\(host\)/u)
  assert.match(source, /window\.visualViewport\?\.height \?\? window\.innerHeight/u)
  assert.match(source, /visualViewport\?\.addEventListener\('scroll', handleViewportChange\)/u)
  assert.match(source, /host\.style\.height = '100%'/u)
  assert.match(source, /const visibleHeight = Math\.max\(1, Math\.floor\(visibleBottom - hostRect\.top - 1\)\)/u)
})
