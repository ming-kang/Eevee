# 架构

本文档记录仓库的包划分、依赖边界与构建机制；愿景与核心概念见 [DESIGN.md](../DESIGN.md)。

## 包划分与依赖

```text
                                          @eevee/memory
                                                ▼
                  ┌──▶ @eevee/agent ──┬──▶ @eevee/core ──┐
                  │                   └──▶ @eevee/mcp ───┤
@eevee/protocol ──┤                                      ├──▶ @eevee/engine ──▶ @eevee/cli
                  └──────────────────────────────────────┴──▶ @eevee/web (+ @eevee/cli)
```

| 包 | 路径 | 职责 | 内部依赖 |
|:-:|:-:|---|:-:|
| `@eevee/protocol` | `packages/protocol` | 运行时无关的领域契约、Schema、共享纯函数（`availableTicketActions`、`parseConversationView`）与编解码器（基于 `pi-schema`）；HTTP/SSE 客户端单独导出为 `@eevee/protocol/client` | 无 |
| `@eevee/agent` | `packages/agent` | 基于 `pi-durable` 的 Agent 底座：模型/凭据、上下文发现与内置扩展 | `protocol` |
| `@eevee/memory` | `packages/memory` | 会话级二叉森林记忆与 Dreamer | 无 |
| `@eevee/mcp` | `packages/mcp` | MCP 连接：按连接身份复用的连接池、按作用域的视图、MCP OAuth 凭据与登录、`pi-durable` 工具扩展 | `protocol`, `agent` |
| `@eevee/core` | `packages/core` | 存储无关的编排逻辑：Project、Router、Ticket、Inbox 与原子通知投递/失效 | `protocol`, `agent`, `memory` |
| `@eevee/engine` | `packages/engine` | 本地 Engine 与 Supervisor：`engine.sqlite`、多项目托管、就绪校验（`assertReady` / `/api/ready`）、MCP 运行时（全局与项目视图、OAuth 登录会话）、HTTP/SSE、Web 鉴权与静态托管、崩溃重启与优雅退出 | `agent`, `memory`, `mcp`, `core`, `protocol` |
| `@eevee/cli` | `apps/cli` | 命令行客户端（`setup`、`doctor`、`chat`、`send`、`ticket`、`inbox`、`logs` 等） | `protocol`, `engine` |
| `@eevee/web` | `apps/web` | 基于 Elanor 的四栏浏览器工作台（`Router` / `Inbox` / `Tickets` + 独立右栏），构建后由 Engine 同源托管 | `protocol` |

### `@eevee/agent` 内部模块

- `models/`：管理 `auth.json`、`models.json`、`models-store.json` 与 `ModelRuntime`。
- `context/`：`AGENTS.md` / `SKILL.md` 发现与基础提示词段落。
- `extensions/`：独立 `pi-durable` 扩展，`coding-tools`（提供 `readonly-tools` 与 `coding-tools`）、`shell-paths`、`tasks`、`codemode`、`tool-search`、`cached-compaction`。

## 硬性边界

由 `scripts/check-deps.ts` 与 `scripts/check-boundaries.ts` 在 `npm run check` 时静态检查：

- **依赖单向**：源码与 `package.json` 必须遵守上表依赖关系，禁止跨包相对路径导入。
- **扩展隔离**：`packages/agent/src/extensions/<name>/` 下的扩展禁止互相 import。
- **运行时纯净**：`@eevee/core` 与 `@eevee/memory` 禁止引入 `node:sqlite` / `node:http` / `ws`；`@eevee/agent` 与 `@eevee/core` 生产代码禁止引入 `@eevee/protocol/client`；`@eevee/protocol` 与 `@eevee/web` 禁止引入 Node 专属运行时模块。
- **上游约定**：禁止引入 `@earendil-works/chord` 根 host runtime（仅使用 `/context`、`/watch`、`/json`）；生产代码禁止通过 `child_process` 调用 `git`。

## 角色扩展装配

Router 与 Worker 共享同一 Agent 底座，差异体现在挂载的扩展：

