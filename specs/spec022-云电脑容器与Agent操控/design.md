# 设计文档 - 云电脑容器与 Agent 操控

状态：Reviewed (v2)

## 1. 概述

### 1.1 目标

- 提供独立、可自构建的 Docker 云电脑部署套件（`docker/cloud-computer/`），采用 **双账号隔离模型**（`root` 守护进程负责快照与 apt 回放，`box` 非特权账号负责桌面、浏览器、终端与文件操作）。
- 在容器内实现 **内容寻址增量快照 + 本地 `.deb` 缓存 apt 包回放**，支持安全创建、自动 `pre-jump` 兜底跳转、排除目录保留、删除与引用计数 GC。
- 在 `dsh-codingns` 中以默认关闭的可选模块（`cloudComputer`）支持多台云电脑配对对接（`IP + 端口 + 配对码`），令牌仅加密存储在 Host 侧。
- 在每台云电脑的每个桌面会话上实施严格的 **内存排他会话锁**：同一会话同一时间仅允许 1 个 Agent 或 1 个用户写入，其余均只读；Agent 回合结束由 Host 主动解锁（容器 5 分钟 TTL 兜底）。
- 采用 **方案 A（Host 精确 `/api` 帧流 + RPC 交互）** 呈现实时桌面与用户接管，无需 `x11vnc`/`websockify`/noVNC 或额外 WebSocket 端口，天然穿透本机、Desktop、LAN 代理、WebRTC 反代与 PWA。
- 通过 **独立于 `subagentBridge` 的云电脑桥接** 与 scoped 原生工具注册，覆盖原生 DSH Agent、12 个已接入桥接的外部适配器，并在本期调研尝试补齐 `kimi` / `zcode` 驱动桥接。
- 扩展左下角账户菜单（`account-bar.ts`）与 PeerHost 管理面板，使仅启用 `cloudComputer` 时也能独立打开并管理多台云电脑。

### 1.2 覆盖需求

- `requirements.md` 需求 1（Docker 云电脑容器部署与双账号隔离基础能力）
- `requirements.md` 需求 2（容器内内容寻址增量快照管理含 apt 回放）
- `requirements.md` 需求 3（可选功能模块与多云电脑配对对接）
- `requirements.md` 需求 4（桌面会话列表与严格排他会话锁定机制）
- `requirements.md` 需求 5（跨 Agent 统一云电脑操控能力与独立桥接）
- `requirements.md` 需求 6（左下角 PeerHost 管理页面中的桌面查看、接管与管理界面）

### 1.3 技术约束

- **容器守护进程独立工程边界**：运行于 Debian Bookworm Slim + Node.js 22 LTS，源码位于 `docker/cloud-computer/daemon/`，维护独立的 `package.json`、`tsconfig.json`、构建产物与测试脚本（与根仓库要求 Node ≥ 24.9、`tsconfig.json` 仅包含 `src/**/*.ts` 及 `package.json` `files` 白名单解耦）。镜像首期以仓库内自构建 `Dockerfile` + `docker-compose.yml` 交付。
- **零额外端口与全传输兼容**：桌面画面经由 `hostCtx.connection.fetch.register` 注册的**单一精确路径** `/api/codingns/cloud-computer/frame` 输出 MJPEG 帧流或单帧 PNG；用户输入走标准 DSH RPC `cloudComputer/desktopAct`。因此天然复用 `rpc-host.ts` 的 `peer.principal.kind === 'owner'` 鉴权，并自动兼容 `lan-access-dsh` TCP 代理与 `reverse-proxy` WebRTC 通道。
- **DSH Host 模块与白名单规范**：
  - `src/host/rpc.ts` 的 `isAllowedSettingsPath` 白名单加入 `modules.cloudComputer`，`CODINGNS_RPC_ENDPOINTS` 逐条登记 `cloudComputer/*`；
  - 原生工具在 `cloudComputer` Host Feature 的 `start()` 内通过 scoped `hostCtx.inject(['tools'])` + `effect` 注册与注销（参考 `src/host/cli-adapters/feature.ts` 写法），复用当前宿主能力路径，确保热停用干净释放；
  - 能力校验基准按仓库 `version.json`（当前 `>=0.2.2-alpha.2`）执行 `pnpm run capability:check`。
- **Client 面板与国际化规范**：遵循命令式 DOM + `dshThemeColor` 主题变量；词典新建 `src/client/locales/cloudComputer.ts` 并在 `src/client/locale.ts` 注册，通过 `pnpm run i18n:check`；仓库单测统一命名为 `tests/*.spec.ts`。
- **Desktop 绝对隔离**：严格遵守仓库规则，绝不擅自操作 Desktop Profile 或重启 Desktop 进程。

## 2. 架构

### 2.1 系统结构

```mermaid
flowchart LR
  subgraph Client["DSH Client (浏览器 / Desktop / LAN / 反代 / PWA)"]
    Settings["设置页开关 (modules.cloudComputer)"]
    AccountBar["左下角账户菜单 (account-bar.ts)"]
    Panel["PeerHost / 云电脑统一多标签面板"]
    ScreenUI["实时桌面帧流视图 + 键鼠交互 + 会话列表 + 快照管理"]
  end

  subgraph Host["dsh-codingns Host 进程"]
    Feature["cloudComputer FeatureModule (enabledByDefault=false)"]
    Store["records.json + 加密 credentials.enc"]
    FrameProxy["精确 Fetch 路由 (/api/codingns/cloud-computer/frame)"]
    NativeTools["Scoped tools.register (4 组工具)"]
    BridgeHolder["cloud-computer-bridge-holder (延迟绑定)"]
    CliBridge["cli-bridge (/v1/cloud-computer, 独立于 subagentBridge)"]
  end

  subgraph Agents["支持的 Agent"]
    DshAgent["原生 DSH Agent"]
    ExtAgents["12 个已接桥接适配器 + 调研补齐 kimi / zcode"]
  end

  subgraph Containers["1..N 台 Cloud Computer 容器 (仅发布 :8790)"]
    subgraph RootZone["高权限管理层 (root, /computer-store 0700)"]
      Daemon["Control Daemon (:8790) + Auth + LockManager"]
      Snap["SnapshotEngine (CAS Blob + Manifest + GC)"]
      Apt["AptTracker (本地 .deb 缓存 + 差量回放)"]
    end
    subgraph BoxZone["低权限操作层 (box, uid 1000)"]
      Desktop["Xvfb + XFCE4 + Thunar + xfce4-terminal + xdotool/xclip"]
      Browser["Chromium (127.0.0.1 CDP) + playwright-core"]
      TermFile["Shell / PTY + Workspace Files"]
    end
  end

  Settings --> Feature
  AccountBar --> Panel
  Panel --> ScreenUI
  ScreenUI -- "精确 Fetch 帧流 (owner 鉴权)" --> FrameProxy
  ScreenUI -- "DSH RPC (cloudComputer/*)" --> Feature
  DshAgent --> NativeTools --> Feature
  ExtAgents --> CliBridge --> BridgeHolder --> Feature
  Feature --> Store
  Feature -- "Bearer Token HTTP" --> Daemon
  FrameProxy -- "Bearer Token HTTP" --> Daemon
  Daemon --> Snap
  Daemon --> Apt
  Daemon -- "降权 spawn (uid 1000)" --> Desktop
  Daemon -- "降权 spawn (uid 1000)" --> Browser
  Daemon -- "降权 spawn (uid 1000)" --> TermFile
```

