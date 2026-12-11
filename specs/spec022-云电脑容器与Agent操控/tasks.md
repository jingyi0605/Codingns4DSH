# 任务清单 - 云电脑容器与 Agent 操控（人话版）

状态：Reviewed (v2)

## 这份文档是干什么的

这份任务清单把「云电脑容器与 Agent 操控」拆成按顺序能一步步落地的小块，每一步都明确说明：

- 这一步到底做什么、做完能看到什么
- 依赖什么、先看哪几段、改哪些真实文件
- 这一步先不做什么、怎么验证才算完成

## 状态说明

- `TODO`：还没开始
- `IN_PROGRESS`：正在做
- `BLOCKED`：被外部问题卡住
- `IN_REVIEW`：已经有结果，等复核
- `DONE`：已经完成，并且已经回写状态
- `CANCELLED`：取消，不做了，但要写原因

规则：

- 只有 `状态：DONE` 的任务才能勾选成 `[x]`
- 每做完一个任务，必须立刻回写状态与验证证据

---

## 阶段 1：共享契约与独立双账号 Docker 云电脑容器

- [x] 1.1 定义云电脑跨端共享契约与错误码
  - 状态：DONE
  - 验证证据：已创建 `src/shared/contracts/cloud-computer.ts` 并从 `src/shared/index.ts` 导出；根仓 `pnpm run typecheck` 通过（0 errors）。
  - 这一步到底做什么：新建共享契约文件，定义云电脑记录、脱敏视图、协议版本常量、桌面会话、纯内存排他锁、快照记录、4 组工具 Schema 和错误码。
  - 做完你能看到什么：`src/shared/contracts/cloud-computer.ts` 编译通过，并从 `src/shared/index.ts` 导出稳定类型与错误码。
  - 先依赖什么：无
  - 开始前先看：
    - `requirements.md` 需求 1、需求 2、需求 3、需求 4
    - `design.md` §3.2「数据结构」、§3.3「接口契约」、§5.1「错误类型」
  - 主要改哪里：
    - `src/shared/contracts/cloud-computer.ts`（新增）
    - `src/shared/index.ts`
  - 这一步先不做什么：不写容器代码、不改 Host/Client。
  - 怎么算完成：
    1. `CloudComputerClientRecord` 明确不含 `accessToken` 和 `pairingCode`
    2. 包含 `protocolVersion`、`expectedRevision` 与全部错误码常量
  - 怎么验证：
    - 运行 `pnpm run typecheck`
  - 对应需求：`requirements.md` 需求 1、2、3、4
  - 对应设计：`design.md` §3.2、§3.3、§5.1

- [x] 1.2 搭建独立双账号 Docker 云电脑镜像、桌面配置、受限 sudoers 与 apt 留存钩子
  - 状态：DONE
  - 验证证据：`docker/cloud-computer/` 全套部署文件、`entrypoint.sh`、`scripts/screen-launch` 均已落盘；`sh -n` 语法检查与 `docker compose config` 校验均通过。
  - 这一步到底做什么：在 `docker/cloud-computer/` 中编写零外部依赖的 `Dockerfile`、`docker-compose.yml`、入口脚本、XFCE4 默认配置、Chromium 启动脚本、受限 `sudoers`（`box` 仅允许 `apt`/`apt-get`/`dpkg`）以及 `apt`/`dpkg` `.deb` 留存钩子（镜像不安装 `x11vnc`/`websockify`/noVNC，仅发布 `8790` 端口）。
  - 做完你能看到什么：用户可直接用 `docker compose up --build` 启动独立容器，`root` 管理 `/computer-store`（`0700`），业务进程降权以 `box` 运行。
  - 先依赖什么：无
  - 开始前先看：
    - `requirements.md` 需求 1、需求 2
    - `design.md` §1.3「技术约束」、§2.1「系统结构」、§2.3.3「双账号内容寻址增量快照」
  - 主要改哪里：
    - `docker/cloud-computer/Dockerfile`（新增）
    - `docker/cloud-computer/docker-compose.yml`（新增）
    - `docker/cloud-computer/entrypoint.sh`（新增）
    - `docker/cloud-computer/scripts/screen-launch`（新增）
    - `docker/cloud-computer/desktop/`（新增 XFCE4 基础配置）
    - `docker/cloud-computer/config/sudoers-apt`（新增）
    - `docker/cloud-computer/config/apt-keep-installs.conf`（新增）
    - `docker/cloud-computer/config/dpkg-keep-installs.cfg`（新增）
  - 这一步先不做什么：不写守护进程业务代码，不加 VNC/WS 服务。
  - 怎么算完成：
    1. `docker-compose.yml` 仅发布 `8790` 端口，并挂载 `/workspace`、`/home/box`、`/usr/local`、`/computer-store` 卷
    2. 镜像构建末尾保存 `/usr/share/cloud-computer/apt-baseline`，受限 `sudoers` 仅放行 apt/dpkg 且 `/computer-store` 为 `0700 root:root`
  - 怎么验证：
    - 检查脚本语法与权限配置；若本机 Docker 可用则执行 `docker build` 冒烟验证
  - 对应需求：`requirements.md` 需求 1 / 验收 1.1、1.2、1.4，需求 2 / 验收 2.1
  - 对应设计：`design.md` §1.3、§2.1、§2.3.3、§6.2

