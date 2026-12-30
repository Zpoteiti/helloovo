# OvO 重构与回归记录

2026-12-30，基线为 `dev` 的 `4bd587b`。生产代码从 **93,943 行降到 91,662 行**，减少 2,281 行。原版已经低于 100,000 行的硬上限，本轮尚未达到 87,000–89,000 行的长期目标。

## 桌面端点击 Collapse 后没有收拢

在 13.7 秒的录屏中，点击内置浏览器工具栏的 Collapse 后，网页和工具栏消失，分隔条和右侧占位仍然存在。该问题出现了三次，分别出现在约 2.1、5.8 和 11.9 秒，最后一次持续到录屏结束。旧版把整段布局代码拼成字符串，再交给页面执行。收起分支里的正则表达式丢失了转义符，复现时脚本在解析阶段就报错。异常被忽略，网页还为已经消失的面板留着空间。

点收拢后，主进程先移除网页和工具栏的原生视图，再向聊天窗口的隔离 preload 发送宽度 0。聊天页正在重载时，preload 只保留最新的宽度，主进程在页面加载完成后再次同步。窄面板下隐藏工具栏品牌文字，优先显示收拢按钮。拖动中收起也会取消未执行的动画帧、释放指针并移除分隔条。网页客体没有获得新的桌面权限。

复测时打开聊天和两个浏览器标签，拖动分隔条，拖动期间收起，再展开，刷新并切换页面。收起后聊天应占满可用宽度，分隔条消失，重开后原标签仍在。登录和设置向导页面不应出现悬浮入口。桌面端测试覆盖了工具栏点击、暂停期间保留标签和重载时恢复布局。另在 jsdom 中用打包后的 preload 点击 5 次 Collapse，右内边距均恢复至 0 像素，50 次模拟拖动收拢也通过。本地 Electron 36.4.0 在启动时返回 EPERM，真实窗口点击仍待验证。

右键发送选区、网页或选中的元素时，聊天输入框会追加草稿，并从来源网址中移除凭据、查询参数和片段。用户确认后才发送。模型选择器和弹窗按宿主实际可用宽度布局。

录屏还出现了 LinkedIn 页面里的 Google 登录被拒。这个问题仍然存在。系统浏览器与隔离客体的登录状态分开，后续应单独确认服务商支持的授权回跳方式。

## 按行为分批审查

初查发现未使用的导入和参数、两套模型选择器、重复的开放工具和多模态输出处理、多个子任务启动分支，以及跨副本读状态后无条件写回的路径。优先处理能构造回归用例的部分。以下每一行都可独立审查，核心任务与审批改动应一起部署。