### 2.2 模块职责

| 模块 | 职责 | 输入 | 输出 |
| --- | --- | --- | --- |
| `docker/cloud-computer/` | 独立 Docker 镜像、Compose 模板、桌面配置、受限 `sudoers`、`apt`/`dpkg` 钩子与独立编译的守护进程 | HTTP 控制请求、持久化卷 | 桌面/浏览器/终端/文件结果、MJPEG/PNG 帧流、增量快照与 apt 回放 |
| `src/shared/contracts/cloud-computer.ts` | 跨端稳定数据结构、协议版本常量、RPC 清单、工具 Schema 与错误码 | TypeScript 类型与校验规则 | Host / Client / Bridge / Container 共用契约 |
| `src/host/modules/cloud-computer/` | 多机记录与加密令牌存储（`store.ts`）、容器客户端（`client.ts`）、业务调度与回合锁释放（`service.ts`）、帧流精确代理（`frame-proxy.ts`）、4 组工具执行器（`tools.ts`） | Client RPC、Agent 工具请求、帧流 Fetch 请求、DSH 回合事件 | 脱敏记录、锁状态、MJPEG/PNG 响应、工具结果 |
| `src/host/features/cloud-computer.ts` | Host 可选模块生命周期、RPC 注册、scoped 原生工具注册与桥接延迟绑定 | `FeatureContext<CodingNsHostServices>` | 启停隔离的资源作用域 |
| `src/host/cli-bridge/` & `src/host/cli-adapters/` | 独立于 `subagentBridge` 的 `/v1/cloud-computer` 桥接路由、各适配器工具注入（含 `kimi`/`zcode` 调研补齐） | 外部 CLI 工具调用 + `sessionId`/`adapterId` | 结构化文本结果（MCP 通道附带 `image` 块） |
| `src/client/features/cloud-computer.ts` & `src/client/cloud-computer-*.ts` | Client 可选模块、左下角 `account-bar.ts` 与统一面板多标签扩展、多机管理、桌面帧流查看/接管、会话列表、快照 UI 及中英文词典 | 用户操作、Host RPC、帧流响应 | 交互式桌面查看与管理界面 |

### 2.3 关键流程

#### 2.3.1 配对码对接与协议兼容性校验流程

1. 容器启动时 `root` 守护进程检查持久化配置：若环境变量提供 `CLOUD_COMPUTER_PAIRING_CODE` 则加载，否则自动生成高熵配对码并输出到容器日志；同时暴露 `protocolVersion`（当前 `1`）。
2. 用户在设置页开启 `cloudComputer` 模块（写入 `modules.cloudComputer = true`），从左下角账户菜单进入「云电脑」管理页，输入 `IP/Host`、`端口`、`配对码`（及可选名称）。
3. Host 校验输入格式后向目标容器发 `POST /v1/pair`（携带 `pairingCode`、`hostId`、`clientName`、`minProtocolVersion`）。
4. 容器校验失败速率限制、协议版本与配对码；通过后签发持久化 Bearer Token（`cc_tok_...`）并将哈希落盘至 `/computer-store/auth.json`（`0600 root:root`）。
5. Host 将明文 Token 写入加密凭据文件 `cloud-computer-credentials.enc`，脱敏元数据写入 `cloud-computer-records.json`，向 Client 仅返回 `CloudComputerClientRecord`。

#### 2.3.2 排他会话锁、回合结束释放与用户接管流程

1. **纯内存排他锁**：每个 Desktop Session 在容器内存中维护 `SessionLockState`（守护进程重启后租约自然失效，无需无意义的锁持久化）。
2. **Agent 自动申锁与会话绑定**：
   - Host 维护内存映射表 `sessionBindings: Map<dshSessionId, { computerId, desktopSessionId }>`：当某 DSH 会话首次显式指定或成功获得某桌面会话锁时登记绑定，后续省略 `desktopSessionId` 时优先复用该绑定，DSH 会话关闭/归档时清理；无绑定时默认路由至默认云电脑的 `default` 会话。
   - Agent 发起写操作时：若会话空闲则自动授予锁（`holderId = "agent:" + dshSessionId`，**兜底租约 TTL 5 分钟**，每次写操作自动续期）；若已由其他操作者持有则直接拒绝并返回 `SESSION_LOCKED`；若请求携带 `expectedRevision` 且与当前锁代次不一致则返回 `LOCK_REVISION_MISMATCH`。