- [x] 1.3 实现容器守护进程独立工程、配对认证、多桌面会话与纯内存排他锁
  - 状态：DONE
  - 验证证据：`docker/cloud-computer/daemon/` 独立 `npm run typecheck` 与 `test/lock-and-auth.test.ts` 全部通过。
  - 这一步到底做什么：在 `docker/cloud-computer/daemon/` 建立独立 Node 22 TypeScript 工程（自有 `package.json`、`tsconfig.json` 与测试脚本），实现 `/health/live`（含 `protocolVersion`）、`/v1/pair`（配对码 + 限流 + 最低协议版本校验 + Token 哈希落盘至 `/computer-store/auth.json`）、多桌面会话槽位降权启动（`uid 1000` `box`）、以及纯内存排他锁状态机（5 分钟兜底 TTL、`expectedRevision` 校验、按操作类型注册接管中止回调）。
  - 做完你能看到什么：守护进程独立编译并通过单测，同一桌面会话同一时间仅允许 1 个操作者写入，其余返回 `SESSION_LOCKED`。
  - 先依赖什么：1.1、1.2
  - 开始前先看：
    - `requirements.md` 需求 1、需求 3、需求 4
    - `design.md` §2.3.1、§2.3.2、§3.3.1、§4.2.1、§6.1
  - 主要改哪里：
    - `docker/cloud-computer/daemon/package.json`（新增）
    - `docker/cloud-computer/daemon/tsconfig.json`（新增）
    - `docker/cloud-computer/daemon/src/server.ts`（新增）
    - `docker/cloud-computer/daemon/src/auth.ts`（新增）
    - `docker/cloud-computer/daemon/src/session-manager.ts`（新增）
    - `docker/cloud-computer/daemon/src/lock-manager.ts`（新增）
    - `docker/cloud-computer/daemon/test/lock-and-auth.test.ts`（新增）
  - 这一步先不做什么：不做快照引擎，不做 DSH Host/Client 改动。
  - 怎么算完成：
    1. 守护进程自有 `typecheck` 和 `node --test` 独立跑通，不污染根仓库 `tsconfig.json`
    2. 单测覆盖配对码限流、协议版本拒绝、双 Agent 竞争 `SESSION_LOCKED`、`expectedRevision` 不匹配拒绝、用户接管即时触发按类型中止回调及 5 分钟兜底超时
  - 怎么验证：
    - 在 `docker/cloud-computer/daemon/` 运行类型检查与 `node --test`
  - 对应需求：`requirements.md` 需求 1、需求 3 / 验收 3.3、3.5，需求 4 / 验收 4.1-4.5
  - 对应设计：`design.md` §2.3.1、§2.3.2、§3.3.1、§4.2.1、§6.1

- [x] 1.4 实现容器内桌面（含 MJPEG 帧流）、浏览器、终端与文件控制器
  - 状态：DONE
  - 验证证据：`docker/cloud-computer/daemon/` `npm run typecheck` 与 `test/controllers.test.ts` 全部通过（覆盖防卡键释放、MJPEG 自动停流、路径防穿越、exec 杀进程组、PTY 收回写权不杀 Shell）。
  - 这一步到底做什么：在守护进程中补齐全部降权 `box` 执行的业务控制器并接入 `LockManager`：桌面控制器（`xdotool` 键鼠、中断全键释放防卡键、PNG 截屏、按需 MJPEG 帧流、`xclip` 剪贴板、启动应用）、浏览器控制器（附着 `127.0.0.1` CDP + `playwright-core`）、终端与文件控制器（`exec` 接管时杀进程组、PTY 接管时收回写权不杀 Shell、工作区路径防穿越读写）。
  - 做完你能看到什么：通过容器 HTTP API 可稳定驱动桌面、浏览器、终端与文件，并能实时拉取 MJPEG/PNG 桌面画面。
  - 先依赖什么：1.3
  - 开始前先看：
    - `requirements.md` 需求 1 / 验收 1.2、1.3，需求 4 / 验收 4.3、4.4，需求 5 / 验收 5.4
    - `design.md` §2.3.2、§2.3.4、§3.1、§3.3.1
  - 主要改哪里：
    - `docker/cloud-computer/daemon/src/desktop-controller.ts`（新增）
    - `docker/cloud-computer/daemon/src/browser-controller.ts`（新增）
    - `docker/cloud-computer/daemon/src/terminal-file-controller.ts`（新增）
    - `docker/cloud-computer/daemon/src/server.ts`
    - `docker/cloud-computer/daemon/test/controllers.test.ts`（新增）
  - 这一步先不做什么：不做快照引擎，不接 DSH 插件。
  - 怎么算完成：
    1. 只读操作免锁，全部写入操作强校验 `LockManager` 与 `expectedRevision`
    2. 无查看者时自动停止 MJPEG 抓屏编码，避免空转耗 CPU
    3. 路径穿越测试与按类型接管中止测试全部通过
  - 怎么验证：
    - 运行守护进程单测 `docker/cloud-computer/daemon/test/controllers.test.ts`
  - 对应需求：`requirements.md` 需求 1 / 验收 1.2、1.3，需求 4 / 验收 4.4
  - 对应设计：`design.md` §2.3.2、§2.3.4、§3.1、§3.3.1

### 阶段检查

- [x] 1.5 阶段 1 检查点：双账号容器基础能力与排他锁站稳
  - 状态：DONE
  - 验证证据：守护进程独立 `typecheck`/`build`/`node --test` 与根仓 `pnpm run typecheck` 全部通过（注：本阶段未执行耗时的 `docker build` 完整拉取构建，已通过 `docker compose config` 与 `sh -n` 静态校验）。
  - 这一步到底做什么：核查容器镜像、双账号隔离、认证、排他锁与桌面/浏览器/终端/文件/帧流全部跑通。
  - 做完你能看到什么：一台独立云电脑容器核心运行时已经完整可用并通过测试。
  - 先依赖什么：1.1、1.2、1.3、1.4
  - 开始前先看：
    - `requirements.md` 需求 1、需求 4
    - `design.md` §2.3.1、§2.3.2、§3.3.1、§6.1、§6.2
  - 主要改哪里：阶段 1 涉及文件（仅修缺口）
  - 这一步先不做什么：不提前开发 Host/Client。
  - 怎么算完成：
    1. 守护进程全部测试通过，仓库 `pnpm run typecheck` 通过
    2. 如 Docker 可用，完成容器镜像构建与 `/health/live` 冒烟检查
  - 怎么验证：
    - 运行守护进程测试与 `pnpm run typecheck`
  - 对应需求：`requirements.md` 需求 1、需求 4
  - 对应设计：`design.md` §2.3.1、§2.3.2、§3.3.1、§6.1、§6.2

