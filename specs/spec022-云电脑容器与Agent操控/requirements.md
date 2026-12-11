# 需求文档 - 云电脑容器与 Agent 操控

状态：Reviewed (v2)

## 简介

当前 `dsh-codingns` 中的原生 DSH Agent 与外部 CLI Agent 主要运行在宿主机本地工作区，缺乏一个**可隔离、可回滚、带真实图形桌面与浏览器环境、且支持用户随时旁观与接管**的云端电脑执行环境。

本 Spec 参考 `openteam` 项目的 `computer` 容器技术栈，为 `dsh-codingns` 新增默认关闭的可选功能模块 **云电脑（Cloud Computer）**：

- 提供独立可自构建的 Docker 云电脑容器，内置 XFCE4 桌面、文件管理器、终端和 Chromium 浏览器，并采用「高权限管理账号 + 低权限操作账号」分离架构；
- 在容器内提供基于内容寻址的增量快照引擎与本地 `.deb` 缓存 apt 包回放，支持创建、跳转与移除快照；
- 支持启用模块后通过 `IP + 端口 + 配对码` 绑定多台云电脑；
- 让本插件中的原生 DSH Agent 与支持桥接的外部 CLI Agent 统一获得桌面、浏览器与终端操控能力（且桥接独立于「子代理托管」开关）；
- 在左下角 PeerHost 管理页面中展示多台云电脑的实时桌面（通过 Host 精确路由帧流 + RPC 交互，全链路兼容本机/LAN/反代/PWA）、桌面会话列表与快照管理，并通过严格的**排他会话锁定机制**保证同一桌面会话同一时间仅有一个 Agent 或一个用户执行写入操作，其余均为只读。

## 术语表

- **System**：`dsh-codingns` 插件（Host 进程、Client 浏览器界面、Agent 工具桥接层）及其配套的云电脑 Docker 容器守护进程。
- **Cloud Computer（云电脑）**：通过 Docker 部署的独立容器实例，仅对外暴露单一控制端口（默认 `8790`），提供图形桌面、浏览器、终端、文件与快照能力。
- **Privileged Supervisor（高权限管理账号）**：容器内以 `root` 运行的控制守护进程，专门持有 `/computer-store` 快照卷与 `apt`/`dpkg` 回放权限，不直接承载业务进程。
- **Operational User（操作账号）**：容器内非特权账号 `box`（uid 1000），所有桌面环境、浏览器、终端命令与工作区文件操作均降权以该账号运行；仅授予受限 `sudo`（仅允许 `apt`/`apt-get`/`dpkg`），无法直接读写或删除 `/computer-store`。
- **Desktop Session（桌面会话）**：云电脑容器内的一个逻辑桌面实例（独立 `DISPLAY`、XFCE4 桌面、Chromium 调试端口与工作目录）；管理界面中的「会话列表」即展示该云电脑的桌面会话列表，并标出当前占用它的 Agent 会话或用户。
- **Pairing Code（配对码）**：云电脑容器启动时生成或由环境变量指定的配对凭证，用于与 DSH Host 换取持久化访问令牌。
- **Session Lock（排他会话锁）**：绑定到单个 Desktop Session 的写入控制权；同一时间最多由 1 个操作者（1 个 DSH Agent 会话或 1 个用户查看端）持有，其余均为只读。
- **Takeover（用户接管）**：用户在管理界面主动获取某桌面会话的排他锁，立即中止正在进行的 Agent 写入操作，并将前端画面从只读切换为可点击/键盘交互模式。
- **Content-Addressed Snapshot（内容寻址增量快照）**：容器内基于文件 SHA-256 去重 Blob 与命名 Manifest 的状态快照，覆盖 `/workspace`、`/home/box`、`/usr/local` 及 `apt` 包清单与 `.deb` 缓存。

## 范围说明

### In Scope