| 扩展 | Router | Worker |
|:-:|:---:|:---:|
| `eevee.readonly-tools`（`read` / `ls` / `find` / `grep`） | ✓ | — |
| `eevee.coding-tools`（`read` / `write` / `edit` / `bash`，可选 `powershell`；工具支持全局与项目级开关） | — | ✓ |
| `eevee.shell-paths` / `codemode` / `tool-search` | ✓ | ✓ |
| `eevee.tasks`（显式后台 + 超时转后台） | — | ✓ |
| `eevee.cached-compaction` | — | ✓ |
| `eevee.memory`（二叉森林记忆） | ✓ | — |
| 编排扩展 | `eevee.router` | `eevee.worker` |
| `eevee.mcp` 与各服务器的 `eevee.mcp.<name>`（按 `roles` 过滤，排在最后） | ✓ | ✓ |

## 项目配置

- **单一来源**：core 与项目 MCP 视图只通过 `ProjectConfigSource`（`current` / `subscribe`）读取项目配置，快照已解析完毕（标题、非空工作区、限额）。Engine 用 `engine.sqlite` 中的项目行和全局设置组装它，`EngineStore` 在每次写事务结束后发出变更通知。
- **按差异应用**：提示词段落、工作区和 Worker 启动（`TicketLauncher`）在使用时读取当前快照。`ProjectRuntime` 串行比较"已应用"与"最新"两份快照，只有 Router 模型或压缩、主工作区、工具策略、Worker 压缩、并发上限发生变化时才重配会话。
- **生效语义**：写配置的 Engine API（含项目更新）在返回前等待同一个 `configApplied()` 屏障：先等受影响视图本次绑定的 MCP 连接尝试结束，再等 core 应用配置；配置无效时请求报错，上一次已应用的配置继续生效。

## 项目生命周期

- **串行转换**：`ProjectPool` 为每个项目维护一个 `ProjectSlot`，打开、休眠、关闭、删除都在该项目的串行队列里执行，项目之间互不阻塞。
- **删除优先**：删除标记同步生效，此后的打开请求直接返回 404；打开转换在队列内执行前后各检查一次存活状态，失败时由排在后面的删除或关闭转换释放资源。
- **状态广播**：`ProjectStateHub` 负责状态缓存、去重和 SSE 监听者；只在有监听者时订阅已打开项目的状态，已删除或引擎关闭后的状态一律丢弃。
- **休眠条件**：项目空闲超过 `idleHibernateMs`、没有 SSE 订阅、没有运行中的任务或待处理提交时才会休眠，关闭前在队列内复查。

## MCP

- **连接身份**：连接池按传输配置与所用环境的哈希复用连接。`enabled`、`description`、`timeout`、`exposure`、`toolExposure`、`roles` 是展示字段，修改它们只重建工具扩展，不重连。
- **stdio**：全局与每个项目各起一个进程。项目内 cwd 为主工作区，环境为 Engine 环境叠加 `project.env`，roots 为全部工作区；只改附加工作区时原地发送 `roots/list_changed`，主工作区或环境变化时重启。日志写入项目 `logs/mcp.log`。
- **HTTP**：URL、headers 及其引用的环境变量相同的服务器在全局与各项目间共用一条连接，不声明 roots，日志写入全局 `logs/mcp.log`。OAuth 凭据按 `(name, url)` 存储，登录成功后重连所有使用该凭据的连接。
- **生命周期**：`EngineMcpRuntime` 只持有连接池与全局视图，全局视图订阅 `EngineStore` 的全局变更。项目视图是 `ProjectSlot` 中已打开项目的一部分，随项目打开、关闭或休眠，并订阅该项目的 `ProjectConfigSource`；没有租约的连接立即关闭。配置未变时重新应用不会通知订阅者。
- **作用域**：Engine 的 MCP 接口通过 `McpScope`（全局 / 项目）读取服务器列表、连接上下文和视图，状态、日志、重连和 OAuth 共用同一实现。
- **角色装配**：core 只依赖 `McpToolSource`（`bindRegistry` / `extensionNamesFor` / `subscribe`），不感知连接细节。

## 源码运行与构建

- **开发与测试**：内部包通过自定义导出条件 `"eevee-source"` 指向 `./src/*.ts`（避免与 `@earendil-works/*` 发布包内的 `"source"` 字段冲突），`node --conditions=eevee-source` 直接执行 TypeScript 源码，无需预编译。
- **类型检查**：根 `tsconfig.json` 通过 `paths` 映射源码，`npm run typecheck` 同时校验主工程与 `apps/web/tsconfig.json`。
- **增量构建**：`npm run build` 运行 `tsc -b tsconfig.build.json` 并构建 `@eevee/web` 静态产物（`apps/web/dist`），供 Engine 在 `127.0.0.1` 同源托管。