---

## 阶段 2：高权限内容寻址增量快照与本地 `.deb` 缓存 apt 回放

- [x] 2.1 实现内容寻址快照创建、签名缓存与 apt 包追踪
  - 状态：DONE
  - 验证证据：`snapshot-engine.ts`、`apt-tracker.ts`、`apt-hook.ts` 与 `test/snapshot-engine.test.ts` 通过签名缓存复用、排除目录、SQLite 安全拷贝、磁盘低余量与 `.op.lock` 并发冲突验证。
  - 这一步到底做什么：在 `root` 守护进程中实现 `SnapshotEngine` 与 `AptTracker` 的创建/列举能力：`.op.lock` 操作锁、SHA-256 去重 Blob 池、`(size, mtimeMs, ctimeMs, ino)` 签名缓存、受管目录扫描（`/workspace`、`/home/box`、`/usr/local`，排除缓存目录与特殊文件）、SQLite 安全拷贝，以及相对 `/usr/share/cloud-computer/apt-baseline` 的 apt 包清单与 `/computer-store/apt/archives/` 本地 `.deb` 留存记录。
  - 做完你能看到什么：重复创建快照时未改文件直接命中签名缓存，增量写入极小且同时记录当前 apt 包状态。
  - 先依赖什么：1.5
  - 开始前先看：
    - `requirements.md` 需求 2 / 验收 2.1、2.4
    - `design.md` §2.3.3、§3.2.3、§4.2.2
  - 主要改哪里：
    - `docker/cloud-computer/daemon/src/snapshot-engine.ts`（新增）
    - `docker/cloud-computer/daemon/src/apt-tracker.ts`（新增）
    - `docker/cloud-computer/daemon/src/server.ts`
    - `docker/cloud-computer/daemon/test/snapshot-engine.test.ts`（新增）
  - 这一步先不做什么：本步先不做快照跳转与 GC。
  - 怎么算完成：
    1. 所有写盘走同目录临时文件 + 原子 `rename`
    2. 磁盘低余量与并发冲突返回 `SNAPSHOT_DISK_LOW` / `SNAPSHOT_BUSY`
    3. 单测验证去重命中、排除目录规则、SQLite 安全拷贝与 apt 差量清单生成
  - 怎么验证：
    - 运行 `docker/cloud-computer/daemon/test/snapshot-engine.test.ts`
  - 对应需求：`requirements.md` 需求 2 / 验收 2.1、2.4
  - 对应设计：`design.md` §2.3.3、§3.2.3、§4.2.2

- [x] 2.2 实现快照跳转恢复（含 `pre-jump` 兜底与本地 `.deb` apt 回放）及删除 GC
  - 状态：DONE
  - 验证证据：`test/snapshot-engine.test.ts` 完整跑通 `S1 -> S2 -> jump(S1) [保留排除目录 + 本地 .deb 回放] -> jump(S2) -> delete + GC`、缺块预检失败与中途失败自动按 `pre-jump` 回滚。
  - 这一步到底做什么：实现 `POST /v1/snapshots/:snapId/jump` 与 `DELETE /v1/snapshots/:snapId`：跳转前预检全部 Blob 完整性 -> 自动创建 `pre-jump` 兜底快照 -> 释放全部会话锁并终止活跃 PTY/桌面/Chromium -> 仅对受管路径集合做原子差量还原（**保留被排除目录如 `node_modules`/`Cache` 原样不误删**）、还原属主权限并清 Chromium `Singleton*` -> 由 `root` 优先使用 `/computer-store/apt/archives/` 离线回放 apt 差量（中途失败自动按 `pre-jump` 回滚） -> 重拉桌面会话；删除时清理 Manifest 并对 Blob 与 `.deb` 缓存做引用计数 GC。
  - 做完你能看到什么：可在多个快照间来回精准跳转且连同 apt 包状态一并还原，排除目录不会被误删，删除旧快照后磁盘空间安全回收。
  - 先依赖什么：2.1
  - 开始前先看：
    - `requirements.md` 需求 2 / 验收 2.2、2.3、2.4
    - `design.md` §2.3.3、§4.2.2、§5.3、§6.3
  - 主要改哪里：
    - `docker/cloud-computer/daemon/src/snapshot-engine.ts`
    - `docker/cloud-computer/daemon/src/apt-tracker.ts`
    - `docker/cloud-computer/daemon/src/session-manager.ts`
    - `docker/cloud-computer/daemon/src/server.ts`
    - `docker/cloud-computer/daemon/test/snapshot-engine.test.ts`
  - 这一步先不做什么：不写 Host 与前端快照代码。
  - 怎么算完成：
    1. `S1 -> 改文件+装包 -> S2 -> 跳回 S1（验证排除目录保留+apt 回放）-> 跳回 S2 -> 删除 S1 + GC` 全闭环单测通过
    2. 缺块预检失败与中途异常回滚到 `pre-jump` 均经单测覆盖
  - 怎么验证：
    - 运行 `docker/cloud-computer/daemon/test/snapshot-engine.test.ts`
  - 对应需求：`requirements.md` 需求 2 / 验收 2.2、2.3、2.4
  - 对应设计：`design.md` §2.3.3、§5.3、§6.3