- 仓库内独立的 Docker 云电脑部署套件 `docker/cloud-computer/`（`Dockerfile`、`docker-compose.yml`、启动脚本、XFCE4 桌面配置、`apt`/`dpkg` 留存钩子与独立编译测试的 Node.js 守护进程）。
- 双账号隔离运行模型（`root` 守护进程 + `box` 业务操作账号）以及桌面（`Xvfb`/`XFCE4`/`Thunar`/`xfce4-terminal`/`xdotool`/`xclip`）、浏览器（`Chromium` CDP + `playwright-core`）、终端（命令执行 + 交互式 PTY）、工作区文件接口。
- 容器内内容寻址增量快照引擎（创建、列举、跳转恢复含 `pre-jump` 安全保护与本地 `.deb` 缓存 apt 差量回放、删除与引用计数 Blob GC）。
- `dsh-codingns` 可选功能模块 `cloudComputer`（默认关闭），支持多台云电脑配对对接（IP/主机名、端口、配对码）、加密凭据存储、默认机指定、编辑、健康检查与移除。
- 单个 Desktop Session 的排他锁机制（单写入者 + 多只读者 + Host 驱动的 Agent 回合结束解锁 + 5 分钟兜底 TTL + 用户即时接管）。
- 面向原生 DSH Agent、12 个已接入 `cli-bridge` 的外部 CLI 适配器，以及本期顺带调研并尝试补齐的 `kimi` / `zcode` 适配器的统一云电脑工具（桥接独立于 `subagentBridge` 开关）。
- 左下角账户菜单与 PeerHost 管理页面中的「云电脑」管理标签页：多云电脑切换、基于精确 `/api` 帧流与 RPC 的实时桌面查看/接管、桌面会话列表（含锁持有者展示）及快照管理 UI。

### Out of Scope

- 不在宿主机调用 `docker commit`、挂载 `/var/run/docker.sock` 或依赖 Btrfs/ZFS 宿主机文件系统快照。
- 首期不引入 `x11vnc` / `websockify` / noVNC 与独立 WebSocket 网关端口（采用方案 A：帧流 + RPC 交互）。
- 首期不实现定时自动快照与预构建云端镜像仓库发布（仓库内提供自构建 `Dockerfile` 与 `docker-compose.yml`）。
- 首期不实现宿主机与云电脑之间的二进制大文件上传/下载通道（Agent 可通过文件工具读写文本文件）。
- 不支持 `doubao` 适配器（豆包消费级桌面 App 底层协议不提供 MCP 服务器注入、本地工具调用或运行环境注入接口）。
- 不引入 OutcomeGo Server/Postgres/Worker、`tun2socks` 出口分流，也不在未获用户逐项授权的情况下触碰 Desktop Profile 或重启 Desktop 进程。

## 需求

### 需求 1：Docker 云电脑容器部署与双账号隔离基础能力

**用户故事：** 作为插件使用者，我希望通过仓库提供的 Docker 文件一键部署独立的云电脑容器，里面自带桌面、文件管理器、终端和浏览器，且业务操作与快照管理权限分离，以便安全可靠地供 Agent 和我使用。

#### 验收标准

1. WHEN 用户使用 `docker/cloud-computer/` 的 `Dockerfile` 或 `docker-compose.yml` 启动云电脑容器 THEN System SHALL 以 `root` 启动控制守护进程（仅对外暴露单一控制端口默认 `8790`，Chromium CDP 仅绑定容器内 `127.0.0.1`），并将持久化快照目录 `/computer-store` 权限锁定为 `0700 root:root`，健康检查 `GET /health/live` 返回 `200 OK` 及协议版本号。
2. WHEN 容器守护进程启动一个桌面会话 THEN System SHALL 降权以非特权用户 `box`（uid 1000）为该会话拉起独立的 `Xvfb`、XFCE4 桌面、支持启动文件管理器（`thunar`）、终端（`xfce4-terminal`）与浏览器（`chromium` 含 `127.0.0.1` CDP 调试端口与持久化 Profile）。
3. WHEN 控制端携带有效 Bearer Token 调用文件、终端、浏览器、桌面或帧流接口 THEN System SHALL 均以 `box` 身份执行工作区文件读写列举、Shell/PTY 命令执行、基于 CDP/Playwright 的浏览器操控、基于 `xdotool`/`xclip` 的桌面操控，并输出 MJPEG/PNG 桌面帧流。
4. WHEN 操作账号 `box` 在容器内安装系统软件 THEN System SHALL 通过受限 `sudoers` 仅放行 `apt` / `apt-get` / `dpkg`，禁止 `box` 直接修改或删除 `/computer-store`；容器收到 `SIGTERM` 时先安全关闭受管 Chromium 以刷盘 Profile。