3. **Agent 回合结束主动释放**：Host 侧 `CloudComputerService` 订阅 DSH 原生会话及外部 CLI 会话的回合结束/中断事件（参考 `cli-adapters/feature.ts` 中的会话事件订阅与 `watchDelegationTurn`），当某 `dshSessionId` 结束当前回合或被用户中断时，Host 主动向对应容器发 `DELETE /v1/sessions/:id/lock` 释放锁；容器 5 分钟 TTL 仅作 Host 异常失联时的安全兜底。
4. **用户接管与按类型中止语义**：
   - DSH 为单 owner 模型：用户在任意标签页点击「接管」，守护进程立即递增 `revision` 并将锁授予该 `viewerId`（若原由另一标签页持有，允许直接切换，旧标签页在下次状态轮询/响应中收到 `LOCK_REVISION_MISMATCH` 后自动退回只读并提示）；
   - 若原由 Agent 持有，按操作类型精确中止：
     - `xdotool` / Playwright 调用：触发 `AbortController` 立即取消，桌面输入在 `finally` 中执行全键/鼠标释放防止卡键；
     - `terminal/exec`：向命令进程组发送 `SIGTERM`（超时 `SIGKILL`）；
     - 交互式 `PTY`：收回该 Agent 的写权限，**不杀死正在运行的交互式 Shell 进程**，允许用户接管后继续在终端操作；
     - 文件写入：走临时文件 + 原子 `rename`，不中途撕裂文件。
   - 用户点击「释放控制」、45 秒无心跳或连续 5 分钟无键鼠交互时，锁自动归还 `idle`。

#### 2.3.3 双账号内容寻址增量快照 + 本地 `.deb` 缓存 apt 回放流程

1. **双账号权限隔离**：
   - `/computer-store` 属主 `root:root`，权限 `0700`，仅 `root` 守护进程与 `apt`/`dpkg` 钩子可写；
   - `/workspace`、`/home/box`、`/usr/local` 属主初始化为 `box:box`；业务进程全部降权以 `box`（uid 1000）启动；
   - `/etc/sudoers.d/cloud-computer-apt` 仅允许 `box` 免密运行 `apt`、`apt-get`、`dpkg`，禁止 `box` 获取任意 root shell 或直接访问 `/computer-store`。
2. **本地 `.deb` 缓存与 apt 包追踪**：
   - 镜像构建末尾保存初始包基线 `/usr/share/cloud-computer/apt-baseline`；
   - 配置 `/etc/apt/apt.conf.d/90cloud-computer-keep-installs` 与 `/etc/dpkg/dpkg.cfg.d/cloud-computer-keep-installs`（参考 `openteam`）：设置 `Dir::Cache::Archives "/computer-store/apt/archives/"`、`APT::Keep-Downloaded-Packages "true"`，在 Pre/Post-Invoke 钩子中记录相对基线的新增/移除包与版本到 `/computer-store/apt/current.json`。
3. **创建快照（尽力一致 + 增量去重）**：
   - `root` 守护进程获取 `.op.lock`；扫描 `/workspace`、`/home/box`、`/usr/local`（排除 `node_modules`、`.git`、`Cache`、`Code Cache`、`GPUCache`、`CacheStorage`、socket/fifo/设备文件等）；
   - 使用 `(size, mtimeMs, ctimeMs, ino)` 签名缓存跳过未变文件读取；对运行中的 SQLite 文件（如 Chromium Cookies/History）先做只读一致性拷贝（`VACUUM INTO` 或原子热备）再哈希；
   - 新内容写入 `/computer-store/blobs/<aa>/<sha256>`（临时文件 + 原子 `rename`），将受管文件表、属主/权限、符号链接以及当前 `apt` 包清单写入 `/computer-store/snapshots/<id>.json` 并原子更新 `index.json`。
4. **跳转快照（自动 `pre-jump` 兜底 + 保留排除目录 + 离线优先 apt 回放）**：
   - 获取 `.op.lock`（期间其他写请求与快照请求返回 `SNAPSHOT_BUSY`）；
   - **全量预检**：校验目标 Manifest 引用的全部 Blob 存在且 SHA-256 完整、磁盘余量充足；
   - **自动兜底快照**：创建一份标记为 `autoPreJump: true` 的 `pre-jump` 快照，确保中途发生权限或 I/O 失败时可自动回滚，不留下损坏的混合态；
   - **安全停机**：释放全部桌面会话锁、终止所有活跃 PTY 与子进程、优雅关闭受管桌面与 Chromium 进程；
   - **文件差量还原**：仅针对「受管路径集合」对比并原子替换/删除文件，**被排除目录（如 `node_modules`、`Cache`）在跳转时原样保留绝不误删**；精准还原文件属主（`root` 或 `box`）、权限与符号链接，并清理 Chromium `Singleton*` 锁文件；
   - **apt 差量回放**：对比当前已安装包与目标 Manifest 记录的 apt 包集合，由 `root` 守护进程卸载多余包、**优先使用 `/computer-store/apt/archives/` 本地 `.deb` 离线安装**目标包（仅缺失时联网补拉）；
   - 更新 `activeSnapshotId`，按需重新拉起桌面会话。
5. **移除快照与引用计数 GC**：
   - 获取 `.op.lock` -> 删除目标 Manifest -> 扫描所有剩余快照（含 `pre-jump`）构建活跃 Blob 集合与活跃 apt 包集合 -> 清理无引用的孤立 Blob 与不再被任何快照引用的旧 `.deb` 缓存。

#### 2.3.4 桌面帧流查看与 RPC 交互流程（方案 A）

1. 前端在「云电脑」视图选中某云电脑和桌面会话后，直接使用同源精确路径加载画面：
   - 持续查看：`<img src="/api/codingns/cloud-computer/frame?computerId=<id>&sessionId=<sid>&mode=mjpeg&fps=4">`（流式 `multipart/x-mixed-replace`）；
   - 降级/单帧刷新：`fetch('/api/codingns/cloud-computer/frame?computerId=<id>&sessionId=<sid>&mode=png')`（当代理缓冲或移动端弱网不支持 MJPEG 长流时自动无缝切为 2 fps 轮询）。
2. Host 通过 `hostCtx.connection.fetch.register({ path: '/api/codingns/cloud-computer/frame', methods: ['GET'], requestBody: 'buffered', fetch })` 注册该唯一精确路径；`rpc-host.ts` 自动强制校验 `peer.principal.kind === 'owner'`（非 owner 直接 403），Host 从加密凭据存储读取 Bearer Token 后向容器 `/v1/sessions/:id/desktop/stream`（或 `/screenshot`）转发，不向浏览器暴露任何容器地址或令牌。
3. 当用户未持锁时，前端处于只读态（不发送交互事件）；点击「接管」获取排他锁后，前端监听画面区域的鼠标/滚轮/键盘事件，将相对坐标换算为桌面真实像素坐标 `(x, y)`，经标准 Host RPC `cloudComputer/desktopAct` 携带 `viewerId` 与 `expectedRevision` 发往容器执行，并在后端由 `LockManager` 强校验锁归属（从根源防止未持锁写入，彻底无需 RFB 协议解析器）。