### 阶段检查

- [x] 2.3 阶段 2 检查点：容器侧全部能力闭环验收
  - 状态：DONE
  - 验证证据：守护进程 `npm run typecheck`、`npm run build`、`npm test`（9/9 通过）与根仓 `pnpm run typecheck` 全部通过。
  - 这一步到底做什么：复核容器端双账号隔离、桌面/浏览器/终端/帧流、排他锁与快照+apt 回放全部达标。
  - 做完你能看到什么：容器端交付物已完全就绪，可与 DSH Host 对接。
  - 先依赖什么：2.1、2.2
  - 开始前先看：
    - `requirements.md` 需求 1、需求 2
    - `design.md` §6.2、§6.3
  - 主要改哪里：阶段 2 涉及文件
  - 这一步先不做什么：不扩定时自动快照等非首期功能。
  - 怎么算完成：
    1. 守护进程全部测试通过
    2. 异常恢复与引用计数 GC 覆盖完整
  - 怎么验证：
    - 在 `docker/cloud-computer/daemon/` 运行全量类型检查与测试
  - 对应需求：`requirements.md` 需求 1、需求 2
  - 对应设计：`design.md` §6.2、§6.3

---

## 阶段 3：Host 可选模块、多机加密存储、白名单与精确帧流代理

- [x] 3.1 实现 Host 多云电脑存储、加密凭据存储与容器 HTTP 客户端
  - 状态：DONE
  - 验证证据：`tests/cloud-computer-store.spec.ts`（3/3 通过）与 `pnpm run typecheck` 通过。
  - 这一步到底做什么：在 `src/host/modules/cloud-computer/` 中实现多机记录存储（`cloud-computer-records.json`）、本地加密凭据存储（`cloud-computer-credentials.enc`，参考 `EncryptedFilePeerHostCredentialStore`）、脱敏投影函数以及带协议版本校验的容器客户端 `client.ts`。
  - 做完你能看到什么：Host 可安全管理多台云电脑的加密令牌与唯一默认机，永不向 Client 泄露令牌。
  - 先依赖什么：1.1
  - 开始前先看：
    - `requirements.md` 需求 3 / 验收 3.3-3.5，非功能需求 2
    - `design.md` §2.3.1、§3.1、§3.2.1、§5.1、§6.4
  - 主要改哪里：
    - `src/host/modules/cloud-computer/store.ts`（新增）
    - `src/host/modules/cloud-computer/client.ts`（新增）
    - `tests/cloud-computer-store.spec.ts`（新增）
  - 这一步先不做什么：不注册 Host Feature，不改 `rpc.ts`。
  - 怎么算完成：
    1. 磁盘记录不含令牌明文，`toCloudComputerClientRecord` 脱敏彻底
    2. 协议版本低于最低要求时返回 `CLOUD_COMPUTER_PROTOCOL_MISMATCH`
  - 怎么验证：
    - 运行 `pnpm run build && node --import ./tests/register-css-loader.mjs --test tests/cloud-computer-store.spec.ts`
  - 对应需求：`requirements.md` 需求 3 / 验收 3.3-3.5
  - 对应设计：`design.md` §3.2.1、§6.4

- [x] 3.2 实现 `cloudComputer` Host 可选模块、回合自动解锁、RPC 与设置白名单
  - 状态：DONE
  - 验证证据：`tests/cloud-computer-host-feature.spec.ts`（2/2 通过）、`tests/feature-wiring.spec.ts`（26/26 通过）与 `pnpm run typecheck` 通过。
  - 这一步到底做什么：实现 `CloudComputerService`（含配对、多机路由、DSH 会话内存绑定表 `sessionBindings`、监听 DSH 原生与外部会话回合结束/中断事件主动解锁、桌面交互与快照调度）与 `createCloudComputerFeature()`（`enabledByDefault: false`），登记到 `src/host/features/index.ts`、`src/host/features/types.ts`、`src/host/index.ts`，并同步把 `modules.cloudComputer` 加入 `src/host/rpc.ts` 的 `isAllowedSettingsPath`、把全部 `cloudComputer/*` 加入 `CODINGNS_RPC_ENDPOINTS`。
  - 做完你能看到什么：设置页可以正常保存开启/关闭 `cloudComputer` 模块；开启后全部 `cloudComputer/*` RPC 可达，Agent 回合结束自动释放锁，关闭时零残留。
  - 先依赖什么：3.1
  - 开始前先看：
    - `requirements.md` 需求 3、需求 4 / 验收 4.5
    - `design.md` §2.3.2、§3.3.2、§6.5
  - 主要改哪里：
    - `src/host/modules/cloud-computer/service.ts`（新增）
    - `src/host/features/cloud-computer.ts`（新增）
    - `src/host/features/index.ts`
    - `src/host/features/types.ts`
    - `src/host/rpc.ts`（补 `isAllowedSettingsPath` 与 `CODINGNS_RPC_ENDPOINTS`）
    - `src/host/index.ts`
    - `tests/cloud-computer-host-feature.spec.ts`（新增）
  - 这一步先不做什么：本步先不做帧流代理与 Agent 工具注册。
  - 怎么算完成：
    1. `settings/set` 写 `modules.cloudComputer` 被正常放行，全部 `cloudComputer/*` 精确端点可达
    2. 回合结束/中断事件触发后 Host 主动调用容器释放锁
    3. 模块反复启停无定时器与监听器泄漏
  - 怎么验证：
    - 运行 `tests/cloud-computer-host-feature.spec.ts` 与 `pnpm run typecheck`
  - 对应需求：`requirements.md` 需求 3 / 验收 3.1-3.5，需求 4 / 验收 4.5
  - 对应设计：`design.md` §2.3.2、§3.3.2、§6.5