| 保持的行为 | 结构调整和修复 | 核验方式 |
| --- | --- | --- |
| 收起面板保留标签，重开使用原宽度 | 删除生成脚本，主进程统一计算边界，宿主监听布局变化 | `cobrowser-lifecycle.test.ts` 覆盖收起、重载、宿主替换和销毁，`e2e/linux-client-qa.mjs` 在 57%、15% 和 80% 宽度下点击工具栏，校验原生视图数量、聊天区宽度和标签 |
| 右键发送网页内容保留已有输入 | 登录后的布局统一订阅网页与选取事件。切换会话重建输入框，提交期间新输入的文字保留，失败后恢复提交内容 | `browser-draft.test.ts`，另在 jsdom 测试收起、跨会话、草稿恢复及命令重试 |
| 相同会话并发发送只启动一次 | 用户提交、队列交接、后台唤醒和恢复共用 Redis 会话锁。队列与审批恢复先建立后续任务，再发结束事件 | `pending-messages-steer.test.ts`、`approval-races.test.ts`。修复前两次并发发送会启动两个任务 |
| 连发消息与提问确认可靠送达 | SSE 输出到结束帧，两个聊天入口按序号重连。持有等待者的副本确认提问，无法确认时返回 503，可重试 | `run-stream-route.test.ts`、`chat-stream.test.ts`、`wave2-ask-backend.test.ts` 覆盖末帧、重放、远端不可用及重复提交 |
| 中文输入法选词期间不提交，普通回车、换行与确认保持原语义 | 14 处输入共用组合输入判断，含键码 229 | `keyboard.test.ts` 和四组语言、视口页面对照 |
| 登录后返回原会话，过期时退出，网络错误允许重试 | 401 清除旧身份，防止旧请求覆盖新用户。登录后一次加载私有页面 | `session.test.ts`、`app-routes.test.tsx`，另测旧响应迟到、切换账户、离线和加载失败 |
| 模型收藏、推理档位、供应商与定价展示一致 | 合并桌面和移动选择逻辑。按用户串行写入偏好，拦截晚到的旧数据。设备 MCP 列表与弹框复用同一组控件 | `model-picker.test.ts`、`model-preferences.test.ts`、`device-mcp.test.ts`，另做 1,020 组目录合并对照 |
| IM 菜单只应用当前选择 | 在同一事务中保存用户偏好和可选的会话设置，去掉二次写入。旧菜单返回时不能关闭新菜单 | `channels-models-menu.test.ts`、`channels-ingress.test.ts`，覆盖重复点击、取消、返回及延迟响应 |
| 一次审批只由指定的人决定，取消和新消息可以终止等待 | 提交审批记录前注册等待者，RPC 只唤醒，读取落库决定并核对工具、设备、参数和密钥字段。恢复派发前按租约及状态认领，结果和结束状态同事务提交 | `approval-races.test.ts`、`approval-resume.test.ts`，覆盖通知丢失、超时、拒绝、错误审批人、丢失租约、同批多个工具和写入失败 |
| 切换聊天时丢弃旧流，多个工具各自等待审批 | 使用现有 SSE 解析库，按任务和事件序号过滤已处理数据，取消时丢弃缓冲帧。仅更新同编号审批，跨副本恢复也会发出决定 | `chat-stream.test.ts` 和 `approval-races.test.ts`，覆盖多审批与提问并存、碎片化汉字、重连、终态、错误响应和监听器异常 |
| 多个副本之间延续同一会话，断线后继续读事件 | 统一认领、续租、完成逻辑。回收前复核过期条件，接管时读取 Redis 已保存序号，避免重复终态。问题只接受一次回答或关闭 | `run-lease.test.ts`、`cluster-ha.test.ts`、`event-bus.test.ts`、`wave2-ask-backend.test.ts` |
| 主任务、子任务、派生和恢复保持各自上下文与权限 | 合并准备和结算逻辑，按本轮启动标识拒绝旧回调，事务保护消息和追加指令。统一工具输出、PDF、截图与历史映射，移除循环依赖 | `subagent-lifecycle.test.ts`、`vision-attachments.test.ts`、`read-pdf.test.ts` 与后台任务测试 |
| 工作区以 R2 数据为准，使用租约共享沙箱和增量归档 | 原子登记沙箱，清理前复核所有者。冲突后保留旧基线，推送删除前复查本地磁盘，避免误删超限文件及软链。对中转下载核对读前读后版本。同代打包加锁并保护已生效指针 | 沙箱、归档、增量、配额与共享租约等 8 个套件共 70 项通过。覆盖远端修改及删除、空文件、重复推送、挂载缺失和同代竞争 |
| 前后台命令保留独立输出、超时和退出状态 | 共用子进程及清理逻辑，按 UTF-8 完整字符截断，错误和关闭事件仅结算一次 | `exec.test.ts` 6 项通过，原有控制台输出测试仍有 2 项失败，见下文 |

## 计数与验证

`node scripts/check-source-lines.mjs` 统计 `apps/*/src` 和 `packages/*/src` 下全部文件，包含新增文件、样式、翻译、脚本、注释及空行。各工作区的 `test` 和根目录 `e2e` 单列。CI 在达到 100,000 行时失败。

| 范围 | 基线生产行 | 当前生产行 | 变化 | 当前单测通过数 / 总数 |
| --- | ---: | ---: | ---: | ---: |
| Server | 49,430 | 47,854 | −1,576 | 513 / 514 |
| Web | 32,263 | 31,707 | −556 | 60 / 60 |
| Desktop | 7,289 | 7,218 | −71 | 54 / 54 |
| Daemon | 3,273 | 3,194 | −79 | 33 / 37 |
| 两个共享包 | 1,688 | 1,689 | +1 | 3 / 3 |
| 合计 | 93,943 | 91,662 | −2,281 | **663 / 668** |

测试从 22,313 行增至 25,082 行。没有删除、跳过或放宽现有断言。原始全量命令在测试阶段返回非零，单独构建通过。