## 3. 组件和接口

### 3.1 核心组件

覆盖需求：1、2、3、4、5、6

- **Container Daemon (`docker/cloud-computer/daemon/`)**：
  - `src/server.ts`：HTTP 服务入口（仅监听 `0.0.0.0:8790`），路由分发与协议版本握手。
  - `src/auth.ts`：配对码管理、防爆破速率限制、Bearer Token 签发与校验。
  - `src/session-manager.ts`：多桌面会话槽位分配（`DISPLAY :100+slot`、`cdpPort 9300+slot` 仅绑 `127.0.0.1`）、降权以 `box` 拉起 `Xvfb`/`xfce4` 及优雅停止/重启钩子。
  - `src/lock-manager.ts`：纯内存排他锁状态机、`expectedRevision` 校验、心跳与 5 分钟兜底 TTL、按操作类型注册中止回调。
  - `src/desktop-controller.ts`：降权 `box` 执行 `xdotool` 键鼠批量输入（中断防卡键）、PNG 截屏、MJPEG 帧流编码、`xclip` 剪贴板与启动应用。
  - `src/browser-controller.ts`：附着会话 Chromium `127.0.0.1` CDP + `playwright-core`，提供导航、ARIA 快照、元素交互、表单、标签页、截图、控制台与 `run_code`。
  - `src/terminal-file-controller.ts`：降权 `box` 执行一次性 Shell、持久化交互式 PTY 与工作区路径防穿越文件读写。
  - `src/snapshot-engine.ts` & `src/apt-tracker.ts`：`root` 权限运行的 CAS 增量快照、签名缓存、自动 `pre-jump`、保留排除目录还原、本地 `.deb` 离线优先 apt 回放与引用计数 GC。
- **Host 模块 (`src/host/modules/cloud-computer/` & `src/host/features/cloud-computer.ts`)**：
  - `store.ts`：多云电脑记录（`cloud-computer-records.json`）与加密令牌（`cloud-computer-credentials.enc`）存储。
  - `client.ts`：面向容器 Daemon 的类型安全 HTTP 客户端（协议版本检查、超时、错误码映射）。
  - `service.ts`：多机配对与路由、DSH 会话绑定表、回合结束/中断自动解锁订阅、会话与快照编排。
  - `frame-proxy.ts`：精确路径 `/api/codingns/cloud-computer/frame` 转发器（MJPEG / PNG）与截屏临时文件存储。
  - `tools.ts`：4 组统一工具执行器，供原生 DSH scoped `tools.register` 与 `cli-bridge` 共用。
  - `src/host/cli-bridge/cloud-computer-bridge-holder.ts`：延迟绑定持有者，解耦 `cloudComputer` 与 `cliAdapters` 的启动顺序。
- **Client 模块 (`src/client/features/cloud-computer.ts` & `src/client/cloud-computer-*.ts`)**：
  - `src/client/account-bar.ts`：入口可见性放宽为 `peerHost` 或 `cloudComputer` 任一启用（`cloudComputer` 不依赖 PeerHost preboot shim）。
  - `src/client/peer-host-management-panel.ts`：抽离为可扩展多标签管理面板宿主（支持 `PeerHost` 与 `云电脑` 标签注册，单开任一模块均可独立打开）。
  - `src/client/cloud-computer-api.ts`：封装 `cloudComputer/*` RPC 客户端。
  - `src/client/cloud-computer-management-tab.ts`：多机列表、配对弹窗、帧流桌面查看与键鼠接管画布、桌面会话与锁状态列表、快照管理抽屉。
  - `src/client/locales/cloudComputer.ts`：中英文国际化词典，并登记到 `src/client/locale.ts`。

### 3.2 数据结构

覆盖需求：1、2、3、4、5、6

#### 3.2.1 `CloudComputerRecord` 与 `CloudComputerClientRecord`

| 字段 | 类型 | 必填 | 说明 | 约束 |
| --- | --- | --- | --- | --- |
| `id` | `string` | 是 | 云电脑唯一 ID（`cc_<uuid>`） | 不可变 |
| `displayName` | `string` | 是 | 显示名称 | 1..80 字符 |
| `host` | `string` | 是 | IP 或域名 | Host 侧校验格式 |
| `port` | `number` | 是 | 控制端口（默认 `8790`） | 1..65535 |
| `scheme` | `'http' \| 'https'` | 是 | 协议（默认 `'http'`） | 枚举 |
| `protocolVersion` | `number` | 是 | 容器协议版本（当前 `1`） | 握手记录 |
| `isDefault` | `boolean` | 是 | 是否作为默认云电脑 | 最多一台为 true |
| `status` | `'configured' \| 'checking' \| 'ready' \| 'auth_required' \| 'unreachable' \| 'disabled'` | 是 | 运行时健康状态 | 枚举 |
| `lastSeenAt` | `string \| null` | 否 | 最近一次在线时间 | ISO-8601 |
| `lastErrorCode` | `string \| null` | 否 | 最近错误码 | 脱敏 |
| `activeSnapshotId` | `string \| null` | 否 | 当前激活快照 ID | 只读展示 |
| `createdAt` | `string` | 是 | 添加时间 | ISO-8601 |

> 持久化令牌 `accessToken` 仅保存在 `cloud-computer-credentials.enc`，永不进入 `CloudComputerClientRecord`。

#### 3.2.2 `DesktopSessionInfo` 与 `SessionLockState`

| 字段 | 类型 | 必填 | 说明 | 约束 |
| --- | --- | --- | --- | --- |
| `id` | `string` | 是 | 桌面会话 ID（默认 `default`） | `^[a-z0-9][a-z0-9-_]{0,47}$` |
| `name` | `string` | 是 | 会话显示名称 | 1..64 字符 |
| `slot` | `number` | 是 | 分配槽位号 | `0..31` |
| `state` | `'starting' \| 'ready' \| 'stopping' \| 'failed'` | 是 | 桌面运行态 | 枚举 |
| `width` / `height` | `number` | 是 | 分辨率（默认 `1280x800`） | 正整数 |
| `browserRunning` | `boolean` | 是 | Chromium 是否运行中 | 布尔 |
| `viewerCount` | `number` | 是 | 活跃帧流查看数 | `>= 0` |
| `lock` | `SessionLockState` | 是 | 当前排他锁（纯内存） | 见下表 |