### 需求 2：容器内内容寻址增量快照管理（含 apt 包回放）

**用户故事：** 作为使用者，我希望在执行高风险操作前为云电脑创建快照，随时跳转到任意历史快照（包含文件、浏览器状态和通过 apt 安装的系统包），并能移除不再需要的快照以回收磁盘空间。

#### 验收标准

1. WHEN 发起「创建快照」（提供名称与可选备注） THEN System SHALL 由 `root` 守护进程获取操作锁 `.op.lock`，基于 SHA-256 内容寻址 Blob 池与 `(size, mtimeMs, ctimeMs, ino)` 签名缓存，仅对变更文件写入新 Blob；生成覆盖 `/workspace`、`/home/box`（含浏览器 Profile，排除可重建缓存目录）、`/usr/local` 及当前相对基础镜像的 `apt` 已安装包清单的 `SnapshotManifest`（同时通过 `apt`/`dpkg` 钩子将安装过的 `.deb` 保留在 `/computer-store/apt/archives/`）。
2. WHEN 发起「跳转到指定快照」 THEN System SHALL 先获取 `.op.lock`，向并发请求返回 `SNAPSHOT_BUSY`，执行全量 Blob 完整性预检，自动创建一份 `pre-jump` 兜底快照（防止跳转异常丢数据），随后释放全部桌面会话锁、终止活跃 PTY 与子进程、优雅关闭桌面与 Chromium，按目标 Manifest 原子还原受管文件集合与属主/权限（**保留被排除目录如 `node_modules`/`Cache` 原样不误删**）、清除 Chromium `Singleton*` 锁，由 `root` 守护进程优先使用本地 `.deb` 缓存执行 `apt` 差量回放，最后重新拉起桌面会话并更新 `activeSnapshotId`。
3. WHEN 发起「移除快照」 THEN System SHALL 在持有 `.op.lock` 下移除目标 Manifest，扫描全部剩余快照引用集合执行引用计数垃圾回收，仅清理无引用的 Blob 与孤立 `.deb` 缓存，确保剩余快照完好无损。
4. WHEN 发生磁盘空间不足、目标快照不存在、缺失 Blob 或并发快照操作冲突 THEN System SHALL 拒绝执行破坏性覆盖、释放操作锁、清理残留临时文件，并返回明确错误码（`SNAPSHOT_DISK_LOW` / `SNAPSHOT_NOT_FOUND` / `SNAPSHOT_BUSY`）。

### 需求 3：可选功能模块与多云电脑配对对接（IP、端口、配对码）

**用户故事：** 作为使用者，我希望云电脑功能作为默认关闭的可选模块按需开启，开启后能通过 IP、端口和配对码绑定多台云电脑，并安全管理连接状态。

#### 验收标准