- 本轮复测使用 Node 24.16.0。前一轮使用 Node 24.24.0，利用本机缓存，在独立目录用 `npm ci --offline --ignore-scripts` 验证干净安装。Web 在依赖清单和锁文件各增加一行，直接声明仓库已锁定的 `eventsource-parser` 3.1.1，所有包的解析版本保持原样。
- `npm run typecheck` 通过。四个应用启用 `noUnusedLocals` 和 `noUnusedParameters` 后，诊断从 20 项降为 0。另对本次改动的测试文件单独跑了类型检查，Web 和服务端测试使用 ES2024 声明以覆盖 Node 24 的 `Promise.withResolvers`。
- `npm run build`、`npm run build:bundle --workspace @helloovo/daemon`、普通与 HA 两份 Compose 配置检查、`git diff --check` 均通过。
- `node scripts/gen-api-routes.mjs` 重建了 17 个文件里的 139 条路由清单。共享错误码和 API 文档补充了提问确认失败时的 `503 question_unavailable`，并明确排队字段及 SSE 结束帧语义。数据库结构未变。工作区聊天增加两条双语文案，英中各 912 个键一致。
- 旧提交单独解包后，在同一环境复现了 5 项原有失败。两项 `local-mcp.test.ts` 和一项 `install-script.test.ts` 需要在 127.0.0.1 监听，当前返回 EPERM。改用能转发监听错误的等待方式后，可直接看到错误。另两项 `daemon.test.ts` 的子进程控制台输出为空。独立 Node 子进程也能复现，直接向文件描述符写入则正常。需要在允许本地回环和标准子进程管道的 CI 再跑。
- 前一轮浏览器检查只实点了线上既有公开登录、注册、忘记密码与返回入口，覆盖桌面和 375×780 视口，没有提交账户数据。受本地端口及浏览器进程权限限制，新构建使用真实 React 组件和模拟接口在 jsdom 对照。23 个状态 × 两种语言 × 两种视口，92 组页面的 URL、文本、表单和导航匹配。未完成真机登录后全流程、离线冷启动或桌面端到端验收。SSH 连接受当前环境限制，未读取生产日志，未部署。
- Vite 公开页初始 JS 含预加载模块，原始提交记录值为 1,888,814 字节，当前构建为 560,807 字节。按 Node 默认 gzip 逐文件压缩后从 549,683 降至 173,115 字节。登录后私有路由共享包另有 1,329,217 字节，构建仍有大包警告。该测量不包含 CSS、图片或网络延迟。

复测使用以下命令。第一行若在测试处停止，单独执行构建以区分测试与打包失败。

```sh
npm run typecheck && npm test && npm run build
npm run build
npm run build:bundle --workspace @helloovo/daemon
npm test --workspace @helloovo/daemon -- test/daemon.test.ts test/local-mcp.test.ts
npm test --workspace @helloovo/server -- test/install-script.test.ts test/approval-races.test.ts test/sandbox-sync.test.ts
node scripts/check-source-lines.mjs
node scripts/gen-api-routes.mjs
git diff --check
```

## Qwen4 工具选择实验

用 19 个真实工具的 JSON Schema、项目的系统提示和合成的设备及工作区状态，运行 12 道中英文题。包括 11 次应调用工具的请求和 1 道不调用工具的算术题。每组每题独立生成一次，只看首轮决定，未执行模型生成的工具调用。

| 提示 | 选择符合预期 | 同时符合参数要求 | 再检查输出格式 |
| --- | ---: | ---: | ---: |
| 现有提示 | 11 / 12 | 11 / 12 | 11 / 12 |
| 增加一行文件搜索说明 | 12 / 12 | 11 / 12 | 10 / 12 |

第 3 题原提示经由 `exec` 运行 grep，能搜索内容，但绕过了专用工具。增加说明后改选 `grep`，却连续输出三个起始标签。第 5 题又自行加上 `overwrite: true`。因此保持原有生产提示。现有样本很小，不能推断通用排名或多步任务成功率。

使用本机 Qwen4-35B-A3B 的 `trunk40-GSQ-RCO-IQ3_XXS.gguf` 与 `UD-Q6_K_XL` 第二分片，在 CPU 的 llama.cpp 上运行。推理程序无法直接识别 qwen4 预分词标识，运行时使用兼容的 qwen35 标识及分片参数覆盖。未改动模型文件。这组实验不能等同于原生在线服务结果。使用 GGUF 内置模板、关闭思考、温度 0、种子 42、上下文 12,288、单题最多生成 160 个 token。