`SessionLockState`：

| 字段 | 类型 | 必填 | 说明 | 约束 |
| --- | --- | --- | --- | --- |
| `mode` | `'idle' \| 'agent' \| 'user'` | 是 | 当前锁定类型 | 枚举 |
| `holderId` | `string \| null` | 是 | 持有者唯一 ID（`agent:<dshSessionId>` 或 `user:<viewerId>`） | `idle` 时为 `null` |
| `holderLabel` | `string \| null` | 是 | 可读标签（如 `Claude Code · 会话#a1b2` 或 `当前用户`） | 脱敏展示 |
| `revision` | `number` | 是 | 单调递增锁代次 | 非负整数 |
| `acquiredAt` | `string \| null` | 是 | 获锁时间 | ISO-8601 |
| `lastActivityAt` | `string \| null` | 是 | 最近一次交互时间 | ISO-8601 |
| `expiresAt` | `string \| null` | 是 | 兜底到期时间 | ISO-8601 |

#### 3.2.3 `SnapshotRecord`

| 字段 | 类型 | 必填 | 说明 | 约束 |
| --- | --- | --- | --- | --- |
| `id` | `string` | 是 | 快照 ID（`snap_<ts>_<rand>`） | 唯一 |
| `name` | `string` | 是 | 快照名称 | 1..80 字符 |
| `description` | `string` | 否 | 备注说明 | `<= 500` 字符 |
| `autoPreJump` | `boolean` | 否 | 是否为跳转前自动创建的兜底快照 | 默认 `false` |
| `parentSnapshotId` | `string \| null` | 否 | 父快照 ID | 溯源用 |
| `createdAt` | `string` | 是 | 创建时间 | ISO-8601 |
| `fileCount` | `number` | 是 | 受管文件总数 | `>= 0` |
| `aptPackageCount` | `number` | 是 | 相对基线记录的 apt 包数量 | `>= 0` |
| `logicalBytes` | `number` | 是 | 逻辑总大小（字节） | `>= 0` |
| `addedBlobBytes` | `number` | 是 | 本次增量新写入 Blob 字节 | `>= 0` |
| `isActive` | `boolean` | 是 | 是否当前激活快照 | 派生 |

### 3.3 接口契约

覆盖需求：1、2、3、4、5、6

#### 3.3.1 Container Daemon HTTP API（仅发布端口 `8790`）

| 路径 | 方法 | 鉴权与锁要求 | 说明 |
| --- | --- | --- | --- |
| `/health/live` | `GET` | 公开 | 返回 `{ ok: true, version, protocolVersion: 1 }` |
| `/v1/pair` | `POST` | 配对码 + 限流 | `{ pairingCode, hostId, clientName, minProtocolVersion }` -> `{ token, computerId, protocolVersion, capabilities }` |
| `/v1/status` | `GET` | Bearer | 返回主机信息、磁盘余量、桌面会话摘要、当前激活快照、协议版本 |
| `/v1/sessions` | `GET` / `POST` | Bearer | 列举桌面会话 / 创建新桌面会话 `{ name?, width?, height?, cwd? }` |
| `/v1/sessions/:id` | `DELETE` | Bearer | 关闭并销毁非默认桌面会话 |
| `/v1/sessions/:id/lock` | `GET` / `POST` / `DELETE` | Bearer | 查询 / 申请、续期或接管 `{ actorType, actorId, actorLabel, mode: 'acquire' \| 'renew' \| 'takeover', expectedRevision?, activity? }` / 释放锁 `{ actorId, expectedRevision? }` |
| `/v1/sessions/:id/desktop/stream` | `GET` | Bearer（只读允许） | MJPEG 实时帧流（`?fps=4`，范围 1..10） |
| `/v1/sessions/:id/desktop/screenshot` | `GET` | Bearer（只读允许） | 单帧 PNG 截屏 |
| `/v1/sessions/:id/desktop/actions` | `POST` | Bearer + 持锁（可选 `expectedRevision`） | 单步或批量桌面操作（`click`/`double_click`/`right_click`/`move`/`drag`/`type`/`key`/`scroll`/`wait`/`open_app`）并返回操作后截屏 |
| `/v1/sessions/:id/desktop/clipboard` | `GET` / `POST` | 读免锁，写需持锁 | 读写 X11 剪贴板 |
| `/v1/sessions/:id/browser/call` | `POST` | 只读动作免锁，写动作需持锁（可选 `expectedRevision`） | 浏览器操控 `{ action, args, actorId, actorLabel, expectedRevision? }` |
| `/v1/sessions/:id/terminal/exec` | `POST` | Bearer + 持锁 | 一次性 Shell 执行 `{ command, cwd?, timeoutMs?, actorId, actorLabel, expectedRevision? }` |
| `/v1/sessions/:id/terminal/pty` | `POST` / `GET` / `DELETE` | 读输出免锁，建/写/杀需持锁 | 持久化交互式 PTY 会话管理 |
| `/v1/sessions/:id/files` | `GET` / `PUT` | 读/列免锁，写需持锁 | 工作区文件列举、读取、原子写入（容器侧强校验路径不逃逸 `/workspace`） |
| `/v1/snapshots` | `GET` / `POST` | Bearer | 列举全部快照 / 创建增量快照 `{ name, description? }` |
| `/v1/snapshots/:snapId/jump` | `POST` | Bearer | 跳转到目标快照（预检 + `pre-jump` 兜底 + 停会话 + 原子还原 + 离线优先 apt 回放） |
| `/v1/snapshots/:snapId` | `DELETE` | Bearer | 删除快照并执行引用计数 Blob & `.deb` GC |

#### 3.3.2 DSH Host RPC 与白名单契约（`src/host/rpc.ts`）