1. WHEN 插件首次安装或用户未手动开启时 THEN System SHALL 将 `cloudComputer` 模块保持为默认关闭状态（`enabledByDefault: false`），不注册云电脑工具与路由，也不发起任何容器探测请求。
2. WHEN 用户在设置页开关 `cloudComputer` 模块 THEN System SHALL 在 Host 的 `isAllowedSettingsPath` 白名单放行 `modules.cloudComputer`，动态启停 Host 与 Client 两侧模块；模块关闭时完整注销 RPC、Fetch 路由、原生工具并停止全部轮询与帧流连接。
3. WHEN 用户提交 `IP/Host`、`端口`、`配对码`（及可选名称） THEN System SHALL 由 DSH Host 向容器发起 `POST /v1/pair`（校验协议最低兼容版本与配对码，容器侧施加失败速率限制），换取持久化 Bearer Token 并使用本地加密存储落盘；仅向 Client 返回不含令牌和配对码的脱敏记录。
4. WHEN 用户绑定多台云电脑 THEN System SHALL 支持新增、编辑备注/地址、设为默认、重新配对、健康探测与移除；单台离线或认证失效仅标记为 `unreachable` 或 `auth_required`，不影响其他云电脑或 DSH 核心功能。
5. WHEN 配对码错误、协议版本不兼容或目标不可达 THEN System SHALL 阻止保存无效令牌，返回结构化错误码与明确原因，并允许就地修改重试。

### 需求 4：桌面会话列表与严格排他会话锁定机制

**用户故事：** 作为同时使用多个 Agent 并随时可能亲自接管的使用者，我希望管理界面展示每台云电脑的桌面会话列表，并且同一个会话同一时间只允许一个 Agent 或一个用户操作，其余全部只读，互不干扰。

#### 验收标准

1. WHEN 查询某台云电脑的会话列表 THEN System SHALL 返回全部桌面会话（默认存在 `default`，支持新建与关闭非默认会话），每条记录包含 `id`、`name`、`state`、`viewerCount` 与当前排他锁状态（`mode: 'idle' | 'agent' | 'user'`、`holderId`、`holderLabel`、`revision`、`acquiredAt`、`expiresAt`）。
2. WHEN 某操作者（Agent 或用户）在空闲桌面会话发起写入/控制操作 THEN System SHALL 原子性地为其授予排他锁并递增 `revision`；若已由同一操作者持有则续期放行（支持可选 `expectedRevision` 防陈旧操作误提交）。
3. WHEN 某桌面会话已被操作者 A 锁定，而操作者 B 尝试写入/控制 THEN System SHALL 拒绝操作者 B 并返回 `SESSION_LOCKED`（携带当前锁持有者信息与预计释放时间）；操作者 B 仍可执行只读操作（观看实时帧流、截屏、读取状态与只读查看浏览器/文件/PTY 输出）。
4. WHEN 用户对任意桌面会话点击「接管」 THEN System SHALL 立即按操作类型中止当前 Agent 的在途写入（取消 `xdotool`/Playwright 并执行按键释放防卡键、终止 `terminal/exec` 子进程、收回 PTY 写权但不杀死交互式 Shell 进程），递增 `revision` 将锁切给当前查看端并开启画面点击/键盘输入；若锁原由同一用户的另一标签页持有，允许直接切换并向旧标签页推送已退回只读的通知。
5. WHEN 持锁的 Agent 结束当前回合或被用户中断 THEN System SHALL 由 DSH Host 监听会话轮次结束/中断事件主动调用容器解锁接口，容器侧同时以 **5 分钟兜底 TTL** 防止 Host 断连导致死锁；当用户点击「释放控制」、心跳中断（45 秒）或连续无交互满 5 分钟时自动释放锁。

### 需求 5：跨 Agent 统一云电脑操控能力（独立桥接 + 适配器矩阵）

**用户故事：** 作为使用原生 DSH Agent 与多种外部 CLI Agent 的开发者，我希望启用云电脑模块后，不需要开启「子代理托管」也能让支持的 Agent 统一操作云电脑的桌面、浏览器和终端。

#### 验收标准