脚本默认生成请求。两份 JSON 保存了按题号整理的首轮回答，`null` 表示不调用工具，`malformed` 记录外层标记错误。评分检查工具名、MCP SDK 对 JSON Schema 的校验及指定关键参数，另对文件传输检查复制模式和禁止擅自覆盖。评分命令复核已保存的结果，不会启动模型。

```sh
node --import tsx scripts/bench-tool-routing.mjs
node --import tsx scripts/bench-tool-routing.mjs --file-search-hint
node --import tsx scripts/bench-tool-routing.mjs --score docs/benchmarks/qwen4-control.json
node --import tsx scripts/bench-tool-routing.mjs --score docs/benchmarks/qwen4-file-search-hint.json
```

## 发布前优先检查与独立迁移

1. 在能运行浏览器和 Electron 的隔离环境复测上述 5 项、登录后页面和录屏步骤。用测试账户验证输入法、连续切换模型及登出换号。测量私有路由包失败重试和离线冷启动后，再决定是否进一步按页面拆包。
2. 配置两台服务副本与真实 PostgreSQL、Redis、对象存储。在批准前、派发后、结果提交前分别终止一个副本。检查没有重复的外部操作、没有新消息被旧结果覆盖，重连时序号递增。旧工作进程曾依赖审批 RPC 携带密钥，提问记录也由不同副本认领，发布时应排空旧等待者或协调切换，避免新旧进程混用。外部操作和数据库无法共用一个事务，异常中断时需要核对外部状态。
3. 当前接管只能恢复已写进 Redis 的事件。严格保证崩溃前最后一批事件不丢失，需要单独评审持久化事件队列与原子编号。IM 菜单仍是进程内状态，跨副本连续操作也需要单独评审。
4. R2 写入前的最后一次检查与实际写入之间仍有时间窗口。完整解决需给存储抽象、各实现和测试桩增加条件写入与删除。空闲打包每工作区最多额外核验 20 个疑似变化文件，按对象清单合计不超过 25 MiB，超限保留旧归档并在下次增量拉取。
5. 价格覆盖写入区分供应商和模型，但 `fetchPricingOverride` 读取只按用户与模型过滤。同名模型跨供应商存在错配风险。本次保持计费逻辑，需要单独核对历史配置、明确键和回填策略后再迁移。
6. 继续减量可优先检查 `tools.ts`、`runtime.ts`、`cobrowser.ts` 和 `sandbox-sync.ts` 的重复分支。每次先补一个旧行为对照，再合并对应逻辑。框架、依赖版本、执行循环替换、数据库迁移和对外协议变化应分别审查。

## 实现参考

对照本地 OpenCode `0ba8cb07` 的面板拖动生命周期、模型选择、子任务和权限确认路径。保留 OvO 的 Electron 宿主隔离、React 组件以及多副本服务结构。参考安装版 AI SDK 7.1.20 文档和下列资料。

- [Electron IPC](https://www.electronjs.org/docs/latest/tutorial/ipc)、[上下文隔离](https://www.electronjs.org/docs/latest/tutorial/context-isolation)
- [React Effect](https://react.dev/reference/react/useEffect)、[TanStack Query 乐观更新](https://tanstack.com/query/latest/docs/framework/react/guides/optimistic-updates)、[SSE 解析库](https://github.com/rexxars/eventsource-parser)
- [Redis 锁的所有权](https://redis.io/docs/latest/develop/clients/patterns/distributed-locks/)、[Drizzle 事务](https://orm.drizzle.team/docs/transactions)、[pg-boss 作业](https://github.com/timgit/pg-boss/blob/master/docs/api/jobs.md)
- [Vercel React 指南](https://github.com/vercel-labs/agent-skills/blob/main/skills/react-best-practices/SKILL.md)、[Supabase PostgreSQL 指南](https://github.com/supabase/agent-skills/blob/main/skills/supabase-postgres-best-practices/SKILL.md)、[Redis 指南](https://github.com/redis/agent-skills/blob/main/plugins/redis-development/skills/redis-core/SKILL.md)