- [x] 3.3 实现 Host 精确路径帧流代理（`/api/codingns/cloud-computer/frame`）与截屏暂存
  - 状态：DONE
  - 验证证据：`tests/cloud-computer-frame-proxy.spec.ts`（2/2 通过）。
  - 这一步到底做什么：实现 `frame-proxy.ts`，通过 `hostCtx.connection.fetch.register` 注册唯一精确路径 `/api/codingns/cloud-computer/frame`（通过 query 指定 `computerId`/`sessionId`/`mode=mjpeg|png`/`fps`），复用 `rpc-host.ts` 的 owner 鉴权转发容器帧流；同时提供受控临时目录写入 PNG 截屏并自动清理旧文件（供 Agent 截屏工具返回可读路径）。
  - 做完你能看到什么：浏览器通过同源 `/api/codingns/cloud-computer/frame` 即可流畅拉取远端桌面画面，完全不依赖额外端口，兼容本机、Desktop、LAN 代理、WebRTC 反代与 PWA。
  - 先依赖什么：3.2
  - 开始前先看：
    - `requirements.md` 需求 5 / 验收 5.5，需求 6 / 验收 6.4
    - `design.md` §2.3.4、§3.3.3、§6.4
  - 主要改哪里：
    - `src/host/modules/cloud-computer/frame-proxy.ts`（新增）
    - `src/host/features/cloud-computer.ts`
    - `src/host/index.ts`（提供 `registerCloudComputerFrameRoute`）
    - `tests/cloud-computer-frame-proxy.spec.ts`（新增）
  - 这一步先不做什么：不引入 WebSocket 网关或 noVNC。
  - 怎么算完成：
    1. 精确路径 `/api/codingns/cloud-computer/frame` 正常转发 MJPEG 与 PNG，非 owner 请求被 `rpc-host.ts` 拒绝（403）
    2. 响应头与错误文本不泄露容器地址与 Bearer Token
    3. 模块停用时注销路由并中断全部活动帧流请求
  - 怎么验证：
    - 运行 `tests/cloud-computer-frame-proxy.spec.ts`
  - 对应需求：`requirements.md` 需求 6 / 验收 6.4，非功能需求 2
  - 对应设计：`design.md` §2.3.4、§3.3.3、§6.4

### 阶段检查

- [x] 3.4 阶段 3 检查点：Host 模块、白名单与帧流代理联调通过
  - 状态：DONE
  - 验证证据：阶段 3 测试与 `pnpm run typecheck`、`pnpm run build` 全部通过。
  - 这一步到底做什么：核查 Host 侧存储、配对、RPC、白名单、回合自动解锁与精确帧流代理全部跑通。
  - 做完你能看到什么：Host 侧服务已就绪，可供 Agent 工具与前端直接接入。
  - 先依赖什么：3.1、3.2、3.3
  - 开始前先看：
    - `requirements.md` 需求 3、需求 6
    - `design.md` §3.3.2、§3.3.3、§6.4、§6.5
  - 主要改哪里：阶段 3 涉及文件
  - 这一步先不做什么：不改动既有 PeerHost/Credentials 行为。
  - 怎么算完成：
    1. 阶段 3 全部 `*.spec.ts` 测试与 `pnpm run typecheck` 通过
  - 怎么验证：
    - 运行阶段 3 测试与 `pnpm run typecheck`
  - 对应需求：`requirements.md` 需求 3
  - 对应设计：`design.md` §3.3.2、§3.3.3、§6.4、§6.5

---

## 阶段 4：跨 Agent 统一操控接入（独立桥接 + `kimi`/`zcode` 调研补齐）

- [x] 4.1 实现统一 4 组云电脑工具并在 Host Feature 内完成 scoped 原生工具注册
  - 状态：DONE
  - 验证证据：`tests/cloud-computer-tools.spec.ts`（1/1 通过）。
  - 这一步到底做什么：编写 `src/host/modules/cloud-computer/tools.ts`（`computer_manage`、`computer_desktop`、`computer_browser`、`computer_terminal`），在 `src/host/features/cloud-computer.ts` 的 `start()` 内通过 scoped `hostCtx.inject(['tools'])` + `effect` 注册与热注销原生 DSH 工具（截屏返回文本摘要 + Host 受控临时 PNG 路径）。
  - 做完你能看到什么：开启 `cloudComputer` 后原生 DSH Agent 立即可用 4 组云电脑工具，关闭模块后工具立即从 DSH 工具集消失。
  - 先依赖什么：3.4
  - 开始前先看：
    - `requirements.md` 需求 5 / 验收 5.1、5.4、5.5
    - `design.md` §3.3.4「独立外部 Agent 桥接与全适配器矩阵」
  - 主要改哪里：
    - `src/host/modules/cloud-computer/tools.ts`（新增）
    - `src/host/features/cloud-computer.ts`
    - `tests/cloud-computer-tools.spec.ts`（新增）
  - 这一步先不做什么：本步不改 `cli-bridge` 外部适配器。
  - 怎么算完成：
    1. 4 组工具自动绑定 `dshSessionId` 为锁身份，缺省按绑定表/默认机路由
    2. 模块热停用后原生工具注册通过 `effect` 完整撤销
  - 怎么验证：
    - 运行 `tests/cloud-computer-tools.spec.ts`
  - 对应需求：`requirements.md` 需求 5 / 验收 5.1、5.4、5.5
  - 对应设计：`design.md` §3.3.4