1. WHEN `cloudComputer` 模块启用 THEN System SHALL 通过 scoped `tools.register` 向原生 DSH Agent 注册 4 个高内聚工具（`computer_manage`、`computer_desktop`、`computer_browser`、`computer_terminal`），并在模块停用时通过 `effect` 完整注销。
2. WHEN `cloudComputer` 模块启用且 `cliAdapters` 可用 THEN System SHALL **独立于 `subagentBridge.enabled` 开关**拉起/复用 Host 回环桥接服务并注册 `/v1/cloud-computer`（同时兼容 runtime token 与 team token），向 12 个已接桥接的外部适配器（`claude-code`、`codex`、`gemini`、`opencode`、`pi`、`command-code`、`antigravity`、`grok`、`codebuddy`、`qoder`、`mcode`、`kiro-cli`）暴露同等语义的 4 个云电脑工具；模块关闭后对新启动外部进程不再注入工具，已运行进程调用时明确返回 `503`。
3. WHEN 本期实施阶段 4 THEN System SHALL 调研并尝试为 `kimi` 与 `zcode` 驱动补齐 `cli-bridge` MCP 接入（若上游协议支持则一并纳入支持矩阵并通过测试；若上游协议确无非侵入注入面则记录实证原因并明确列为不支持）；`doubao` 因底层消费级 App 协议无工具/MCP 注入面，明确列为不支持。
4. WHEN 任意支持的 Agent 调用 4 个工具 THEN System SHALL 完整支持：多机/多会话发现与锁管理、桌面操控、浏览器操控、终端（`exec`/PTY）与工作区文件读写；缺省 `computerId` 路由至默认云电脑，缺省 `desktopSessionId` 优先路由至该 DSH 会话已绑定的桌面会话（由 Host 内存表记录首次选定/获锁关系，随会话清理），否则路由至 `default`。
5. WHEN Agent 获取桌面或浏览器截屏 THEN System SHALL 默认将 PNG 写入 Host 受控临时目录并返回文本摘要与可读路径（保证全部通道可用），并在 MCP stdio 通道额外附带标准 `{ type: 'image', data, mimeType: 'image/png' }` 内容块。

### 需求 6：左下角 PeerHost 管理页面中的桌面查看、接管与管理界面

**用户故事：** 作为使用者，我希望即使不启用 PeerHost 多机聚合，只要开启云电脑模块就能从左下角账户菜单进入管理页面，在一个界面里切换多台云电脑、看实时桌面与会话锁列表、一键接管并管理快照。

#### 验收标准

1. WHEN `peerHost` 或 `cloudComputer` 任一模块启用 THEN System SHALL 在左下角账户菜单（`account-bar.ts`）显示管理入口（`cloudComputer` 单独启用时不依赖 PeerHost preboot shim），点击后打开统一管理面板：双开时提供「PeerHost」与「云电脑」两个标签页，单开 `cloudComputer` 时直接展示「云电脑」视图。
2. WHEN 用户在「云电脑」视图选中一台在线云电脑 THEN System SHALL 同屏展示：
   - 多台云电脑列表（状态灯、地址、默认标记、添加/配对、编辑、重测、删除）；
   - 当前选中桌面会话的实时画面（通过 Host 精确 Fetch 路由 `/api/codingns/cloud-computer/frame` 加载 MJPEG/PNG 帧流，默认只读）与顶部工具栏（接管/释放切换、快捷打开文件管理器/终端/浏览器、剪贴板读写、画面帧率/刷新模式）；
   - **桌面会话列表**（新建/切换/关闭会话，每行实时显示锁状态、锁持有者标签如具体 Agent 名或用户、以及「当前只读 / 正在操控」标识）；
   - **快照管理区**（快照列表、当前激活标识、创建快照、跳转快照确认与进度提示、移除快照确认）。
3. WHEN 用户接管某桌面会话后在画面区域进行鼠标点击/双击/右键/拖拽/滚轮或键盘输入 THEN System SHALL 将坐标按实际分辨率归一化后经 Host RPC `cloudComputer/desktopAct` 发送至容器执行，并在操作后立即刷新画面与锁活动时间。
4. WHEN 用户通过本机、Desktop、局域网代理（`lan-access-dsh`）、WebRTC 反向代理（`reverse-proxy`）或移动端 PWA 访问管理界面 THEN System SHALL 全部通过 DSH Host 原有 `/api` 精确路由与 RPC 通道传输画面与输入，无需开放或直连任何额外端口。

