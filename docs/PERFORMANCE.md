# OvO 交互性能审计

2026-12-30，基线为开始排查时本地 `dev` 的工作区，包含已有未提交变更。逐个操作的业务含义、触发方式、前端调用点及服务端入口见[交互与执行路径](INTERACTIONS.md)。

## 2026-12-31 按需加载复测

在生产构建中，使用新的 Chrome 浏览器上下文分别打开三个已登录入口。下表是各页面首次请求的 JavaScript 解码后体积。测量时文件夹和设置页没有打开聊天回复或记忆预览。按页面加载后，渲染 Markdown 的依赖只在需要时引入。网络传输体积还取决于网关压缩与浏览器缓存。

| 入口 | 拆分前 | 拆分后 |
| --- | ---: | ---: |
| 我的电脑 | 1,878 KiB | 664 KiB |
| 设置文件 | 1,878 KiB | 712 KiB |
| 主对话 | 1,878 KiB | 1,612 KiB |

[浏览器测试](../e2e/web-latency.mjs) 仍覆盖 160 条历史消息、80 个流式增量、取消重试和排队消息。文件位置切换会验证只请求目标根目录。大目录只抓取当前层级的元数据，筛选和排序覆盖所有页面。

## 卡顿从哪里来

1. 网络快时也会卡。流式增量曾让历史消息重新分组、解析 Markdown、创建时间格式器。160 条历史的桌面测试里，发送到收尾期间新建格式器的中位数从 5,831 次降到 0 次。现在[历史消息](../apps/web/src/components/chat/ChatThread.tsx)按持久化数据分组，增量只改动需要合并的尾部，复用[消息组件](../apps/web/src/components/chat/ChatMessage.tsx#L100)、[Markdown](../apps/web/src/components/Markdown.tsx#L11) 和[当前语言及时区的格式器](../apps/web/src/lib/format.ts)。分段去重保留工具步骤与断线回放语义。参考 [React memo](https://react.dev/reference/react/memo)。
2. 高延迟下，串行请求会放大等待时间。[登录完成后](../apps/web/src/App.tsx#L68)并行加载会话索引与登录后页面。[发送成功](../apps/web/src/pages/ChatPage.tsx#L539)后直接用服务端确认的消息和运行 ID 更新缓存并订阅 SSE，结束时核对历史。交叠运行、审批及其他标签页发起的运行仍单独校准。普通发送从打开页面到收尾，历史和会话索引各从 3 次 GET 降到 2 次。参考 [TanStack Query 请求串行问题](https://tanstack.com/query/latest/docs/framework/react/guides/request-waterfalls)。
3. 生成时间独立于界面响应。模拟网络每个请求增加 200 ms 时，先 POST 再打开 SSE 仍需要约 400 ms。真实模型还要处理上下文、推理和工具调用。用户发出的内容可以先显示。

## Chrome 对照

同机 Chrome 159.0.8154.58，生产构建，每格为 3 次的中位数，左侧为原工作区，右侧为优化后。计时单位为毫秒，最后一列为次数。

| 视口 | 附加延迟 | 打开至历史出现 | 回车至本人消息 | 回车至首段回复 | 脚本时间 | 布局时间 | 长任务 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1440×900 | 0 | 571 → 561 | 63 → 6 | 251 → 34 | 1,771 → 158 | 26 → 48 | 11 → 0 |
| 1440×900 | 200 | 1,134 → 918 | 65 → 7 | 474 → 412 | 1,884 → 161 | 18 → 40 | 13 → 0 |
| 390×820 | 0 | 530 → 506 | 70 → 7 | 256 → 31 | 1,785 → 327 | 19 → 73 | 12 → 0 |
| 390×820 | 200 | 1,137 → 910 | 64 → 5 | 527 → 423 | 1,931 → 327 | 19 → 70 | 15 → 0 |

- 回环服务提供 160 条交替的用户与 Markdown 消息，SSE 每 20 ms 发一段，共 80 段。仅 API 和 ProtectedRoutes 脚本增加固定延迟。其余资源走本机，没有限速、丢包或 CPU 降频。移动视口沿用桌面硬件。
- 用 MutationObserver 记录 DOM 出现时间。脚本与布局取 Chrome DevTools Protocol 的累计值差，窗口从回车前到末段后 700 ms 加两次附加延迟，覆盖收尾。长任务由 PerformanceObserver 记录。布局耗时有上升，脚本耗时下降更多。数据不能直接当作真机 INP 或线上分位数。
- [浏览器回归脚本](../e2e/web-latency.mjs)用相同规模、视口和延迟检查消息唯一性及请求次数，并输出交互计时。它在收尾任务请求返回时结束采样，和上面的固定时间窗口略有差异。自动断言以行为和请求次数为准。

## 其他交互

| 业务 | 改动与验证要点 |
| --- | --- |
| [队列与停止](../apps/web/src/pages/ChatPage.tsx#L495) | 编辑、插队、删除使用写入结果更新缓存，取消旧轮询。删除待发项无需重载历史。停止失败仍可在原流重试，取消结果按运行 ID 隔离。 |
| [工作区](../apps/web/src/pages/WorkspacePage.tsx) | 一起切换工作区、路径与预览，取消过期读取。从子目录换工作区只读新根目录，之前会先请求新工作区下的旧路径。参考 [Query cancellation](https://tanstack.com/query/latest/docs/framework/react/guides/query-cancellation)。 |
| [共享](../apps/web/src/components/ResourceShareDialog.tsx)与[转移](../apps/web/src/components/ResourceTransferDialog.tsx) | 共享列表读完前禁止覆盖提交，区分草稿与已保存结果。按服务端返回更新列表，减少重复读取。 |
| [设置](../apps/web/src/lib/auth.tsx)、[引导](../apps/web/src/pages/SetupPage.tsx)与[组织](../apps/web/src/pages/OrganizationsPage.tsx) | 复用写响应，时区保存后无额外 GET me。仅模型标签需要组织模型凭据。组织与所有者关系在同一事务中创建。 |
| [用量](../apps/web/src/pages/UsagePage.tsx) | 同一范围和身份只取一次日数据。前后端共用 [UTC 日、周、月分组](../packages/shared/src/usage.ts)，周一开周，跨年有单测。 |

## 服务端实测

临时 PostgreSQL 17，合成账号和数据。按连接池的业务查询计数，排除了 API key 鉴权与服务器指纹，事务内部语句不在该计数中。下表针对已有记录的常规读取，冷初始化单独验证。

| 操作 | 查询次数 | 原因 |
| --- | ---: | --- |
| [GET me 与 PATCH me](../apps/server/src/routes/me.ts) | 5–6 → 1，4 → 2 | 按用户关联偏好和存在性检查，写入返回所需字段 |
| [会话索引、主会话历史、待发队列](../apps/server/src/routes/conversations.ts) | 2 → 1，5 → 4，2 → 1 | SQL 筛选和排序，仅镜像查渠道绑定。队列用 [LEFT JOIN](https://orm.drizzle.team/docs/joins) 区分所属空队列和无权访问 |
| [运行读取当前记忆、设置读取版本](../apps/server/src/memory/service.ts) | 4 → 1，4 → 2 | 运行只取当前文档，设置再取版本元数据 |
| [所有者访问检查](../apps/server/src/security/access.ts)、模型凭据、[语音模型](../apps/server/src/routes/voice.ts) | 5 → 1，9 → 5，8 → 4 | 复用归属与成员结果，按用途筛选可见凭据，保留个人、组织、组和直接分享权限 |

- [消息读取](../apps/server/src/db/conversation-repo.ts#L128)把序号条件和条数限制交给数据库。3,500 条、每条约 1 KiB，按末端游标取两条，连续 10 次由 157 ms 降至最后一次复测的 9 ms。批量写入在原有锁内完成，按序号返回。这里测的是有范围的读取，普通历史页面仍取全量。
- [用量 API](../apps/server/src/routes/models.ts#L619)用 [Drizzle 聚合](https://orm.drizzle.team/docs/select)按 UTC 日期、用户、组织、供应商和模型归并。90 天内命中 30,004 行，按周查询四次，原耗时 133、128、128、131 ms，优化后 32、31、31、32 ms。空数据、个人、加入组织和指定组织的响应做了前后对照。
- 真实数据库还验证了外部用户 404、镜像空队列、同时间排队顺序、跨用户过滤、并发记忆初始化、引导重复提交和组织权限。以上为本地一次性集成实测，常规单测仍无需外部服务。

## 如何复测模型与端到端耗时

- 用同一组测试消息重复请求，分别记录用户消息出现和首段回复出现的时间。对比不同网络延迟时，核对每轮用户消息和回复是否各落库一次，避免将重复写入或多次读取历史的耗时归到模型生成。
- 复测时，通过 [Langfuse 公共 API](https://langfuse.com/docs/api-and-data-platform/features/public-api) 按环境和时间段选取样本，分别计算首个 token 延迟、生成总耗时和工具调用耗时的 P50 与 P95。比较时保持模型与任务类型一致，单独统计冷启动。各阶段可能重叠，不能把分位数相加来估算用户等待时间。

## 工程取舍与剩余风险

- 继续用 TanStack Query 管缓存、并发和取消，Streamdown、eventsource-parser、use-stick-to-bottom 分别负责 Markdown、事件解析和跟随滚动。服务端沿用 Hono、Drizzle、AI SDK、Redis 和 pg-boss。此次无新增运行时依赖。工具步骤合并、审批恢复、跨副本队列和资源授权都有业务约束，保留在业务层。
- 入口脚本、聊天渲染器和部分语法高亮模块仍有体积提示。可继续复测慢网首次进入和二次导航。长历史仍全量读取和挂载，千条以上需再测滚动锚点、搜索、读屏和跨轮工具步骤后再决定分段策略。
- 运行中每 1.5 秒同步待发队列以支持其他设备。若改为事件驱动，需覆盖跨副本投递和断线补读。[支线复制](../apps/server/src/db/conversation-repo.ts#L181)仍在 Node 中复制全部历史。撤销用标记保留记录，界面历史与模型上下文应分别验证。
- 发现同名模型的价格覆盖存在歧义。[写入](../apps/server/src/routes/models.ts#L550)区分供应商，[运行查询](../apps/server/src/agent/run-resources.ts#L234)和[界面映射](../apps/web/src/components/ModelProviderPanel.tsx#L144)按模型名匹配。多供应商同名模型可能选错价格。此次保留现有计价行为。独立 PR 将依次匹配用户、供应商与模型名的精确价，用户的无供应商通用价，官方目录默认价。

## 本地回归

使用 Node 26 或 24.15 以上的 24.x 版本和已安装的 Google Chrome，在仓库根目录执行。浏览器脚本使用本机模拟 API，无需模型或线上凭据。

```sh
npm run typecheck && npm test && npm run build
node e2e/web-latency.mjs
node scripts/check-source-lines.mjs
git diff --check
```