- 设置白名单：`src/host/rpc.ts` `isAllowedSettingsPath` 的 `modules` 白名单增加 `'cloudComputer'`。
- 精确端点清单：`src/host/rpc.ts` `CODINGNS_RPC_ENDPOINTS` 增加全部 `cloudComputer/*` 路由：
  - `cloudComputer/list`、`cloudComputer/pair`、`cloudComputer/update`、`cloudComputer/remove`、`cloudComputer/setDefault`、`cloudComputer/check`
  - `cloudComputer/sessions/list`、`cloudComputer/sessions/create`、`cloudComputer/sessions/close`
  - `cloudComputer/lock/acquire`、`cloudComputer/lock/takeover`、`cloudComputer/lock/release`、`cloudComputer/lock/heartbeat`
  - `cloudComputer/desktop/act`、`cloudComputer/desktop/clipboard`、`cloudComputer/desktop/openApp`
  - `cloudComputer/snapshots/list`、`cloudComputer/snapshots/create`、`cloudComputer/snapshots/jump`、`cloudComputer/snapshots/delete`
- 权限：写操作统一复用 `isCodingNsOwnerPeer` 校验。

#### 3.3.3 Host 精确 Fetch 路由（帧流代理）

- 唯一精确路径：`hostCtx.connection.fetch.register({ path: '/api/codingns/cloud-computer/frame', methods: ['GET'], requestBody: 'buffered', fetch })`
- 参数通过 query 传入：`?computerId=<id>&sessionId=<sid>&mode=mjpeg|png&fps=4`
- 鉴权：由 `rpc-host.ts` 自动强制 `peer.principal.kind === 'owner'`，非 owner 返回 `403`。

#### 3.3.4 独立外部 Agent 桥接与全适配器矩阵

**1. 独立桥接触发条件**：
- `cli-bridge` 回环服务在 `subagentBridge.enabled === true || cloudComputerEnabled === true` 时即可启动，**云电脑桥接完全不依赖「子代理托管」开关**。
- 新增 `src/host/cli-bridge/cloud-computer-bridge-holder.ts`（参照 `bridge-holder.ts`），支持 `cloudComputer` 与 `cliAdapters` 按任意顺序启动和延迟绑定。
- `bridge-server.ts` 新增 `POST /v1/cloud-computer`，同时接受 `runtime.token` 与 `teamToken`（保证 Team 成员也能调用）。
- `injections.ts` 的 `claudeAllowedBridgeTools` 补入 4 个工具名（`mcp__codingns__computer_manage` 等）；`pi-extension.ts` 的 `BRIDGE_ENV_KEYS` 补入 `CODINGNS_CLOUD_COMPUTER_ENABLED`；`antigravity` 在云电脑启用时同样暴露 4 个云电脑工具。
- **产品行为说明**：Codex 桥接沿用现有 `default_tools_approval_mode = approve`，因此云电脑工具在 Codex 中自动批准执行；模块关闭后对**新启动**的外部 Agent 进程不再注入工具，已运行进程在调用时收到桥接返回的 `503` 提示。

**2. 统一 4 组工具**：
- `computer_manage`：`list_computers`、`list_sessions`、`create_session`、`lock_status`、`acquire_lock`、`release_lock`、`list_files`、`read_file`、`write_file`
- `computer_desktop`：`screenshot`（只读）、`click`、`double_click`、`right_click`、`move`、`drag`、`type`、`key`、`scroll`、`wait`、`open_app`、`clipboard_read`（只读）、`clipboard_write`
- `computer_browser`：`navigate`、`navigate_back`、`snapshot`（只读）、`find`（只读）、`click`、`type`、`fill_form`、`select_option`、`hover`、`drag`、`press_key`、`screenshot`（只读）、`tabs`、`console_messages`（只读）、`handle_dialog`、`file_upload`、`wait_for`、`run_code`
- `computer_terminal`：`exec`、`pty_start`、`pty_write`、`pty_read`（只读）、`pty_kill`

**3. 适配器 × 通道 × 截屏能力矩阵（实证）**：

| 适配器 | 接入通道 | 支持状态 | 截屏返回方式 | 备注 |
| --- | --- | --- | --- | --- |
| **原生 DSH Agent** | Scoped `tools.register` | ✅ 支持 | 文本摘要 + Host 临时 PNG 路径 | `dsh-llm` 当前工具输出仅支持文本块 |
| **`claude-code`** | MCP stdio (`claudeBridgeArgs`) | ✅ 支持 | 文本摘要 + 路径 + MCP `image` 块 | 需同步更新 `claudeAllowedBridgeTools` |
| **`codex`** | MCP stdio (`codexBridgeArgs`) | ✅ 支持 | 文本摘要 + 路径 + MCP `image` 块 | 沿用 `default_tools_approval_mode=approve` |
| **`gemini` / `grok` / `codebuddy` / `qoder` / `mcode` / `kiro-cli` / `antigravity`** | ACP / MCP stdio (`acpBridgeMcpServers` 等) | ✅ 支持 | 文本摘要 + 路径 + MCP `image` 块 | `kiro-cli` 继承 `AcpCliDriver` 自动覆盖 |
| **`opencode`** | MCP stdio (`openCodeBridgeMcpConfig`) | ✅ 支持 | 文本摘要 + 路径 + MCP `image` 块 | 已运行会话需重连后感知开关变更 |
| **`command-code`** | `command-code-mod.ts` | ✅ 支持 | 文本摘要 + Host 临时 PNG 路径 | Mod 保持零外部导入，返回类型为 text |
| **`pi`** | `pi-extension.ts` | ✅ 支持 | 文本摘要 + Host 临时 PNG 路径 | 同步更新 `BRIDGE_ENV_KEYS` 兼容 MCP 回退 |
| **`kimi`** | MCP stdio（`--mcp-config-file` / `--mcp-config`，经 `--help` 探测） | ✅ 支持 | 文本摘要 + 路径 + MCP `image` 块 | 经 `kimiBridgeMcpConfig` 写入受控临时文件并在退出后清理，不污染 `~/.kimi` |
| **`zcode`** | MCP stdio（`session/create` & `session/resume` `mcpServers`，`isolation: 'session'`） | ✅ 支持 | 文本摘要 + 路径 + MCP `image` 块 | 经本机 `/Applications/ZCode.app/Contents/resources/glm/zcode.cjs`（0.17.1）schema 实证支持，不污染 `~/.zcode` |
| **`doubao`** | 消费级 App CDP/HTTP-SSE | ❌ 不支持 | — | 豆包 App 无 MCP/本地工具/环境变量注入能力 |

## 4. 数据与状态模型

### 4.1 数据关系