## 非功能需求

### 非功能需求 1：性能与响应

1. WHEN 用户打开已就绪桌面会话的实时画面 THEN System SHALL 在局域网环境下 2 秒内呈现首帧，MJPEG 帧流默认按 3~5 fps 平滑推送并在不可用时自动降级为轮询截屏。
2. WHEN 连续创建快照且工作区变更小于 50MB THEN System SHALL 借助 `(size, mtimeMs, ctimeMs, ino)` 签名缓存跳过未改文件哈希，在 5 秒内完成增量快照。

### 非功能需求 2：安全与隔离

1. WHEN Host 保存云电脑访问令牌 THEN System SHALL 使用与 PeerHost 同级的本地加密存储（`cloud-computer-credentials.enc`），绝不将配对码或 Bearer Token 暴露给浏览器、URL 或 Agent 上下文。
2. WHEN 容器运行业务进程 THEN System SHALL 保证 `/computer-store` 仅 `root:root 0700` 可访问、`box` 账号仅持有限定于 `apt`/`apt-get`/`dpkg` 的 `sudo` 权限，且 Chromium CDP 端口仅监听容器内 `127.0.0.1`。
3. WHEN 浏览器访问 Host 精确路由 `/api/codingns/cloud-computer/frame` 与 RPC 写操作 THEN System SHALL 复用 DSH Host 既有的 owner 鉴权（`rpc-host.ts` 非 owner 直接 403 + `isCodingNsOwnerPeer`）。

### 非功能需求 3：可靠性与可维护性

1. WHEN `cloudComputer` 模块停用或某台云电脑离线/重启 THEN System SHALL 保证 DSH 核心会话与其他已启用模块零受影响。
2. WHEN 容器守护进程独立演进 THEN System SHALL 在 `docker/cloud-computer/daemon/` 维护独立的 `tsconfig.json`、构建与测试脚本，与仓库主包 `src/` 及 `tests/*.spec.ts` 边界清晰、互不干扰。
3. WHEN 校验本仓库产物 THEN System SHALL 同步满足 `pnpm run typecheck`、`pnpm run i18n:check`、`pnpm run version:check`、`pnpm run capability:check` 与 `pnpm test`。

## 成功定义

- `docker/cloud-computer/` 可独立构建并启动，双账号隔离生效（`root` 守护进程 + `box` 业务进程），文件、终端、浏览器、帧流与多桌面会话均可用。
- 内容寻址增量快照 + 本地 `.deb` 缓存 apt 回放完成「创建 $S_1$ -> 改文件/装包/改浏览器 -> 创建 $S_2$ -> 跳回 $S_1$ 验证还原且排除目录未被误删 -> 跳回 $S_2$ -> 删除 $S_1$ 并验证 GC」全闭环。
- 在 `dsh-codingns` 设置页可独立启停 `cloudComputer` 模块；仅开启 `cloudComputer` 或双开 `peerHost + cloudComputer` 时均可从左下角入口打开管理页并绑定 ≥ 2 台云电脑。
- 排他会话锁在并发测试中 100% 满足：同一会话同一时间仅 1 个 Agent 或用户可写，其余返回 `SESSION_LOCKED` 或保持只读，用户接管可立即按类型中止 Agent 写入，Agent 回合结束由 Host 自动释放锁。
- 云电脑桥接在 `subagentBridge.enabled === false` 时仍可正常工作；原生 DSH Agent、已接入的 12 个外部适配器（及调研验证通过的 `kimi`/`zcode`）均可执行桌面、浏览器与终端操作。
- 仓库全部校验命令（`pnpm run typecheck`、`pnpm run i18n:check`、`pnpm run version:check`、`pnpm run capability:check`、`pnpm test`）及守护进程独立测试全部通过。