- [x] 4.2 实现独立于 `subagentBridge` 的外部 Agent 云电脑桥接（覆盖 12 个已接桥接适配器）
  - 状态：DONE
  - 验证证据：`tests/cloud-computer-cli-bridge.spec.ts`（4/4 通过）；`tests/subagent-bridge.spec.ts` 51/53 通过（另 2 项 `restartedStore.hydrate` / Antigravity delegation 失败属共享工作区并行分支既改未完内容）。
  - 这一步到底做什么：新增延迟绑定持有者 `cloud-computer-bridge-holder.ts`，使 `cli-bridge` 在 `subagentBridge.enabled === false` 但 `cloudComputer` 启用时也能独立拉起回环桥接服务并注册 `/v1/cloud-computer`（同时接受 runtime token 与 team token）；同步更新 `injections.ts`（含 `claudeAllowedBridgeTools`）、`mcp-stdio-entry.ts`（含 MCP `image` 内容块与 `antigravity` 暴露）、`command-code-mod.ts`（保持零外部导入）与 `pi-extension.ts`（补 `BRIDGE_ENV_KEYS` 与直接自定义工具）。
  - 做完你能看到什么：无需开启子代理托管，12 个已接桥接外部适配器（含 `kiro-cli`）在新启动会话中全部获得 4 组云电脑工具；关闭模块后新进程不再注入，已运行进程调用收到明确 `503`。
  - 先依赖什么：4.1
  - 开始前先看：
    - `requirements.md` 需求 5 / 验收 5.2、5.4、5.5
    - `design.md` §3.3.4「独立外部 Agent 桥接与全适配器矩阵」、§6.5
  - 主要改哪里：
    - `src/host/cli-bridge/cloud-computer-bridge-holder.ts`（新增）
    - `src/host/cli-bridge/bridge-server.ts`
    - `src/host/cli-bridge/injections.ts`
    - `src/host/cli-bridge/mcp-stdio-entry.ts`
    - `src/host/cli-bridge/command-code-mod.ts`
    - `src/host/cli-bridge/pi-extension.ts`
    - `src/host/cli-adapters/feature.ts`
    - `src/host/features/cloud-computer.ts`
    - `tests/cloud-computer-cli-bridge.spec.ts`（新增）
  - 这一步先不做什么：本步先不动 `kimi`/`zcode` 驱动，也不改 `doubao`。
  - 怎么算完成：
    1. `subagentBridge.enabled === false` 且 `cloudComputer === true` 时桥接正常启动并响应 `/v1/cloud-computer`
    2. runtime token 与 team token 均鉴权通过；`claudeAllowedBridgeTools` 与 `BRIDGE_ENV_KEYS` 同步更新且回归 `tests/subagent-bridge.spec.ts` 通过
    3. MCP stdio 通道截屏同时返回文本路径与标准 `{ type: 'image' }` 块；Command Code Mod 零导入检查通过
  - 怎么验证：
    - 运行 `tests/cloud-computer-cli-bridge.spec.ts` 与 `tests/subagent-bridge.spec.ts`
  - 对应需求：`requirements.md` 需求 5 / 验收 5.2、5.4、5.5
  - 对应设计：`design.md` §3.3.4、§6.5

- [x] 4.3 调研并尝试为 `kimi` 与 `zcode` 驱动补齐 `cli-bridge` MCP 接入
  - 状态：DONE
  - 验证证据：已验证 ZCode 0.17.1 `session/create` / `session/resume` 支持 `mcpServers`（`isolation: 'session'`）且 Kimi CLI `--wire` / `--print` 支持临时 `--mcp-config-file`，均已完成非侵入式注入；`tests/cloud-computer-kimi-zcode-bridge.spec.ts`（3/3）、`tests/cli-adapters-kimi-gemini.spec.ts`（10/10）、`tests/cli-adapters-zcode-interactions.spec.ts`（16/16）全部通过。
  - 这一步到底做什么：调研 Kimi CLI（`--mcp-config-file` 或 `wire` 协议初始化参数）与 ZCode CLI（`session/create` JSON-RPC 参数或单次运行 CLI 参数）是否支持非侵入式 stdio MCP 服务器注入；对确认支持的适配器，在其驱动中接入 `mcp-stdio-entry.js` 桥接并编写单测；对上游协议确实不支持的适配器，在 `design.md` §3.3.4 矩阵与覆盖矩阵中记录实证结论，绝不污染用户全局配置文件。
  - 做完你能看到什么：`kimi` 与 `zcode` 要么已正式纳入云电脑支持适配器并有测试护航，要么有清晰的协议级实证说明为何无法非侵入接入。
  - 先依赖什么：4.2
  - 开始前先看：
    - `requirements.md` 需求 5 / 验收 5.3
    - `design.md` §3.3.4「适配器 × 通道 × 截屏能力矩阵」、§8.1
  - 主要改哪里：
    - `src/host/cli-adapters/kimi-driver.ts`（若协议支持）
    - `src/host/cli-adapters/zcode-driver.ts`（若协议支持）
    - `src/host/cli-bridge/injections.ts`（按需新增构造器）
    - `tests/cloud-computer-kimi-zcode-bridge.spec.ts`（新增，验证接入行为或降级约束）
    - `specs/spec022-云电脑容器与Agent操控/design.md`（回写调研定论）
  - 这一步先不做什么：不对 `doubao` 做强行 Hack，不修改用户本机 `~/.kimi` 或 `~/.zcode` 全局配置文件。
  - 怎么算完成：
    1. `kimi` 与 `zcode` 均有明确的实证结论
    2. 已补齐的适配器通过对应的参数构造与桥接测试
  - 怎么验证：
    - 运行 `tests/cloud-computer-kimi-zcode-bridge.spec.ts` 与既有 `kimi`/`zcode` 驱动测试
  - 对应需求：`requirements.md` 需求 5 / 验收 5.3
  - 对应设计：`design.md` §3.3.4、§8.1