- **Host 侧**：`1 个 DSH Host` -> `0..N 条 CloudComputerRecord`（至多 1 条 `isDefault=true`）-> 各自对应 `1 条加密访问令牌` + `内存会话绑定表 (dshSessionId -> computerId/desktopSessionId)`。
- **容器侧**：
  - `1 台 Cloud Computer` -> `1..N 个 DesktopSession`（默认 `default`）-> 每个会话 `1 个内存 SessionLockState`。
  - `1 台 Cloud Computer` -> `0..K 个命名 SnapshotManifest` -> 共享 `/computer-store/blobs` 与 `/computer-store/apt/archives/`（`0700 root:root`）。

### 4.2 状态流转

#### 4.2.1 桌面会话排他锁状态机（纯内存）

| 状态 | 含义 | 进入条件 | 退出条件 |
| --- | --- | --- | --- |
| `idle` | 会话空闲，无人持锁 | 初始化、持锁者释放、回合结束解锁或超时 | Agent 写操作自动申锁，或用户点击「接管」 |
| `agent` | 某个 DSH Agent 持有写锁 | `idle` 下 Agent 写操作或 `acquire_lock` | Host 监听到回合结束/中断主动释放、5 分钟兜底 TTL 到期、或**用户点击「接管」立即中断抢占** |
| `user` | 某个用户查看端持有写锁 | 用户点击「接管」（从 `idle`/`agent`/另一标签页切入） | 用户点击「释放控制」、45 秒无心跳、连续 5 分钟无交互、或新标签页接管 |

#### 4.2.2 快照操作状态机

| 状态 | 含义 | 进入条件 | 退出条件 |
| --- | --- | --- | --- |
| `ready` | 允许创建/跳转/删除快照 | 守护进程启动完成并清扫残留 `.tmp-*` | 获取 `.op.lock` 进入对应子态 |
| `creating` | 扫描并增量写 Blob 与 Manifest | 发起创建快照 | 落盘完成或失败清理 -> `ready` |
| `jumping` | 预检 -> `pre-jump` -> 停会话 -> 还原 -> apt 回放 -> 重拉会话 | 发起跳转快照 | 恢复完成或自动按 `pre-jump` 回滚 -> `ready` |
| `deleting` | 删除 Manifest + 引用计数 GC（Blob + `.deb`） | 发起删除快照 | GC 完成 -> `ready` |

## 5. 错误处理

### 5.1 错误类型

- `CLOUD_COMPUTER_PAIRING_FAILED`：配对码错误、已失效或触发频率限制。
- `CLOUD_COMPUTER_PROTOCOL_MISMATCH`：容器协议版本低于 Host 最低兼容版本。
- `CLOUD_COMPUTER_AUTH_REQUIRED`：容器 Bearer Token 失效（401），需重新配对。
- `CLOUD_COMPUTER_UNREACHABLE`：目标 IP/端口超时或连接被拒。
- `SESSION_LOCKED`：桌面会话正被其他 Agent 或用户锁定，拒绝写入操作（附 `lock` 详情）。
- `LOCK_REVISION_MISMATCH`：请求携带的 `expectedRevision` 与当前锁代次不匹配。
- `SNAPSHOT_BUSY`：容器正在执行快照创建/跳转/删除任务（409）。
- `SNAPSHOT_NOT_FOUND`：目标快照 ID 不存在。
- `SNAPSHOT_DISK_LOW`：`/computer-store` 剩余空间低于安全阈值。
- `DESKTOP_UNAVAILABLE` / `BROWSER_UNAVAILABLE`：桌面或 Chromium CDP 未就绪。

### 5.2 错误响应格式

```json
{
  "ok": false,
  "error_code": "SESSION_LOCKED",
  "detail": "桌面会话 default 当前正由用户接管中，Agent 仅允许只读操作",
  "lock": {
    "mode": "user",
    "holderId": "user:viewer-8f12",
    "holderLabel": "当前用户",
    "revision": 7,
    "expiresAt": "2026-12-11T02:25:00.000Z"
  },
  "timestamp": "2026-12-11T02:20:00.000Z"
}
```

### 5.3 处理策略

1. **边界校验不重复**：Host 仅校验用户输入的 IP/端口/URL 合法性；容器守护进程负责最终路径边界（禁止逃逸 `/workspace`）、会话名与快照名校验。
2. **锁冲突引导**：对 Agent 返回可读的 `SESSION_LOCKED` 及持有者信息，引导 Agent 转为只读查看、等待后重试或切换其他空闲会话/云电脑。
3. **快照跳转故障回滚**：跳转前先预检 Blob 并生成 `pre-jump`；若还原文件或 apt 回放过程中发生致命异常，自动基于 `pre-jump` 恢复文件树并释放 `.op.lock`，避免留下一半新一半旧的损坏目录。
4. **帧流自适应降级**：当 MJPEG 长连接因反代缓冲或网络波动中断时，前端自动平滑降级为 2 fps 单帧 PNG 轮询并在连接恢复后重试。

## 6. 正确性属性

### 6.1 属性 1：排他会话锁单写入者不变量

*对于任何* 桌面会话与任意时刻 $t$，持有写控制权的 `holderId` 至多为 1 个；任何不匹配当前 `holderId` 或 `expectedRevision` 过期的写入请求都必定返回 `SESSION_LOCKED` / `LOCK_REVISION_MISMATCH` 且不产生副作用。

**验证需求：** 需求 4

### 6.2 属性 2：双账号权限隔离与快照不可破坏不变量

*对于任何* 以操作账号 `box` 运行的桌面、浏览器、终端与 Agent 进程，均无权读写或删除 `/computer-store`（`0700 root:root`），且受限 `sudoers` 仅允许 `apt`/`apt-get`/`dpkg`。

**验证需求：** 需求 1、需求 2、非功能需求 2

### 6.3 属性 3：受管文件集合快照可逆与排除目录保留不变量

*对于任何* 有效快照 $S_1$、在状态变更后创建的快照 $S_2$，执行 `jump(S_1)` 后所有**受管文件集合**与 $S_1$ 的 Manifest 逐文件 SHA-256 一致、被排除目录（如 `node_modules`/`Cache`）原样保留、且 apt 包集合对齐 $S_1$；随后 `jump(S_2)` 可完整恢复 $S_2$；删除 $S_1$ 后 $S_2$ 所引用的 Blob 与 `.deb` 均完好无损。

**验证需求：** 需求 2