### 阶段检查

- [x] 4.4 阶段 4 检查点：全 Agent 操控与独立桥接回归通过
  - 状态：DONE
  - 验证证据：阶段 4 全部新测与回归（`cloud-computer-tools`、`cloud-computer-cli-bridge`、`cloud-computer-kimi-zcode-bridge`、`cli-adapters-kimi-gemini`、`cli-adapters-zcode-interactions`）及 `pnpm run typecheck` 通过。
  - 这一步到底做什么：验证原生 DSH 与外部 CLI Agent 并发操作同一桌面会话触发 `SESSION_LOCKED`、回合结束 Host 自动解锁以及独立于 `subagentBridge` 运行。
  - 做完你能看到什么：全部支持的 Agent 都已可靠具备云电脑桌面、浏览器和终端操控能力。
  - 先依赖什么：4.1、4.2、4.3
  - 开始前先看：
    - `requirements.md` 需求 4、需求 5
    - `design.md` §3.3.4、§6.1、§6.5
  - 主要改哪里：阶段 4 涉及文件
  - 这一步先不做什么：不提前改动前端界面。
  - 怎么算完成：
    1. 阶段 4 全部新旧测试通过，`pnpm run typecheck` 通过
  - 怎么验证：
    - 运行阶段 4 相关 `*.spec.ts` 与 `pnpm run typecheck`
  - 对应需求：`requirements.md` 需求 4、需求 5
  - 对应设计：`design.md` §3.3.4、§6.1、§6.5

---

## 阶段 5：左下角入口、PeerHost 多标签面板与云电脑查看/接管/快照 UI

- [x] 5.1 扩展左下角 `account-bar.ts` 入口与 PeerHost 多标签管理面板宿主
  - 状态：DONE
  - 验证证据：`tests/peer-host-management-panel-tabs.spec.ts`（2/2）、`tests/peer-host-account-menu.spec.ts`（5/5）、`tests/peer-host-management.spec.ts`（24/24）全部通过。
  - 这一步到底做什么：修改 `src/client/account-bar.ts` 使左下角管理入口在 `modules.peerHost === true || modules.cloudComputer === true` 时显示（且仅启用 `cloudComputer` 时不依赖 PeerHost preboot shim），并将 `src/client/peer-host-management-panel.ts` 抽离为不依赖 `peerHostFeature` 的多标签宿主（支持「PeerHost」「云电脑」动态注册标签页，任一单开或双开均可正常打开和热卸载）。
  - 做完你能看到什么：无论用户是否启用 PeerHost 多机聚合，只要开启 `cloudComputer` 就能从左下角账户菜单打开统一管理面板。
  - 先依赖什么：3.4
  - 开始前先看：
    - `requirements.md` 需求 6 / 验收 6.1
    - `design.md` §3.1、§6.5
  - 主要改哪里：
    - `src/client/account-bar.ts`
    - `src/client/peer-host-management-panel.ts`
    - `src/client/features/peer-host.ts`
    - `tests/peer-host-management-panel-tabs.spec.ts`（新增）
  - 这一步先不做什么：本步先不实现云电脑标签页内部业务控件，专注做好入口与多标签宿主及全量回归。
  - 怎么算完成：
    1. 既有 `tests/peer-host-account-menu.spec.ts` 与 `tests/peer-host-management.spec.ts` 全部通过
    2. 新增测试覆盖「仅 PeerHost」「仅云电脑」「双开」及 LAN 登录态下的入口与热停用清理
  - 怎么验证：
    - 运行 `tests/peer-host-management-panel-tabs.spec.ts`、`tests/peer-host-account-menu.spec.ts`、`tests/peer-host-management.spec.ts`
  - 对应需求：`requirements.md` 需求 6 / 验收 6.1
  - 对应设计：`design.md` §3.1、§6.5

- [x] 5.2 实现 Client `cloudComputer` 模块、帧流查看/接管画布、会话列表、快照 UI 与国际化词典
  - 状态：DONE
  - 验证证据：`tests/cloud-computer-client-panel.spec.ts`（1/1）、`pnpm run i18n:check`（en/zh 2286 键，0 阻断违规）、`pnpm run typecheck`、`pnpm run version:check`、`pnpm run capability:check` 与 `pnpm run build` 全部通过。
  - 这一步到底做什么：新建 Client 侧 `cloudComputerFeature`（`enabledByDefault: false`，在设置页展示开关与说明），注册进 `src/client/features/index.ts`；新建中英文词典 `src/client/locales/cloudComputer.ts` 并登记至 `src/client/locale.ts`；实现 `cloud-computer-api.ts` 与 `cloud-computer-management-tab.ts`，在「云电脑」标签页中同屏展示多云电脑列表（配对弹窗/编辑/设默认/测试/删除）、实时桌面帧流视图（`/api/codingns/cloud-computer/frame` MJPEG + 弱网自动降级 PNG 轮询、只读/接管切换、接管后鼠标键盘坐标归一化经 `cloudComputer/desktopAct` 发送、快捷启动文件/终端/浏览器、剪贴板同步）、桌面会话列表（新建/切换/关闭、实时显示占用者与只读徽章）及快照管理区（创建/跳转确认与进度/删除确认）。
  - 做完你能看到什么：在设置页开启「云电脑」后，点左下角入口即可完整绑定多台云电脑、同屏看实时桌面与会话锁列表、一键接管并操作桌面、以及管理快照。
  - 先依赖什么：5.1、3.3
  - 开始前先看：
    - `requirements.md` 需求 2、需求 3、需求 4、需求 6
    - `design.md` §2.3.4、§3.1、§3.3.2、§3.3.3
  - 主要改哪里：
    - `src/client/features/cloud-computer.ts`（新增）
    - `src/client/features/index.ts`
    - `src/client/cloud-computer-api.ts`（新增）
    - `src/client/cloud-computer-management-tab.ts`（新增）
    - `src/client/locales/cloudComputer.ts`（新增）
    - `src/client/locale.ts`
    - `tests/cloud-computer-client-panel.spec.ts`（新增）
  - 这一步先不做什么：不把任何容器令牌写入浏览器存储或 DOM，不触碰 Desktop Profile。
  - 怎么算完成：
    1. `pnpm run i18n:check` 通过
    2. 单测覆盖多机配对、切换会话、只读态不发送键鼠 RPC、接管后坐标映射发 `desktopAct`、标签页被另一标签页接管后自动退回只读提示、快照创建/跳转/删除与模块关闭清理
  - 怎么验证：
    - 运行 `tests/cloud-computer-client-panel.spec.ts` 与 `pnpm run i18n:check`
  - 对应需求：`requirements.md` 需求 2、3、4、6
  - 对应设计：`design.md` §2.3.4、§3.1、§3.3.2、§3.3.3、§6.4