### 6.4 属性 4：凭据不出 Host 与全传输同源可达不变量

*对于任何* Client RPC 响应、DOM 状态、帧流请求 URL 或 Agent 工具返回值，均不得包含配对码或 `accessToken`；所有桌面画面与输入均经 DSH 主端口既有 `/api` 精确路由与 RPC 承载，不依赖额外端口。

**验证需求：** 需求 3、需求 6、非功能需求 2

### 6.5 属性 5：可选模块与独立桥接解耦不变量

*对于任何* `cloudComputer` 开关状态，关闭时 Host 注销全部 RPC/Fetch 路由/scoped 原生工具且 Client 移除管理标签与定时器；开启时无论 `subagentBridge.enabled` 或 `modules.peerHost` 是否开启，云电脑桥接与左下角管理入口均可独立正常工作。

**验证需求：** 需求 3、需求 5、需求 6

## 7. 测试策略

### 7.1 单元测试

- **容器守护进程独立测试（`docker/cloud-computer/daemon/test/*.test.ts`，Node 22）**：
  - 配对码限流与协议版本校验、`LockManager` 并发竞争/按类型接管中断/5 分钟 TTL、`SnapshotEngine` 增量去重/SQLite 安全拷贝/`pre-jump` 回滚/排除目录保留/引用计数 GC、`AptTracker` 本地 `.deb` 优先差量回放。
- **插件仓单测（`tests/*.spec.ts`，遵循 `package.json` `pnpm test` 规范）**：
  - `tests/cloud-computer-store.spec.ts`：加密凭据存储、脱敏投影、多机默认路由、删除清理。
  - `tests/cloud-computer-host-feature.spec.ts`：模块启停、`isAllowedSettingsPath` 白名单、`CODINGNS_RPC_ENDPOINTS` 可达、回合结束自动解锁、scoped `tools.register` 注销。
  - `tests/cloud-computer-frame-proxy.spec.ts`：精确路径 `/api/codingns/cloud-computer/frame` 转发、非 owner 403、MJPEG/PNG 模式与无凭据泄露。
  - `tests/cloud-computer-cli-bridge.spec.ts`：独立于 `subagentBridge` 启动、runtime/team token 鉴权、MCP stdio（含 `image` 块）、Command Code Mod、Pi Extension、`claudeAllowedBridgeTools`、以及 `kimi`/`zcode` 调研补齐测试。
  - `tests/peer-host-management-panel-tabs.spec.ts` & `tests/cloud-computer-client-panel.spec.ts`：`account-bar.ts` 在仅 PeerHost / 仅云电脑 / 双开三种组合下的入口显示、面板切换、帧流交互与快照 UI（并回归 `tests/peer-host-account-menu.spec.ts` 与 `tests/peer-host-management.spec.ts`）。

### 7.2 集成与端到端测试

- 模拟容器 HTTP Daemon 与真实 `createCloudComputerFeature()` 全链路联调（配对 -> 帧流 -> 接管 -> 双 Agent 锁竞争 -> 回合结束解锁 -> 快照跳转）。
- 构建真实 `docker/cloud-computer/` 镜像并启动容器，实测双账号权限隔离、桌面/浏览器/终端、快照创建/apt 回放跳转/删除 GC。
- 执行仓库全套校验：`pnpm run typecheck && pnpm run i18n:check && pnpm run version:check && pnpm run capability:check && pnpm test`。

### 7.3 验证映射

| 需求 | 设计章节 | 验证方式 |
| --- | --- | --- |
| `requirements.md` 需求 1 | `design.md` §2.1、§3.1、§3.3.1、§6.2 | 容器守护进程单测 + Docker 镜像构建与双账号隔离实测 |
| `requirements.md` 需求 2 | `design.md` §2.3.3、§3.2.3、§4.2.2、§6.3 | `SnapshotEngine` & `AptTracker` 单测 + 容器实测 |
| `requirements.md` 需求 3 | `design.md` §2.3.1、§3.2.1、§3.3.2、§6.4、§6.5 | `cloud-computer-store.spec.ts` + `cloud-computer-host-feature.spec.ts` |
| `requirements.md` 需求 4 | `design.md` §2.3.2、§3.2.2、§4.2.1、§6.1 | `LockManager` 单测 + Host 回合结束自动解锁集成测试 |
| `requirements.md` 需求 5 | `design.md` §3.3.4、§6.5 | `cloud-computer-cli-bridge.spec.ts` + 原生工具单测 + `kimi`/`zcode` 调研验证 |
| `requirements.md` 需求 6 | `design.md` §2.3.4、§3.1、§3.3.3、§6.4 | `cloud-computer-frame-proxy.spec.ts` + `peer-host-management-panel-tabs.spec.ts` + `cloud-computer-client-panel.spec.ts` |

## 8. 风险与待确认项

### 8.1 风险

- **MJPEG 帧流在极高刷新率下的带宽与 CPU 占用**：默认将帧率限制在 3~5 fps（按需可调 1~10 fps），并在无查看者时停止抓屏编码，避免空耗 CPU。
- **apt 差量回放耗时与偶发依赖冲突**：通过本地 `/computer-store/apt/archives/` 缓存 `.deb` 规避上游旧版本下线和弱网风险；同时把 apt 回放纳入 `.op.lock` 进度反馈，若回放失败则自动利用 `pre-jump` 快照恢复。
- **`kimi` / `zcode` 上游协议不确定性**：本机当前未安装 `kimi`/`zcode` 二进制，任务 4.3 需先核查其真实 CLI 参数或 JSON-RPC 规范，确保不以侵入用户全局配置的方式强行注入。
- **既有 PeerHost 与 Bridge 测试回归风险**：改动 `account-bar.ts`、`peer-host-management-panel.ts`、`injections.ts` 时必须同步回归 `tests/peer-host-account-menu.spec.ts`、`tests/peer-host-management.spec.ts` 与 `tests/subagent-bridge.spec.ts`。

### 8.2 后续演进项（非首期阻塞）

- 后续如需要更高帧率低延迟桌面体验，可在 DSH `webServer` 明确提供主端口 WebSocket upgrade 路由能力后，作为独立增强 Spec 追加可选的 noVNC 传输模式。
- 后续可按需增加预构建多架构 Docker 镜像（`linux/amd64` / `linux/arm64`）发布与宿主机-云电脑二进制文件传输。