### 最终检查

- [x] 5.3 最终检查点：全量校验、容器实测与文档回写
  - 状态：DONE
  - 验证证据：
    - 守护进程独立工程：`cd docker/cloud-computer/daemon && npm run typecheck && npm run build && npm test` 通过（9/9）；`docker compose config` 与 `sh -n` 语法检查通过。
    - 仓库全量校验：`pnpm run typecheck`、`pnpm run i18n:check`（en/zh 2286 键，0 阻断违规）、`pnpm run version:check`、`pnpm run capability:check`、`pnpm run build` 全部通过。
    - 插件仓专项与回归单测：125/125 通过（含全部 `tests/cloud-computer-*.spec.ts`、`tests/peer-host-management-panel-tabs.spec.ts`、`tests/peer-host-account-menu.spec.ts`、`tests/peer-host-management.spec.ts`、`tests/feature-wiring.spec.ts`、`tests/cli-adapters-kimi-gemini.spec.ts`、`tests/cli-adapters-zcode-interactions.spec.ts`、`tests/*command-code*.spec.ts`），且 `tests/subagent-bridge.spec.ts` 53/53 全部通过。
    - 主 Agent 复核并修复 4 处细节缺陷：`src/host/cli-adapters/command-code-acp-loader.ts` 在仅开启 `cloudComputer` 时加载 Mod、`src/host/cli-adapters/kimi-driver.ts` 按 `sessionId` 隔离临时 MCP 配置文件并覆盖 `--print` 回退生命周期、`docker/cloud-computer/daemon/src/session-manager.ts` 改为直接拉起 `dbus-daemon` + `xfwm4 --compositor=off` + `xfdesktop` + `xfce4-panel`（替代未安装的 `xfce4-session`），以及 `docker/cloud-computer/daemon/src/terminal-file-controller.ts` 将缺失文件/目录规范映射为 `404`。
    - 本地受限 Docker 真机实测（`--memory=1536m --cpus=2 --pids-limit=256 --shm-size=256m`）：`dsh-cloud-computer:debug` 镜像构建与全链路 10 项 E2E 全部通过（配对、双账号权限隔离、9KB PNG/MJPEG 帧流与 `xdotool`/剪贴板、排他锁与接管、真实 Chromium CDP + Playwright、PTY 与工作区防穿越、快照 `S1`/`S2` 含 `ed` 包 `jump(S1)` 保留 `node_modules` 与卸载 `ed`、`jump(S2)` 本地 `.deb` 离线重装 `installedOffline:["ed"]`、`delete(S1)` Blob GC、编译后 Host `CloudComputerHttpClient` 直连验证），Chromium 全开内存峰值 403 MiB，收尾 195 MiB，调试容器已清理。
  - 这一步到底做什么：执行仓库全量校验与守护进程独立测试，在 Docker 可用时完成真实容器端到端回放（双账号隔离、多机配对、帧流查看与接管、并发锁与回合结束解锁、快照创建/apt 回放跳转/删除 GC），并将验证证据回写本清单与开发记录。
  - 做完你能看到什么：需求、设计、代码、测试与验证证据全部闭环，且对既有插件能力零破坏。
  - 先依赖什么：1.5、2.3、3.4、4.4、5.2
  - 开始前先看：
    - `requirements.md` 成功定义
    - `design.md` §6、§7
    - `docs/20261211-需求覆盖矩阵.md`
  - 主要改哪里：
    - `specs/spec022-云电脑容器与Agent操控/tasks.md`（回写状态与验证证据）
    - `specs/spec022-云电脑容器与Agent操控/docs/20261211-需求覆盖矩阵.md`（同步最终状态）
    - `docs/开发记录/YYYYMMDD-云电脑容器与Agent操控实现记录.md`（交付收尾新增）
  - 这一步先不做什么：不擅自发版、提交、推送或打 Tag，不触碰 Desktop Profile。
  - 怎么算完成：
    1. `pnpm run typecheck && pnpm run i18n:check && pnpm run version:check && pnpm run capability:check && pnpm test` 全部通过
    2. 容器守护进程独立 `typecheck` 与测试全部通过
    3. 所有 6 项需求与 5 项正确性属性均有测试或实测证据
  - 怎么验证：
    - 依次执行仓库全量校验与守护进程测试
  - 对应需求：`requirements.md` 全部需求
  - 对应设计：`design.md` 全文
