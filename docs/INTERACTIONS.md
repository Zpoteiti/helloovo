# OvO 交互与执行路径

2026-12-30 本地 dev 工作区快照。性能数据和取舍见[性能审计](PERFORMANCE.md)。

先按操作名定位 JSX，再点方法名查看调用点、HTTP 处理器和主要业务函数。点击链接能跳到工作区对应版本的源码行，后续代码移动以符号名为准。

- **Web** 覆盖 67 个文件的 526 处 JSX 控件、事件或导航位置，其中 313 处绑定 `onClick`。同时计入表单、链接、输入、拖放、通用控件和两个自动跳转。列表项按模板计，包装组件和内部按钮各保留一处。同一元素上的点击与键盘行为合列。
- **对应逻辑** 一栏列出直接调用及父组件、目标页或弹窗可能触发的读写。查询可命中缓存，进入草稿或确认框时通常还没有写请求。模型选择器在聊天与默认设置中可写个人偏好，在计划、心跳和语音表单中先更新草稿。
- **API** 覆盖 128 个 Web 方法。127 个有静态调用点，另一个是尚未接入界面的渠道策略更新方法。远端第三方页面与操作系统原生控件以调用边界为止。此表来自 TypeScript 语法树、路由匹配和源码复核，浏览器实测路径另列。
- **页面入口** [路由定义](../apps/web/src/ProtectedRoutes.tsx#L29)通过 [App](../apps/web/src/App.tsx#L68) 校验登录状态。[会话索引](../apps/web/src/lib/conversations.ts#L4)由入口、侧栏和聊天页共享。[请求层](../apps/web/src/lib/api-core.ts#L136)传递取消信号和错误。[服务端挂载](../apps/server/src/app.ts#L66)区分业务 API 和 Better Auth。

## 命令表

[输入与键盘](../apps/web/src/components/chat/Composer.tsx#L270)支持方向键、回车、退格解包、Escape 和粘贴。输入法组合期间保留输入。[命令分发](../apps/web/src/pages/ChatPage.tsx#L649)按当前会话去重。技能片段由 [slashTokens](../apps/web/src/components/chat/slashTokens.ts) 组装后随正文发送。

| 操作 | Web 与 HTTP | 服务端效果 |
| --- | --- | --- |
| 发送、回车 | [handleSend](../apps/web/src/pages/ChatPage.tsx#L539) → [sendMessage](#api-24) | [dispatchMessageLocked](../apps/server/src/agent/runtime.ts#L1765)检查运行状态，决定排队或写用户消息。[executeRun](../apps/server/src/agent/runtime.ts#L428)加载上下文，调用模型、工具与审批流程。 |
| 追踪回复 | [useRunStream](../apps/web/src/components/chat/useRunStream.ts#L130) → [followRun](../apps/web/src/lib/sse.ts#L82) | [SSE](../apps/server/src/routes/conversations.ts#L583)鉴权后按序号补读并订阅，终态时核对历史、任务和队列。 |
| 编辑、插队、移除 | [队列](../apps/web/src/pages/ChatPage.tsx#L495) → [更新](#api-26) / [删除](#api-27) | 修改待处理行。[claimPendingMessages](../apps/server/src/agent/runtime.ts#L1658)认领队列，插队项可进入下一步。 |
| 停止 | [停止按钮](../apps/web/src/components/chat/Composer.tsx#L701) → [cancelRun](#api-30) | [运行取消](../apps/server/src/agent/runtime.ts#L1984)处理本地或远端执行者。拒绝或网络错误保留重试入口。 |
| `/new` | [sendCommand](#api-28)，可追加 [sendMessage](#api-24) | [分隔符](../apps/server/src/routes/conversations.ts#L397)更新 topicStartSeq 并保留旧话题。 |
| `/btw` | [createSideQuest](#api-21)，可向新会话发消息 | [复制历史](../apps/server/src/db/conversation-repo.ts#L181)后进入支线，运行独立。 |
| `/compact` | [sendCommand](#api-28) 带可选指令 | [compactConversation](../apps/server/src/agent/compaction.ts#L318)整理历史并持久化摘要，跟踪遵守用户遥测选择。 |
| `/undo` | [sendCommand](#api-28) | [撤销](../apps/server/src/routes/conversations.ts#L410)在本话题内寻找末次用户轮次并标记 supersededBySeq。 |
| `/help` | [sendCommand](#api-28) | [命令帮助](../apps/server/src/routes/conversations.ts#L441)返回说明，不改会话。 |
| 技能与附件 | [getSkills](#api-72) / [上传](#api-67) → [sendMessage](#api-24) | 默认工作区提供技能文件。附件先写对象存储，发送时引用 storageKey。 |
| 审批和提问 | [decideApproval](#api-33) / [回答](#api-34) / [跳过](#api-35) | [恢复流程](../apps/server/src/agent/approval-resume.ts#L235)校验审批、恢复运行。提问按对话和问题 ID 投递。 |
| 语音 | [useVoiceCall](../apps/web/src/lib/voice/useVoiceCall.ts#L274) → [建连](#api-119) | 浏览器通过 [WebRTC](../apps/web/src/lib/voice/openai-webrtc.ts) 或 [WebSocket](../apps/web/src/lib/voice/gemini-live-ws.ts)处理音频，工具、消息、任务通知、结束状态仍经 OvO。 |

## Web 操作索引

### 入口、登录和首次设置

| 组件 | 控件和入口 | 对应逻辑 |
| --- | --- | --- |
| App | [重试认证或重载脚本](../apps/web/src/App.tsx#L50) | [getMe](#api-9) |
|  | [登录链接](../apps/web/src/App.tsx#L55)、[登录按钮](../apps/web/src/App.tsx#L56)、[未登录跳转](../apps/web/src/App.tsx#L82) | [getAuthConfig](#api-0) |
| ProtectedRoutes | [404 返回主页](../apps/web/src/ProtectedRoutes.tsx#L22) | [getConversations](#api-20)、[getMessages](#api-22) |
| AuthPage | [登录表单](../apps/web/src/pages/AuthPage.tsx#L324) | [signInEmail](#api-1)、[getMe](#api-9) |
|  | [邮箱](../apps/web/src/pages/AuthPage.tsx#L332)、[密码](../apps/web/src/pages/AuthPage.tsx#L345)、[显隐密码](../apps/web/src/pages/AuthPage.tsx#L356)、[忘记密码](../apps/web/src/pages/AuthPage.tsx#L367) | 本地或父组件 |
|  | [登录](../apps/web/src/pages/AuthPage.tsx#L375) | [signInEmail](#api-1)、[getMe](#api-9) |
|  | [注册表单](../apps/web/src/pages/AuthPage.tsx#L389) | [signUpEmail](#api-2) |
|  | [姓名](../apps/web/src/pages/AuthPage.tsx#L397)、[邮箱](../apps/web/src/pages/AuthPage.tsx#L405)、[密码](../apps/web/src/pages/AuthPage.tsx#L418)、[显隐密码](../apps/web/src/pages/AuthPage.tsx#L429)、[邀请码](../apps/web/src/pages/AuthPage.tsx#L441) | 本地或父组件 |
|  | [创建账号](../apps/web/src/pages/AuthPage.tsx#L451) | [signUpEmail](#api-2) |
|  | [验证表单](../apps/web/src/pages/AuthPage.tsx#L465) | [verifyEmailOtp](#api-4)、[getMe](#api-9) |
|  | [邮箱](../apps/web/src/pages/AuthPage.tsx#L477)、[验证码](../apps/web/src/pages/AuthPage.tsx#L486) | 本地或父组件 |
|  | [验证邮箱](../apps/web/src/pages/AuthPage.tsx#L498) | [verifyEmailOtp](#api-4)、[getMe](#api-9) |
|  | [重发验证码](../apps/web/src/pages/AuthPage.tsx#L509) | [sendVerificationOtp](#api-3) |
|  | [返回登录](../apps/web/src/pages/AuthPage.tsx#L517) | 本地或父组件 |
|  | [重置表单](../apps/web/src/pages/AuthPage.tsx#L530) | [requestPasswordReset](#api-5) |
|  | [邮箱](../apps/web/src/pages/AuthPage.tsx#L542) | 本地或父组件 |
|  | [发送重置链接](../apps/web/src/pages/AuthPage.tsx#L553) | [requestPasswordReset](#api-5) |
|  | [返回登录](../apps/web/src/pages/AuthPage.tsx#L563)、[桌面外部登录](../apps/web/src/pages/AuthPage.tsx#L584)、[切换服务器](../apps/web/src/pages/AuthPage.tsx#L608) | 本地或父组件 |
| AuthFooter | [登录](../apps/web/src/components/auth/AuthFooter.tsx#L18)、[注册](../apps/web/src/components/auth/AuthFooter.tsx#L29) | [getAuthConfig](#api-0) |
|  | [隐私](../apps/web/src/components/auth/AuthFooter.tsx#L41)、[条款](../apps/web/src/components/auth/AuthFooter.tsx#L45) | 法律页面 |
| OAuthButtons | [社交提供商登录](../apps/web/src/components/auth/OAuthButtons.tsx#L29) | [oauthSignIn](#api-6) |
| DesktopAuthorizePage | [跳转登录](../apps/web/src/pages/DesktopAuthorizePage.tsx#L36) | [getAuthConfig](#api-0) |
|  | [返回链接](../apps/web/src/pages/DesktopAuthorizePage.tsx#L90)、[返回按钮](../apps/web/src/pages/DesktopAuthorizePage.tsx#L91)、[回到桌面链接](../apps/web/src/pages/DesktopAuthorizePage.tsx#L103)、[回到桌面按钮](../apps/web/src/pages/DesktopAuthorizePage.tsx#L104)、[取消链接](../apps/web/src/pages/DesktopAuthorizePage.tsx#L125)、[取消按钮](../apps/web/src/pages/DesktopAuthorizePage.tsx#L126) | 本地或父组件 |
|  | [授权桌面客户端](../apps/web/src/pages/DesktopAuthorizePage.tsx#L130) | [authorizeDesktop](#api-8) |
| BindChannelPage | [渠道设置链接](../apps/web/src/pages/BindChannelPage.tsx#L61)、[渠道设置按钮](../apps/web/src/pages/BindChannelPage.tsx#L62) | [getPersonalChannels](#api-112) |
|  | [主页链接](../apps/web/src/pages/BindChannelPage.tsx#L66)、[主页按钮](../apps/web/src/pages/BindChannelPage.tsx#L67)、[取消链接](../apps/web/src/pages/BindChannelPage.tsx#L121)、[取消按钮](../apps/web/src/pages/BindChannelPage.tsx#L122) | 本地或父组件 |
|  | [确认绑定](../apps/web/src/pages/BindChannelPage.tsx#L126) | [getBindInfo](#api-116)、[confirmBind](#api-117) |
| SetupPage | [邀请码与回车](../apps/web/src/pages/SetupPage.tsx#L298) | [joinOrganization](#api-92) |
|  | [关闭遥测](../apps/web/src/pages/SetupPage.tsx#L318)、[同意遥测](../apps/web/src/pages/SetupPage.tsx#L348) | [patchMe](#api-10) |
|  | [加入组织](../apps/web/src/pages/SetupPage.tsx#L382) | [joinOrganization](#api-92) |
|  | [跳至第二步](../apps/web/src/pages/SetupPage.tsx#L390) | [getCredentials](#api-39) |
|  | [搜索模型](../apps/web/src/pages/SetupPage.tsx#L416) | [getCatalog](#api-38) |
|  | [选模型](../apps/web/src/pages/SetupPage.tsx#L446)、[用自定义 ID](../apps/web/src/pages/SetupPage.tsx#L470) | [patchMe](#api-10) |
|  | [返回](../apps/web/src/pages/SetupPage.tsx#L488) | 本地或父组件 |
|  | [跳过进入聊天](../apps/web/src/pages/SetupPage.tsx#L497) | [getMe](#api-9) |
|  | [选择免费模型](../apps/web/src/pages/SetupPage.tsx#L547)、[开启遥测](../apps/web/src/pages/SetupPage.tsx#L565) | [patchMe](#api-10) |
|  | [回上一步](../apps/web/src/pages/SetupPage.tsx#L602) | 本地或父组件 |
|  | [跳过进入聊天](../apps/web/src/pages/SetupPage.tsx#L606) | [getMe](#api-9) |
| LegalPages | [站点首页](../apps/web/src/pages/LegalPages.tsx#L21)、[返回应用](../apps/web/src/pages/LegalPages.tsx#L25) | 本地或父组件 |

### 页面导航与公共控件

| 组件 | 控件和入口 | 对应逻辑 |
| --- | --- | --- |
| Layout | [路由项](../apps/web/src/components/Layout.tsx#L84)、[打开会话](../apps/web/src/components/Layout.tsx#L133) | [getConversations](#api-20)、[getMessages](#api-22) |
|  | [开合列表](../apps/web/src/components/Layout.tsx#L177)、[主会话](../apps/web/src/components/Layout.tsx#L398)、[合上导航](../apps/web/src/components/Layout.tsx#L418)、[切换侧栏](../apps/web/src/components/Layout.tsx#L431) | 本地或父组件 |
|  | [设备](../apps/web/src/components/Layout.tsx#L451) | [getDevices](#api-49) |
|  | [工作区](../apps/web/src/components/Layout.tsx#L457) | [getWorkspaces](#api-58)、[listFiles](#api-62) |
|  | [自动化](../apps/web/src/components/Layout.tsx#L463) | [getAutomations](#api-79) |
|  | [MCP 与技能](../apps/web/src/components/Layout.tsx#L475) | [getMcpServers](#api-68)、[getSkills](#api-72) |
|  | [组织](../apps/web/src/components/Layout.tsx#L481) | [getOrganizations](#api-88) |
|  | [用量](../apps/web/src/components/Layout.tsx#L487) | [getUsage](#api-48) |
|  | [开合渠道](../apps/web/src/components/Layout.tsx#L504)、[开合支线](../apps/web/src/components/Layout.tsx#L515)、[桌面浏览器开关](../apps/web/src/components/Layout.tsx#L535)、[账号设置](../apps/web/src/components/Layout.tsx#L559)、[点遮罩关闭](../apps/web/src/components/Layout.tsx#L601)、[打开移动菜单](../apps/web/src/components/Layout.tsx#L629)、[返回首页](../apps/web/src/components/Layout.tsx#L639) | 本地或父组件 |
| MobileBottomNav | [设备](../apps/web/src/components/MobileBottomNav.tsx#L70) | [getDevices](#api-49) |
|  | [工作区](../apps/web/src/components/MobileBottomNav.tsx#L78) | [getWorkspaces](#api-58)、[listFiles](#api-62) |
|  | [自动化](../apps/web/src/components/MobileBottomNav.tsx#L86) | [getAutomations](#api-79) |
|  | [更多](../apps/web/src/components/MobileBottomNav.tsx#L97)、[遮罩](../apps/web/src/components/MobileBottomNav.tsx#L116)、[关闭](../apps/web/src/components/MobileBottomNav.tsx#L132)、[选择更多菜单项](../apps/web/src/components/MobileBottomNav.tsx#L151)、[主题](../apps/web/src/components/MobileBottomNav.tsx#L173)、[本地语言](../apps/web/src/components/MobileBottomNav.tsx#L188) | 本地或父组件 |
|  | [退出](../apps/web/src/components/MobileBottomNav.tsx#L201) | [signOut](#api-7) |
| ui-core | [按钮基类](../apps/web/src/components/ui-core.tsx#L60)、[输入框基类](../apps/web/src/components/ui-core.tsx#L89)、[文本框基类](../apps/web/src/components/ui-core.tsx#L93)、[下拉框基类](../apps/web/src/components/ui-core.tsx#L103)、[开关基类](../apps/web/src/components/ui-core.tsx#L191)、[复制到剪贴板](../apps/web/src/components/ui-core.tsx#L295) | 本地或父组件 |
| ui | [遮罩关闭](../apps/web/src/components/ui.tsx#L37)、[关闭弹窗](../apps/web/src/components/ui.tsx#L58)、[开合区域](../apps/web/src/components/ui.tsx#L106)、[切换标签](../apps/web/src/components/ui.tsx#L156) | 本地或父组件 |
| Markdown | [打开安全链接](../apps/web/src/components/Markdown.tsx#L37) | 外链 |

### 聊天、命令、审批及语音

| 组件 | 控件和入口 | 对应逻辑 |
| --- | --- | --- |
| ChatPage | [重试会话索引](../apps/web/src/pages/ChatPage.tsx#L858) | [getConversations](#api-20) |
| ChatHeader | [打开导航](../apps/web/src/components/chat/ChatHeader.tsx#L65)、[返回主页](../apps/web/src/components/chat/ChatHeader.tsx#L76) | 本地或父组件 |
|  | [语音入口](../apps/web/src/components/chat/ChatHeader.tsx#L113) | [getVoiceModels](#api-118) |
|  | [待办面板](../apps/web/src/components/chat/ChatHeader.tsx#L122) | 本地或父组件 |
|  | [允许使用个人资源](../apps/web/src/components/chat/ChatHeader.tsx#L146) | [patchConversation](#api-23) |
| ChatComposerBar | [去模型设置](../apps/web/src/components/chat/ChatComposerBar.tsx#L83) | [getCredentials](#api-39) |
| Composer | [选择斜杠条目](../apps/web/src/components/chat/Composer.tsx#L452) | [命令表](#命令表) |
|  | [移除图片](../apps/web/src/components/chat/Composer.tsx#L483)、[移除文件](../apps/web/src/components/chat/Composer.tsx#L516)、[移除命令](../apps/web/src/components/chat/Composer.tsx#L540)、[移除技能](../apps/web/src/components/chat/Composer.tsx#L561) | 本地或父组件 |
|  | [输入或回车发送或粘贴文件](../apps/web/src/components/chat/Composer.tsx#L577) | [sendMessage](#api-24)、[sendCommand](#api-28)、[uploadAttachment](#api-67) |
|  | [文件输入](../apps/web/src/components/chat/Composer.tsx#L608)、[添加附件](../apps/web/src/components/chat/Composer.tsx#L615) | [getWorkspaces](#api-58)、[uploadAttachment](#api-67) |
|  | [模型与推理](../apps/web/src/components/chat/Composer.tsx#L626) | [patchMe](#api-10)、[getCatalog](#api-38)、[getCredentials](#api-39) |
|  | [展开权限](../apps/web/src/components/chat/Composer.tsx#L638) | 本地或父组件 |
|  | [选择权限](../apps/web/src/components/chat/Composer.tsx#L658) | [patchConversation](#api-23) |
|  | [停止生成](../apps/web/src/components/chat/Composer.tsx#L701) | [cancelRun](#api-30) |
|  | [发送或排队](../apps/web/src/components/chat/Composer.tsx#L714) | [sendMessage](#api-24) |
| SlashMenu | [鼠标或键盘选命令及技能](../apps/web/src/components/SlashMenu.tsx#L62) | [命令表](#命令表) |
| QueuedMessagesBar | [折叠队列](../apps/web/src/components/chat/QueuedMessagesBar.tsx#L62) | [getPendingMessages](#api-25) |
|  | [编辑与回车保存](../apps/web/src/components/chat/QueuedMessagesBar.tsx#L99)、[保存](../apps/web/src/components/chat/QueuedMessagesBar.tsx#L115) | [updatePendingMessage](#api-26) |
|  | [取消编辑](../apps/web/src/components/chat/QueuedMessagesBar.tsx#L124) | 本地或父组件 |
|  | [插队](../apps/web/src/components/chat/QueuedMessagesBar.tsx#L158) | [updatePendingMessage](#api-26) |
|  | [进入编辑](../apps/web/src/components/chat/QueuedMessagesBar.tsx#L184) | 本地或父组件 |
|  | [删除排队项](../apps/web/src/components/chat/QueuedMessagesBar.tsx#L195) | [deletePendingMessage](#api-27) |
| ChatMessage | [打开图片附件](../apps/web/src/components/chat/ChatMessage.tsx#L188)、[打开文件附件](../apps/web/src/components/chat/ChatMessage.tsx#L242)、[打开工具图片](../apps/web/src/components/chat/ChatMessage.tsx#L345) | 附件与文件原文 |
| ChatThread | [历史读取重试](../apps/web/src/components/chat/ChatThread.tsx#L431) | [getMessages](#api-22) |
|  | [滚至底部](../apps/web/src/components/chat/ChatThread.tsx#L564) | 本地或父组件 |
| WorkSegmentGroup | [展开思考](../apps/web/src/components/chat/WorkSegmentGroup.tsx#L180)、[查看工具](../apps/web/src/components/chat/WorkSegmentGroup.tsx#L218)、[开合工作分组](../apps/web/src/components/chat/WorkSegmentGroup.tsx#L355)、[展开分组摘要](../apps/web/src/components/chat/WorkSegmentGroup.tsx#L360) | 本地或父组件 |
| ApprovalCard | [打开授权网址](../apps/web/src/components/chat/ApprovalCard.tsx#L188) | 外链 |
|  | [批准](../apps/web/src/components/chat/ApprovalCard.tsx#L204)、[始终允许](../apps/web/src/components/chat/ApprovalCard.tsx#L218)、[拒绝](../apps/web/src/components/chat/ApprovalCard.tsx#L228) | [decideApproval](#api-33) |
|  | [拒绝原因](../apps/web/src/components/chat/ApprovalCard.tsx#L241)、[取消密钥输入](../apps/web/src/components/chat/ApprovalCard.tsx#L258) | 本地或父组件 |
|  | [批准并提交](../apps/web/src/components/chat/ApprovalCard.tsx#L261)、[密钥表单](../apps/web/src/components/chat/ApprovalCard.tsx#L272) | [decideApproval](#api-33) |
|  | [输入密钥](../apps/web/src/components/chat/ApprovalCard.tsx#L284)、[显示或隐藏](../apps/web/src/components/chat/ApprovalCard.tsx#L295) | 本地或父组件 |
| AskQuestionCard | [表单提交](../apps/web/src/components/chat/AskQuestionCard.tsx#L163) | [answerQuestion](#api-34) |
|  | [多选](../apps/web/src/components/chat/AskQuestionCard.tsx#L251)、[单选](../apps/web/src/components/chat/AskQuestionCard.tsx#L296)、[自定义答案](../apps/web/src/components/chat/AskQuestionCard.tsx#L309) | 本地或父组件 |
|  | [提交回答](../apps/web/src/components/chat/AskQuestionCard.tsx#L352) | [answerQuestion](#api-34) |
|  | [跳过](../apps/web/src/components/chat/AskQuestionCard.tsx#L362) | [dismissQuestion](#api-35) |
|  | [跳过原因](../apps/web/src/components/chat/AskQuestionCard.tsx#L378) | 本地或父组件 |
| BackgroundTasksPopover | [任务弹层](../apps/web/src/components/chat/BackgroundTasksPopover.tsx#L45) | [getConversationTasks](#api-31) |
|  | [终止任务](../apps/web/src/components/chat/BackgroundTasksPopover.tsx#L104) | [killTask](#api-32) |
| DevicesPopover | [打开设备列表](../apps/web/src/components/chat/DevicesPopover.tsx#L25)、[管理设备](../apps/web/src/components/chat/DevicesPopover.tsx#L112) | [getDevices](#api-49) |
| TodoPanel | [待办开关](../apps/web/src/components/chat/TodoPanel.tsx#L174)、[关闭侧栏](../apps/web/src/components/chat/TodoPanel.tsx#L385)、[打开抽屉](../apps/web/src/components/chat/TodoPanel.tsx#L401)、[点外部收起](../apps/web/src/components/chat/TodoPanel.tsx#L433)、[关闭抽屉](../apps/web/src/components/chat/TodoPanel.tsx#L469) | 本地或父组件 |
| Onboarding | [快捷提示或配对](../apps/web/src/components/chat/Onboarding.tsx#L44) | [getDevices](#api-49) |
|  | [称呼](../apps/web/src/components/chat/Onboarding.tsx#L109)、[人设说明](../apps/web/src/components/chat/Onboarding.tsx#L117) | 本地或父组件 |
|  | [跳过](../apps/web/src/components/chat/Onboarding.tsx#L127)、[保存人设](../apps/web/src/components/chat/Onboarding.tsx#L135) | [postOnboarding](#api-29) |
| VoiceCallButton | [切换语音面板](../apps/web/src/components/chat/VoiceCallButton.tsx#L35) | [getVoiceModels](#api-118) |
| VoiceCallDrawer | [关闭](../apps/web/src/components/chat/VoiceCallDrawer.tsx#L212)、[选择语音模型](../apps/web/src/components/chat/VoiceCallDrawer.tsx#L238)、[选择音色](../apps/web/src/components/chat/VoiceCallDrawer.tsx#L274)、[权限](../apps/web/src/components/chat/VoiceCallDrawer.tsx#L298) | 本地或父组件 |
|  | [开始通话](../apps/web/src/components/chat/VoiceCallDrawer.tsx#L416) | [startVoiceCall](#api-119)、[appendVoiceTurns](#api-120)、[executeVoiceToolCall](#api-121)、[getVoiceCallNotices](#api-122) |
|  | [麦克风静音](../apps/web/src/components/chat/VoiceCallDrawer.tsx#L428) | 本地或父组件 |
|  | [挂断](../apps/web/src/components/chat/VoiceCallDrawer.tsx#L445) | [appendVoiceTurns](#api-120)、[endVoiceCall](#api-123) |

### 工作区与共享

| 组件 | 控件和入口 | 对应逻辑 |
| --- | --- | --- |
| WorkspacePage | [文件输入](../apps/web/src/pages/WorkspacePage.tsx#L324) | [putFileContent](#api-65) |
|  | [新建弹窗](../apps/web/src/pages/WorkspacePage.tsx#L341) | 本地或父组件 |
|  | [拖放上传](../apps/web/src/pages/WorkspacePage.tsx#L350) | [putFileContent](#api-65) |
|  | [移动端筛选](../apps/web/src/pages/WorkspacePage.tsx#L364)、[清空](../apps/web/src/pages/WorkspacePage.tsx#L374)、[问 OvO](../apps/web/src/pages/WorkspacePage.tsx#L384) | 本地或父组件 |
|  | [切换工作区](../apps/web/src/pages/WorkspacePage.tsx#L403) | [listFiles](#api-62) |
|  | [新建弹窗](../apps/web/src/pages/WorkspacePage.tsx#L426) | 本地或父组件 |
|  | [移动端共享](../apps/web/src/pages/WorkspacePage.tsx#L438) | [getShareTargets](#api-104)、[getResourceShares](#api-105)、[putResourceShares](#api-106) |
|  | [转让](../apps/web/src/pages/WorkspacePage.tsx#L448) | [transferWorkspace](#api-60) |
|  | [请求删除](../apps/web/src/pages/WorkspacePage.tsx#L458) | 本地或父组件 |
|  | [桌面切换工作区](../apps/web/src/pages/WorkspacePage.tsx#L475) | [listFiles](#api-62) |
|  | [桌面共享](../apps/web/src/pages/WorkspacePage.tsx#L505) | [getShareTargets](#api-104)、[getResourceShares](#api-105)、[putResourceShares](#api-106) |
|  | [转让](../apps/web/src/pages/WorkspacePage.tsx#L515) | [transferWorkspace](#api-60) |
|  | [请求删除](../apps/web/src/pages/WorkspacePage.tsx#L525)、[筛选](../apps/web/src/pages/WorkspacePage.tsx#L545) | 本地或父组件 |
|  | [刷新](../apps/web/src/pages/WorkspacePage.tsx#L555) | [getWorkspaces](#api-58)、[listFiles](#api-62) |
|  | [新建文件夹弹窗](../apps/web/src/pages/WorkspacePage.tsx#L565) | 本地或父组件 |
|  | [上传](../apps/web/src/pages/WorkspacePage.tsx#L574) | [putFileContent](#api-65) |
|  | [全部文件](../apps/web/src/pages/WorkspacePage.tsx#L592)、[面包屑](../apps/web/src/pages/WorkspacePage.tsx#L607) | [listFiles](#api-62) |
|  | [排序菜单](../apps/web/src/pages/WorkspacePage.tsx#L629)、[选择排序](../apps/web/src/pages/WorkspacePage.tsx#L652)、[网格或列表](../apps/web/src/pages/WorkspacePage.tsx#L677) | 本地或父组件 |
|  | [刷新](../apps/web/src/pages/WorkspacePage.tsx#L691) | [getWorkspaces](#api-58)、[listFiles](#api-62) |
|  | [空列表新建](../apps/web/src/pages/WorkspacePage.tsx#L727)、[小窗开关](../apps/web/src/pages/WorkspacePage.tsx#L805) | 本地或父组件 |
|  | [移动端上传](../apps/web/src/pages/WorkspacePage.tsx#L824) | [putFileContent](#api-65) |
|  | [新文件夹](../apps/web/src/pages/WorkspacePage.tsx#L841)、[新工作区](../apps/web/src/pages/WorkspacePage.tsx#L855)、[展开快捷操作](../apps/web/src/pages/WorkspacePage.tsx#L870)、[取消](../apps/web/src/pages/WorkspacePage.tsx#L895) | 本地或父组件 |
|  | [创建文件夹](../apps/web/src/pages/WorkspacePage.tsx#L898)、[名称与回车](../apps/web/src/pages/WorkspacePage.tsx#L909) | [putFileContent](#api-65) |
|  | [取消](../apps/web/src/pages/WorkspacePage.tsx#L932) | 本地或父组件 |
|  | [确认删除文件](../apps/web/src/pages/WorkspacePage.tsx#L939) | [deleteFile](#api-66) |
|  | [取消](../apps/web/src/pages/WorkspacePage.tsx#L991) | 本地或父组件 |
|  | [确认删除工作区](../apps/web/src/pages/WorkspacePage.tsx#L998) | [deleteWorkspace](#api-61) |
| WorkspaceNewModal | [关闭](../apps/web/src/components/workspace/WorkspaceNewModal.tsx#L28) | 本地或父组件 |
|  | [提交创建](../apps/web/src/components/workspace/WorkspaceNewModal.tsx#L31) | [createWorkspace](#api-59) |
|  | [名称与回车](../apps/web/src/components/workspace/WorkspaceNewModal.tsx#L43) | [createWorkspace](#api-59) |
| WorkspaceFileList | [更多操作](../apps/web/src/components/workspace/WorkspaceFileList.tsx#L55) | 本地或父组件 |
|  | [打开目录或预览](../apps/web/src/components/workspace/WorkspaceFileList.tsx#L77) | [listFiles](#api-62)、[getFileRawUrl](#api-63)、[getFileContent](#api-64) |
|  | [下载](../apps/web/src/components/workspace/WorkspaceFileList.tsx#L95) | [getFileRawUrl](#api-63) |
|  | [向 OvO 提问](../apps/web/src/components/workspace/WorkspaceFileList.tsx#L107)、[请求删除](../apps/web/src/components/workspace/WorkspaceFileList.tsx#L124)、[表头排序](../apps/web/src/components/workspace/WorkspaceFileList.tsx#L159) | 本地或父组件 |
|  | [表格打开](../apps/web/src/components/workspace/WorkspaceFileList.tsx#L309)、[网格打开](../apps/web/src/components/workspace/WorkspaceFileList.tsx#L334) | [listFiles](#api-62)、[getFileRawUrl](#api-63)、[getFileContent](#api-64) |
|  | [确认删除](../apps/web/src/components/workspace/WorkspaceFileList.tsx#L390) | [deleteFile](#api-66) |
|  | [取消](../apps/web/src/components/workspace/WorkspaceFileList.tsx#L398)、[发起删除](../apps/web/src/components/workspace/WorkspaceFileList.tsx#L408) | 本地或父组件 |
| WorkspacePreview | [复制内容](../apps/web/src/components/workspace/WorkspacePreview.tsx#L87) | 本地或父组件 |
|  | [新标签打开](../apps/web/src/components/workspace/WorkspacePreview.tsx#L90)、[下载](../apps/web/src/components/workspace/WorkspacePreview.tsx#L100) | [getFileRawUrl](#api-63) |
|  | [提问](../apps/web/src/components/workspace/WorkspacePreview.tsx#L108) | 本地或父组件 |
|  | [确认删除](../apps/web/src/components/workspace/WorkspacePreview.tsx#L120) | [deleteFile](#api-66) |
|  | [请求删除](../apps/web/src/components/workspace/WorkspacePreview.tsx#L133)、[关闭](../apps/web/src/components/workspace/WorkspacePreview.tsx#L143) | 本地或父组件 |
|  | [下载非预览文件](../apps/web/src/components/workspace/WorkspacePreview.tsx#L191) | [getFileRawUrl](#api-63) |
| WorkspaceMiniChat | [打开小窗](../apps/web/src/components/workspace/WorkspaceMiniChat.tsx#L153)、[遮罩开关](../apps/web/src/components/workspace/WorkspaceMiniChat.tsx#L175)、[关闭小窗](../apps/web/src/components/workspace/WorkspaceMiniChat.tsx#L192) | 本地或父组件 |
|  | [转到完整会话](../apps/web/src/components/workspace/WorkspaceMiniChat.tsx#L248) | [getMessages](#api-22) |
|  | [提问与回车](../apps/web/src/components/workspace/WorkspaceMiniChat.tsx#L259)、[发送](../apps/web/src/components/workspace/WorkspaceMiniChat.tsx#L277) | [createSideQuest](#api-21)、[sendMessage](#api-24) |
| ResourceShareDialog | [关闭](../apps/web/src/components/ResourceShareDialog.tsx#L159) | 本地或父组件 |
|  | [保存全部授权](../apps/web/src/components/ResourceShareDialog.tsx#L162) | [putResourceShares](#api-106) |
|  | [对象类型](../apps/web/src/components/ResourceShareDialog.tsx#L179)、[对象](../apps/web/src/components/ResourceShareDialog.tsx#L193)、[角色](../apps/web/src/components/ResourceShareDialog.tsx#L211)、[追加授权](../apps/web/src/components/ResourceShareDialog.tsx#L225)、[修改角色](../apps/web/src/components/ResourceShareDialog.tsx#L256)、[撤销草稿项](../apps/web/src/components/ResourceShareDialog.tsx#L277) | [getShareTargets](#api-104)、[getResourceShares](#api-105) |
| ResourceTransferDialog | [关闭](../apps/web/src/components/ResourceTransferDialog.tsx#L102) | 本地或父组件 |
|  | [确认转让](../apps/web/src/components/ResourceTransferDialog.tsx#L105) | [transferDevice](#api-52)、[transferWorkspace](#api-60) |
|  | [接收者](../apps/web/src/components/ResourceTransferDialog.tsx#L139) | [getShareTargets](#api-104) |
|  | [新设备名称](../apps/web/src/components/ResourceTransferDialog.tsx#L160) | 本地或父组件 |

### 设备、MCP 和技能

| 组件 | 控件和入口 | 对应逻辑 |
| --- | --- | --- |
| DevicesPage | [复制命令](../apps/web/src/pages/DevicesPage.tsx#L56) | 本地或父组件 |
|  | [刷新设备](../apps/web/src/pages/DevicesPage.tsx#L185) | [getDevices](#api-49) |
|  | [定位添加](../apps/web/src/pages/DevicesPage.tsx#L194) | 本地或父组件 |
|  | [刷新列表](../apps/web/src/pages/DevicesPage.tsx#L205) | [getDevices](#api-49) |
|  | [命令行安装](../apps/web/src/pages/DevicesPage.tsx#L224)、[桌面安装](../apps/web/src/pages/DevicesPage.tsx#L236)、[复制安装命令](../apps/web/src/pages/DevicesPage.tsx#L279)、[展开手动安装](../apps/web/src/pages/DevicesPage.tsx#L283)、[发行页](../apps/web/src/pages/DevicesPage.tsx#L296)、[手动包](../apps/web/src/pages/DevicesPage.tsx#L305) | 本地或父组件 |
|  | [生成或刷新配对码](../apps/web/src/pages/DevicesPage.tsx#L353) | [createPairingCode](#api-50) |
|  | [复制配对码](../apps/web/src/pages/DevicesPage.tsx#L391)、[复制配对命令](../apps/web/src/pages/DevicesPage.tsx#L409)、[复制服务器地址](../apps/web/src/pages/DevicesPage.tsx#L433)、[打开下载选择](../apps/web/src/pages/DevicesPage.tsx#L478)、[选择系统](../apps/web/src/pages/DevicesPage.tsx#L493)、[全部版本](../apps/web/src/pages/DevicesPage.tsx#L523) | 本地或父组件 |
| DesktopDownloadModal | [安装选项](../apps/web/src/components/devices/DesktopDownloadModal.tsx#L36)、[下载选定版本](../apps/web/src/components/devices/DesktopDownloadModal.tsx#L71)、[所有发行版](../apps/web/src/components/devices/DesktopDownloadModal.tsx#L146) | 发行页 |
|  | [选系统](../apps/web/src/components/devices/DesktopDownloadModal.tsx#L171)、[Linux x64](../apps/web/src/components/devices/DesktopDownloadModal.tsx#L196)、[Linux ARM](../apps/web/src/components/devices/DesktopDownloadModal.tsx#L207)、[复制终端命令](../apps/web/src/components/devices/DesktopDownloadModal.tsx#L254)、[Windows x64](../apps/web/src/components/devices/DesktopDownloadModal.tsx#L289)、[Windows ARM64](../apps/web/src/components/devices/DesktopDownloadModal.tsx#L300) | 本地或父组件 |
| DeviceList | [操作菜单](../apps/web/src/components/devices/DeviceList.tsx#L76)、[重命名](../apps/web/src/components/devices/DeviceList.tsx#L94) | 本地或父组件 |
|  | [共享](../apps/web/src/components/devices/DeviceList.tsx#L106) | [getShareTargets](#api-104)、[getResourceShares](#api-105)、[putResourceShares](#api-106) |
|  | [转让](../apps/web/src/components/devices/DeviceList.tsx#L119) | [transferDevice](#api-52) |
|  | [管理本地 MCP](../apps/web/src/components/devices/DeviceList.tsx#L133) | [getDeviceLocalMcp](#api-54) |
|  | [请求移除](../apps/web/src/components/devices/DeviceList.tsx#L147)、[名称输入](../apps/web/src/components/devices/DeviceList.tsx#L295) | 本地或父组件 |
|  | [保存名称](../apps/web/src/components/devices/DeviceList.tsx#L306) | [updateDevice](#api-51) |
|  | [取消重命名](../apps/web/src/components/devices/DeviceList.tsx#L315)、[桌面重命名](../apps/web/src/components/devices/DeviceList.tsx#L399) | 本地或父组件 |
|  | [确认移除](../apps/web/src/components/devices/DeviceList.tsx#L411) | [deleteDevice](#api-53) |
|  | [取消移除](../apps/web/src/components/devices/DeviceList.tsx#L420)、[请求移除](../apps/web/src/components/devices/DeviceList.tsx#L425) | 本地或父组件 |
|  | [另一布局确认移除](../apps/web/src/components/devices/DeviceList.tsx#L443) | [deleteDevice](#api-53) |
|  | [取消](../apps/web/src/components/devices/DeviceList.tsx#L452) | 本地或父组件 |
|  | [共享](../apps/web/src/components/devices/DeviceList.tsx#L465) | [getShareTargets](#api-104)、[getResourceShares](#api-105)、[putResourceShares](#api-106) |
|  | [转让](../apps/web/src/components/devices/DeviceList.tsx#L470) | [transferDevice](#api-52) |
|  | [管理本地 MCP](../apps/web/src/components/devices/DeviceList.tsx#L480) | [getDeviceLocalMcp](#api-54) |
| DeviceMcpAccordion | [去设备页](../apps/web/src/components/DeviceMcpAccordion.tsx#L75)、[开合设备](../apps/web/src/components/DeviceMcpAccordion.tsx#L89) | [getDevices](#api-49) |
|  | [管理本地 MCP](../apps/web/src/components/DeviceMcpAccordion.tsx#L110) | [getDeviceLocalMcp](#api-54) |
| DeviceLocalMcpDialog | [刷新本地列表](../apps/web/src/components/devices/DeviceLocalMcpDialog.tsx#L118) | [getDeviceLocalMcp](#api-54) |
|  | [服务名](../apps/web/src/components/devices/DeviceLocalMcpDialog.tsx#L148)、[传输协议](../apps/web/src/components/devices/DeviceLocalMcpDialog.tsx#L155)、[可执行文件](../apps/web/src/components/devices/DeviceLocalMcpDialog.tsx#L169)、[工作目录](../apps/web/src/components/devices/DeviceLocalMcpDialog.tsx#L176)、[参数](../apps/web/src/components/devices/DeviceLocalMcpDialog.tsx#L184)、[服务器地址](../apps/web/src/components/devices/DeviceLocalMcpDialog.tsx#L194)、[OAuth 开关](../apps/web/src/components/devices/DeviceLocalMcpDialog.tsx#L201)、[关闭](../apps/web/src/components/devices/DeviceLocalMcpDialog.tsx#L216) | 本地或父组件 |
|  | [保存配置](../apps/web/src/components/devices/DeviceLocalMcpDialog.tsx#L219) | [upsertDeviceLocalMcp](#api-55) |
| DeviceMcpServers | [打开授权页](../apps/web/src/components/devices/DeviceMcpServers.tsx#L120) | 外链 |
|  | [发起授权](../apps/web/src/components/devices/DeviceMcpServers.tsx#L134) | [startDeviceLocalMcpOAuth](#api-56) |
|  | [移除本地服务](../apps/web/src/components/devices/DeviceMcpServers.tsx#L139) | [deleteDeviceLocalMcp](#api-57) |
| McpPage | [还原内置技能](../apps/web/src/pages/McpPage.tsx#L229) | [resetBuiltinSkill](#api-76) |
|  | [加载编辑内容](../apps/web/src/pages/McpPage.tsx#L245) | [getSkillDetail](#api-75) |
|  | [删除技能](../apps/web/src/pages/McpPage.tsx#L255) | [deleteSkill](#api-78) |
|  | [展开云 MCP](../apps/web/src/pages/McpPage.tsx#L295) | [getMcpServers](#api-68) |
|  | [展开设备 MCP](../apps/web/src/pages/McpPage.tsx#L322) | [getDevices](#api-49)、[getDeviceLocalMcp](#api-54) |
|  | [前往组织](../apps/web/src/pages/McpPage.tsx#L354) | [getOrganizations](#api-88) |
|  | [新建](../apps/web/src/pages/McpPage.tsx#L371)、[空列表新建](../apps/web/src/pages/McpPage.tsx#L382) | 本地或父组件 |
|  | [还原全部内置技能](../apps/web/src/pages/McpPage.tsx#L401) | [resetAllBuiltinSkills](#api-77) |
|  | [取消](../apps/web/src/pages/McpPage.tsx#L436) | 本地或父组件 |
|  | [保存技能](../apps/web/src/pages/McpPage.tsx#L439) | [createSkill](#api-73)、[updateSkill](#api-74) |
|  | [名称](../apps/web/src/pages/McpPage.tsx#L449)、[分类](../apps/web/src/pages/McpPage.tsx#L457)、[描述](../apps/web/src/pages/McpPage.tsx#L465)、[正文](../apps/web/src/pages/McpPage.tsx#L472) | 本地或父组件 |
| McpServerSection | [名称](../apps/web/src/components/McpServerSection.tsx#L133)、[网址](../apps/web/src/components/McpServerSection.tsx#L140)、[传输方式](../apps/web/src/components/McpServerSection.tsx#L148)、[鉴权方式](../apps/web/src/components/McpServerSection.tsx#L157)、[令牌](../apps/web/src/components/McpServerSection.tsx#L174)、[OAuth 客户端 ID](../apps/web/src/components/McpServerSection.tsx#L190)、[客户端密钥](../apps/web/src/components/McpServerSection.tsx#L198) | 本地或父组件 |
|  | [保存服务器](../apps/web/src/components/McpServerSection.tsx#L211) | [createMcpServer](#api-69) |
|  | [确认删除](../apps/web/src/components/McpServerSection.tsx#L273) | [deleteMcpServer](#api-71) |
|  | [取消删除](../apps/web/src/components/McpServerSection.tsx#L286) | 本地或父组件 |
|  | [连接 OAuth](../apps/web/src/components/McpServerSection.tsx#L293) | [startMcpOAuth](#api-70) |
|  | [共享](../apps/web/src/components/McpServerSection.tsx#L306) | [getShareTargets](#api-104)、[getResourceShares](#api-105)、[putResourceShares](#api-106) |
|  | [请求删除](../apps/web/src/components/McpServerSection.tsx#L317) | 本地或父组件 |

### 模型、账号、偏好和用量

| 组件 | 控件和入口 | 对应逻辑 |
| --- | --- | --- |
| SettingsPage | [模型或记忆或渠道或偏好或账号](../apps/web/src/pages/SettingsPage.tsx#L41) | [getCredentials](#api-39)、[getMemory](#api-16)、[getAutomations](#api-79)、[getPersonalChannels](#api-112)、[getSavedApprovals](#api-36)、[getPasswordStatus](#api-14) |
| ModelPicker | [打开选择器](../apps/web/src/components/ModelPicker.tsx#L307) | [getCatalog](#api-38)、[getCredentials](#api-39) |
|  | [清除](../apps/web/src/components/ModelPicker.tsx#L331)、[选模型](../apps/web/src/components/ModelPicker.tsx#L409)、[收藏](../apps/web/src/components/ModelPicker.tsx#L431)、[推理档位](../apps/web/src/components/ModelPicker.tsx#L470) | [patchMe](#api-10) |
|  | [同意遥测](../apps/web/src/components/ModelPicker.tsx#L505) | [patchMe](#api-10) |
|  | [自定义 ID 与回车](../apps/web/src/components/ModelPicker.tsx#L520)、[确认自定义模型](../apps/web/src/components/ModelPicker.tsx#L533) | [patchMe](#api-10) |
|  | [切换能力](../apps/web/src/components/ModelPicker.tsx#L549) | [getCatalog](#api-38) |
|  | [搜索](../apps/web/src/components/ModelPicker.tsx#L578)、[仅收藏](../apps/web/src/components/ModelPicker.tsx#L590)、[选来源](../apps/web/src/components/ModelPicker.tsx#L641)、[选免费来源](../apps/web/src/components/ModelPicker.tsx#L668)、[上一步](../apps/web/src/components/ModelPicker.tsx#L735)、[关闭](../apps/web/src/components/ModelPicker.tsx#L747) | 本地或父组件 |
| ModelProviderPanel | [确认删除](../apps/web/src/components/ModelProviderPanel.tsx#L411) | [deleteCredential](#api-43) |
|  | [取消删除](../apps/web/src/components/ModelProviderPanel.tsx#L424)、[编辑草稿](../apps/web/src/components/ModelProviderPanel.tsx#L434) | 本地或父组件 |
|  | [共享](../apps/web/src/components/ModelProviderPanel.tsx#L448) | [getShareTargets](#api-104)、[getResourceShares](#api-105)、[putResourceShares](#api-106) |
|  | [请求删除](../apps/web/src/components/ModelProviderPanel.tsx#L458)、[打开添加表单](../apps/web/src/components/ModelProviderPanel.tsx#L479)、[选预设](../apps/web/src/components/ModelProviderPanel.tsx#L501)、[显示名](../apps/web/src/components/ModelProviderPanel.tsx#L523)、[接口地址](../apps/web/src/components/ModelProviderPanel.tsx#L530) | 本地或父组件 |
|  | [OpenRouter 登录](../apps/web/src/components/ModelProviderPanel.tsx#L541) | [startOpenRouterOAuth](#api-41) |
|  | [密钥](../apps/web/src/components/ModelProviderPanel.tsx#L558)、[手动模型 ID](../apps/web/src/components/ModelProviderPanel.tsx#L591)、[加入模型](../apps/web/src/components/ModelProviderPanel.tsx#L603)、[全部加入](../apps/web/src/components/ModelProviderPanel.tsx#L620)、[加入发现项](../apps/web/src/components/ModelProviderPanel.tsx#L634)、[移除模型](../apps/web/src/components/ModelProviderPanel.tsx#L682)、[视觉能力](../apps/web/src/components/ModelProviderPanel.tsx#L699)、[上下文长度](../apps/web/src/components/ModelProviderPanel.tsx#L715)、[推理等级](../apps/web/src/components/ModelProviderPanel.tsx#L742)、[展开价格](../apps/web/src/components/ModelProviderPanel.tsx#L766)、[价格字段](../apps/web/src/components/ModelProviderPanel.tsx#L773)、[高级选项](../apps/web/src/components/ModelProviderPanel.tsx#L795)、[高级名称](../apps/web/src/components/ModelProviderPanel.tsx#L811)、[高级地址](../apps/web/src/components/ModelProviderPanel.tsx#L821)、[语音模型列表](../apps/web/src/components/ModelProviderPanel.tsx#L831) | 本地或父组件 |
|  | [测试连接](../apps/web/src/components/ModelProviderPanel.tsx#L874) | [testConnection](#api-44) |
|  | [保存配置与价格](../apps/web/src/components/ModelProviderPanel.tsx#L885) | [createCredential](#api-40)、[updateCredential](#api-42)、[getPricingOverrides](#api-45)、[putPricingOverride](#api-46)、[deletePricingOverride](#api-47) |
|  | [取消](../apps/web/src/components/ModelProviderPanel.tsx#L894) | 本地或父组件 |
| SettingsModels | [选默认主模型或子代理模型](../apps/web/src/components/settings/SettingsModels.tsx#L81)、[沿用主模型](../apps/web/src/components/settings/SettingsModels.tsx#L89) | [patchMe](#api-10) |
| SettingsAccount | [选头像](../apps/web/src/components/settings/SettingsAccount.tsx#L156)、[上传文件](../apps/web/src/components/settings/SettingsAccount.tsx#L177)、[更换头像](../apps/web/src/components/settings/SettingsAccount.tsx#L190) | [uploadAvatar](#api-12) |
|  | [移除头像](../apps/web/src/components/settings/SettingsAccount.tsx#L204) | [deleteAvatar](#api-13) |
|  | [显示名](../apps/web/src/components/settings/SettingsAccount.tsx#L232) | 本地或父组件 |
|  | [保存名称](../apps/web/src/components/settings/SettingsAccount.tsx#L237) | [patchMe](#api-10) |
|  | [邮箱只读](../apps/web/src/components/settings/SettingsAccount.tsx#L250)、[退出弹窗](../apps/web/src/components/settings/SettingsAccount.tsx#L255)、[删除账号弹窗](../apps/web/src/components/settings/SettingsAccount.tsx#L259) | 本地或父组件 |
|  | [遥测偏好](../apps/web/src/components/settings/SettingsAccount.tsx#L290) | [patchMe](#api-10) |
|  | [取消退出](../apps/web/src/components/settings/SettingsAccount.tsx#L318) | 本地或父组件 |
|  | [确认退出](../apps/web/src/components/settings/SettingsAccount.tsx#L321) | [signOut](#api-7)、[deleteDevice](#api-53) |
|  | [取消删除](../apps/web/src/components/settings/SettingsAccount.tsx#L336) | 本地或父组件 |
|  | [永久删除](../apps/web/src/components/settings/SettingsAccount.tsx#L339) | [deleteMe](#api-11) |
|  | [确认邮箱](../apps/web/src/components/settings/SettingsAccount.tsx#L355) | 本地或父组件 |
| AccountPasswordCard | [显示或隐藏密码](../apps/web/src/components/settings/AccountPasswordCard.tsx#L205) | 本地或父组件 |
|  | [重试密码状态](../apps/web/src/components/settings/AccountPasswordCard.tsx#L234) | [getPasswordStatus](#api-14) |
|  | [提交表单](../apps/web/src/components/settings/AccountPasswordCard.tsx#L245) | [updatePassword](#api-15) |
|  | [当前密码](../apps/web/src/components/settings/AccountPasswordCard.tsx#L267)、[新密码](../apps/web/src/components/settings/AccountPasswordCard.tsx#L294)、[确认密码](../apps/web/src/components/settings/AccountPasswordCard.tsx#L322)、[撤销其他会话](../apps/web/src/components/settings/AccountPasswordCard.tsx#L354) | 本地或父组件 |
|  | [设置或更新密码](../apps/web/src/components/settings/AccountPasswordCard.tsx#L367) | [updatePassword](#api-15) |
| SettingsPreferences | [选择时区](../apps/web/src/components/settings/SettingsPreferences.tsx#L143)、[检测时区](../apps/web/src/components/settings/SettingsPreferences.tsx#L157)、[界面语言](../apps/web/src/components/settings/SettingsPreferences.tsx#L189) | [patchMe](#api-10) |
|  | [主题](../apps/web/src/components/settings/SettingsPreferences.tsx#L235) | 本地或父组件 |
| PushNotificationsCard | [测试推送](../apps/web/src/components/settings/PushNotificationsCard.tsx#L186) | [sendTestPush](#api-127) |
|  | [取消订阅](../apps/web/src/components/settings/PushNotificationsCard.tsx#L190) | [unsubscribePush](#api-126) |
|  | [打开推送](../apps/web/src/components/settings/PushNotificationsCard.tsx#L196) | [getPushConfig](#api-124)、[subscribePush](#api-125) |
| SavedApprovalsCard | [撤销免审批](../apps/web/src/components/settings/SavedApprovalsCard.tsx#L92) | [getSavedApprovals](#api-36)、[deleteSavedApproval](#api-37) |
| SettingsChannels | [断开微信](../apps/web/src/components/settings/SettingsChannels.tsx#L148) | [deletePersonalChannel](#api-113) |
|  | [连接并轮询二维码](../apps/web/src/components/settings/SettingsChannels.tsx#L158) | [startWechatQr](#api-114)、[pollWechatQr](#api-115) |
| SettingsMemory | [编辑原文](../apps/web/src/components/settings/SettingsMemory.tsx#L196)、[记忆文本](../apps/web/src/components/settings/SettingsMemory.tsx#L217)、[取消编辑](../apps/web/src/components/settings/SettingsMemory.tsx#L223) | 本地或父组件 |
|  | [保存记忆](../apps/web/src/components/settings/SettingsMemory.tsx#L231) | [putMemory](#api-18) |
|  | [补充内容](../apps/web/src/components/settings/SettingsMemory.tsx#L245) | 本地或父组件 |
|  | [追加记忆](../apps/web/src/components/settings/SettingsMemory.tsx#L254) | [putMemory](#api-18) |
|  | [人设输入](../apps/web/src/components/settings/SettingsMemory.tsx#L330) | 本地或父组件 |
|  | [保存人设](../apps/web/src/components/settings/SettingsMemory.tsx#L338) | [putSoul](#api-17) |
|  | [确认回滚](../apps/web/src/components/settings/SettingsMemory.tsx#L409) | [rollbackMemory](#api-19) |
|  | [取消](../apps/web/src/components/settings/SettingsMemory.tsx#L422)、[选择回滚版本](../apps/web/src/components/settings/SettingsMemory.tsx#L427) | 本地或父组件 |
| UsagePage | [7 或 30 或 90 天](../apps/web/src/pages/UsagePage.tsx#L288)、[刷新](../apps/web/src/pages/UsagePage.tsx#L307)、[个人或组织范围](../apps/web/src/pages/UsagePage.tsx#L326) | [getUsage](#api-48) |
|  | [按日或周或月本地汇总](../apps/web/src/pages/UsagePage.tsx#L380) | 本地或父组件 |

### 自动化、组织和渠道

| 组件 | 控件和入口 | 对应逻辑 |
| --- | --- | --- |
| AutomationsPage | [刷新计划和运行记录](../apps/web/src/pages/AutomationsPage.tsx#L26) | [getAutomations](#api-79) |
| CronsWebhooks | [定时任务名](../apps/web/src/components/automations/CronsWebhooks.tsx#L109)、[Cron 表达式](../apps/web/src/components/automations/CronsWebhooks.tsx#L117)、[时区](../apps/web/src/components/automations/CronsWebhooks.tsx#L130)、[权限](../apps/web/src/components/automations/CronsWebhooks.tsx#L140)、[模型](../apps/web/src/components/automations/CronsWebhooks.tsx#L161)、[关联任务 ID](../apps/web/src/components/automations/CronsWebhooks.tsx#L178)、[提示词](../apps/web/src/components/automations/CronsWebhooks.tsx#L190)、[取消](../apps/web/src/components/automations/CronsWebhooks.tsx#L199) | 本地或父组件 |
|  | [提交表单](../apps/web/src/components/automations/CronsWebhooks.tsx#L202) | [createCron](#api-82)、[updateCron](#api-83) |
|  | [打开创建](../apps/web/src/components/automations/CronsWebhooks.tsx#L393) | 本地或父组件 |
|  | [提交创建](../apps/web/src/components/automations/CronsWebhooks.tsx#L415) | [createCron](#api-82) |
|  | [提交编辑](../apps/web/src/components/automations/CronsWebhooks.tsx#L446) | [updateCron](#api-83) |
|  | [展开提示词](../apps/web/src/components/automations/CronsWebhooks.tsx#L523) | 本地或父组件 |
|  | [启停计划](../apps/web/src/components/automations/CronsWebhooks.tsx#L556) | [updateCron](#api-83) |
|  | [编辑](../apps/web/src/components/automations/CronsWebhooks.tsx#L562) | 本地或父组件 |
|  | [确认删除](../apps/web/src/components/automations/CronsWebhooks.tsx#L573) | [deleteCron](#api-84) |
|  | [取消删除](../apps/web/src/components/automations/CronsWebhooks.tsx#L585)、[请求删除](../apps/web/src/components/automations/CronsWebhooks.tsx#L595)、[开合 Webhook](../apps/web/src/components/automations/CronsWebhooks.tsx#L693)、[名称](../apps/web/src/components/automations/CronsWebhooks.tsx#L712)、[提示词](../apps/web/src/components/automations/CronsWebhooks.tsx#L720) | 本地或父组件 |
|  | [创建 Webhook](../apps/web/src/components/automations/CronsWebhooks.tsx#L727) | [createWebhook](#api-85) |
|  | [启停 Webhook](../apps/web/src/components/automations/CronsWebhooks.tsx#L754) | [updateWebhook](#api-86) |
|  | [复制地址](../apps/web/src/components/automations/CronsWebhooks.tsx#L769) | 本地或父组件 |
|  | [确认删除](../apps/web/src/components/automations/CronsWebhooks.tsx#L780) | [deleteWebhook](#api-87) |
|  | [取消删除](../apps/web/src/components/automations/CronsWebhooks.tsx#L792)、[请求删除](../apps/web/src/components/automations/CronsWebhooks.tsx#L801) | 本地或父组件 |
| DreamCard | [启停](../apps/web/src/components/automations/DreamCard.tsx#L68)、[时间](../apps/web/src/components/automations/DreamCard.tsx#L78)、[模型](../apps/web/src/components/automations/DreamCard.tsx#L90) | 本地或父组件 |
|  | [保存梦境](../apps/web/src/components/automations/DreamCard.tsx#L107) | [putDream](#api-81) |
| HeartbeatCard | [提示词](../apps/web/src/components/automations/HeartbeatCard.tsx#L98)、[间隔](../apps/web/src/components/automations/HeartbeatCard.tsx#L113)、[模型](../apps/web/src/components/automations/HeartbeatCard.tsx#L135)、[权限](../apps/web/src/components/automations/HeartbeatCard.tsx#L149) | 本地或父组件 |
|  | [保存心跳](../apps/web/src/components/automations/HeartbeatCard.tsx#L173) | [putHeartbeat](#api-80) |
| RunsList | [展开运行记录](../apps/web/src/components/automations/RunsList.tsx#L39) | [getAutomations](#api-79) |
|  | [打开运行会话](../apps/web/src/components/automations/RunsList.tsx#L82) | [getMessages](#api-22) |
| OrganizationsPage | [加入弹窗](../apps/web/src/pages/OrganizationsPage.tsx#L203)、[创建弹窗](../apps/web/src/pages/OrganizationsPage.tsx#L214)、[组织名](../apps/web/src/pages/OrganizationsPage.tsx#L251) | 本地或父组件 |
|  | [创建](../apps/web/src/pages/OrganizationsPage.tsx#L261) | [createOrganization](#api-89) |
|  | [邀请码](../apps/web/src/pages/OrganizationsPage.tsx#L277) | 本地或父组件 |
|  | [加入](../apps/web/src/pages/OrganizationsPage.tsx#L287) | [joinOrganization](#api-92) |
|  | [切换组织](../apps/web/src/pages/OrganizationsPage.tsx#L304) | [getOrgMembers](#api-94)、[getOrgGroups](#api-95) |
|  | [改名弹窗](../apps/web/src/pages/OrganizationsPage.tsx#L335)、[删除弹窗](../apps/web/src/pages/OrganizationsPage.tsx#L347) | 本地或父组件 |
|  | [成员或模型或 MCP 或渠道标签](../apps/web/src/pages/OrganizationsPage.tsx#L362) | [getOrgMembers](#api-94)、[getOrgGroups](#api-95)、[getCredentials](#api-39)、[getMcpServers](#api-68)、[getOrgChannelsDetailed](#api-107) |
| OrgModals | [取消](../apps/web/src/components/orgs/OrgModals.tsx#L48) | 本地或父组件 |
|  | [确认创建](../apps/web/src/components/orgs/OrgModals.tsx#L62) | [createOrganization](#api-89) |
|  | [组织名](../apps/web/src/components/orgs/OrgModals.tsx#L71) | 本地或父组件 |
|  | [确认加入](../apps/web/src/components/orgs/OrgModals.tsx#L90) | [joinOrganization](#api-92) |
|  | [邀请码](../apps/web/src/components/orgs/OrgModals.tsx#L99) | 本地或父组件 |
|  | [确认改名](../apps/web/src/components/orgs/OrgModals.tsx#L117) | [updateOrganization](#api-90) |
|  | [新名称](../apps/web/src/components/orgs/OrgModals.tsx#L126) | 本地或父组件 |
|  | [确认删除](../apps/web/src/components/orgs/OrgModals.tsx#L144) | [deleteOrganization](#api-91) |
| OrgMembersGroups | [确认离开](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L222) | [leaveOrganization](#api-98) |
|  | [取消离开](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L226)、[请求离开](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L231) | 本地或父组件 |
|  | [修改成员角色](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L280) | [updateOrgMemberRole](#api-99) |
|  | [移除成员](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L297) | [removeOrgMember](#api-100) |
|  | [邀请角色](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L323) | 本地或父组件 |
|  | [创建邀请](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L332) | [createOrgInvite](#api-93) |
|  | [复制邀请码](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L350)、[复制邀请地址](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L359)、[群组名](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L378) | 本地或父组件 |
|  | [新建群组](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L387) | [createOrgGroup](#api-96) |
|  | [展开成员](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L420) | [getOrgGroupMembers](#api-101) |
|  | [确认移除群组](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L440) | [deleteOrgGroup](#api-97) |
|  | [取消](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L447)、[请求移除群组](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L452) | 本地或父组件 |
|  | [移出成员](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L486) | [removeOrgGroupMember](#api-103) |
|  | [选择成员](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L501) | 本地或父组件 |
|  | [加入群组](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L512) | [addOrgGroupMember](#api-102) |
| OrgChannels | [打开渠道镜像](../apps/web/src/components/orgs/OrgChannels.tsx#L110) | [getMessages](#api-22) |
|  | [打开新增](../apps/web/src/components/orgs/OrgChannels.tsx#L242)、[编辑草稿](../apps/web/src/components/orgs/OrgChannels.tsx#L288) | 本地或父组件 |
|  | [删除机器人](../apps/web/src/components/orgs/OrgChannels.tsx#L296) | [deleteOrgChannel](#api-110) |
|  | [取消](../apps/web/src/components/orgs/OrgChannels.tsx#L344) | 本地或父组件 |
|  | [保存机器人](../apps/web/src/components/orgs/OrgChannels.tsx#L351) | [createOrgChannel](#api-108)、[updateOrgChannel](#api-109) |
|  | [平台](../apps/web/src/components/orgs/OrgChannels.tsx#L360)、[名称](../apps/web/src/components/orgs/OrgChannels.tsx#L379)、[凭证字段](../apps/web/src/components/orgs/OrgChannels.tsx#L400) | 本地或父组件 |

## 桌面、浏览器和系统入口

| 来源 | 用户操作 | 执行位置及数据边界 |
| --- | --- | --- |
| [服务器地址](../apps/desktop/src/main/pairing.ts#L53) | 预设、输入、保存或回车、取消 | [主进程](../apps/desktop/src/main/index.ts#L425)处理地址选择和导航。 |
| [配对确认](../apps/desktop/src/main/pairing.ts#L185) | 取消、确认主机 | 核对服务器来源。[自动配对](../apps/web/src/lib/useDesktopAutoPair.ts#L74)申请配对码，守护进程经 [设备网关](../apps/server/src/mcp/device-gateway.ts#L994)建立 WebSocket。 |
| [离线连接](../apps/desktop/src/main/pairing.ts#L273) | 编辑、选预设、连接、重试、回车 | 再次加载指定服务器。[安全提示](../apps/desktop/src/main/security.ts#L143)单独处理关闭。 |
| [桌面授权](../apps/web/src/pages/DesktopAuthorizePage.tsx#L45) | 浏览器批准、回到桌面 | helloovo 协议回传短期授权码，[主进程交换会话](../apps/desktop/src/main/index.ts#L1097)。 |
| [托盘](../apps/desktop/src/main/index.ts#L620) | 左键、打开、切换地址、显隐浏览器、解除配对、退出 | [解除配对确认](../apps/desktop/src/main/index.ts#L1210)后撤销设备并退出登录。提示对话框有[确认键](../apps/desktop/src/main/index.ts#L560)。 |
| [侧边浏览器](../apps/desktop/src/preload/host-panel.ts#L21) | 拖分隔线、[启动器](../apps/desktop/src/preload/host-panel.ts#L96)、Ctrl 或 Cmd + Shift + B | [快捷键判断](../apps/desktop/src/main/tray-status.ts#L76)与本地窗口控制。 |
| [工具栏](../apps/desktop/src/main/cobrowser/toolbar-html.ts#L141) | 切换、关闭、新标签、暂停、交还、收起、前进、后退、刷新、地址栏回车与前往 | IPC 交由 [Co-Browser](../apps/desktop/src/main/cobrowser/cobrowser.ts#L452) 操作隔离页面。手动输入可触发接管。 |
| [页面右键](../apps/desktop/src/main/cobrowser/cobrowser.ts#L617) | 发送选区或页面、复制、历史前后、刷新、新标签、系统浏览器打开链接或页面 | 发送到聊天先生成[草稿](../apps/web/src/lib/browserDraft.ts)，用户提交后走普通发送链。 |
| [Web Push](../apps/web/public/sw.js#L38) | 点击通知 | 聚焦或打开深链。聊天页带审批参数时[重新获取快照](../apps/web/src/pages/ChatPage.tsx#L79)。 |
| [移动导航](../apps/web/src/components/Layout.tsx#L337) | 横向滑动、遮罩、焦点切换 | 维护抽屉与滚动位置。[点击外部与 Escape](../apps/web/src/lib/hooks.ts#L22)关闭弹层。 |
| [富文本](../apps/web/src/components/Markdown.tsx#L15) | 打开链接，复制代码或表格 | Streamdown 内建控件走剪贴板，链接受 URL 筛选。系统文件选择、麦克风与推送权限由浏览器提供。 |

## Web 方法与后端

首列是实际引用 API 的函数所在文件。点击方法名可看请求构造，点击 HTTP 路径可看服务端处理器。地址列保留路径参数，查询参数见请求构造。Better Auth 子路径统一经过通配处理器。原始文件 URL 由浏览器在预览或下载时请求。


### 登录、个人资料和记忆

| Web 引用 | API 方法 | HTTP 与服务端入口 | 业务效果及主要实现 |
| --- | --- | --- | --- |
| [AuthPage:71](../apps/web/src/pages/AuthPage.tsx#L71) | <a id="api-0"></a>[`getAuthConfig`](../apps/web/src/lib/api.ts#L70) | [`GET /api/auth/config`](../apps/server/src/routes/health.ts#L42) | 返回启用的社交登录、邀请和验证配置。[`listConfiguredOAuthProviders`](../apps/server/src/auth/index.ts#L108) |
| [AuthPage:139](../apps/web/src/pages/AuthPage.tsx#L139) | <a id="api-1"></a>[`signInEmail`](../apps/web/src/lib/api.ts#L71) | [`POST /api/auth/sign-in/email`](../apps/server/src/app.ts#L69) | Better Auth 验证邮箱密码并签发会话。[Better Auth](../apps/server/src/auth/index.ts#L17) |
| [AuthPage:165](../apps/web/src/pages/AuthPage.tsx#L165) | <a id="api-2"></a>[`signUpEmail`](../apps/web/src/lib/api.ts#L73) | [`POST /api/auth/sign-up/email`](../apps/server/src/app.ts#L69) | Better Auth 注册账号并进入验证流程。[Better Auth](../apps/server/src/auth/index.ts#L17) |
| [AuthPage:210](../apps/web/src/pages/AuthPage.tsx#L210) | <a id="api-3"></a>[`sendVerificationOtp`](../apps/web/src/lib/api.ts#L80) | [`POST /api/auth/email-otp/send-verification-otp`](../apps/server/src/app.ts#L69) | 邮箱验证码插件发送验证邮件。[Better Auth](../apps/server/src/auth/index.ts#L17) |
| [AuthPage:191](../apps/web/src/pages/AuthPage.tsx#L191) | <a id="api-4"></a>[`verifyEmailOtp`](../apps/web/src/lib/api.ts#L85) | [`POST /api/auth/email-otp/verify-email`](../apps/server/src/app.ts#L69) | 校验验证码并更新邮箱状态。[Better Auth](../apps/server/src/auth/index.ts#L17) |
| [AuthPage:228](../apps/web/src/pages/AuthPage.tsx#L228) | <a id="api-5"></a>[`requestPasswordReset`](../apps/web/src/lib/api.ts#L87) | [`POST /api/auth/request-password-reset`](../apps/server/src/app.ts#L69) | 发送密码重置链接。[Better Auth](../apps/server/src/auth/index.ts#L17) |
| [AuthPage:281](../apps/web/src/pages/AuthPage.tsx#L281) | <a id="api-6"></a>[`oauthSignIn`](../apps/web/src/lib/api.ts#L92) | [`POST /api/auth/sign-in/social`](../apps/server/src/app.ts#L69) | 启动提供商 OAuth 跳转。[Better Auth](../apps/server/src/auth/index.ts#L17) |
| [auth:102](../apps/web/src/lib/auth.tsx#L102) | <a id="api-7"></a>[`signOut`](../apps/web/src/lib/api.ts#L107) | [`POST /api/auth/sign-out`](../apps/server/src/app.ts#L69) | 撤销会话，客户端清理查询缓存。[Better Auth](../apps/server/src/auth/index.ts#L17) |
| [DesktopAuthorizePage:45](../apps/web/src/pages/DesktopAuthorizePage.tsx#L45) | <a id="api-8"></a>[`authorizeDesktop`](../apps/web/src/lib/api.ts#L108) | [`POST /api/desktop-auth/authorize`](../apps/server/src/routes/desktop-auth.ts#L51) | 校验来源与挑战，保存短期桌面授权码摘要 |
| [auth:33](../apps/web/src/lib/auth.tsx#L33)、[auth:45](../apps/web/src/lib/auth.tsx#L45) | <a id="api-9"></a>[`getMe`](../apps/web/src/lib/api.ts#L119) | [`GET /api/me`](../apps/server/src/routes/me.ts#L244) | 联查账号与偏好，EXISTS 判断组织和可用模型，附服务器指纹。[`getServerFingerprint`](../apps/server/src/security/server-identity.ts#L91) |
| [ModelPicker:116](../apps/web/src/components/ModelPicker.tsx#L116)、[SettingsAccount:54](../apps/web/src/components/settings/SettingsAccount.tsx#L54)、[SettingsAccount:74](../apps/web/src/components/settings/SettingsAccount.tsx#L74)、[SettingsPreferences:88](../apps/web/src/components/settings/SettingsPreferences.tsx#L88)、[SettingsPreferences:104](../apps/web/src/components/settings/SettingsPreferences.tsx#L104)、[useModelPreferences:20](../apps/web/src/lib/useModelPreferences.ts#L20)、[SetupPage:55](../apps/web/src/pages/SetupPage.tsx#L55)、[SetupPage:79](../apps/web/src/pages/SetupPage.tsx#L79)、[SetupPage:135](../apps/web/src/pages/SetupPage.tsx#L135)、[SetupPage:205](../apps/web/src/pages/SetupPage.tsx#L205) | <a id="api-10"></a>[`patchMe`](../apps/web/src/lib/api.ts#L120) | [`PATCH /api/me`](../apps/server/src/routes/me.ts#L276) | 验证模型访问权，写用户偏好并返回，时区变更同步梦境任务。[`canAccessModelCredential`](../apps/server/src/security/access.ts#L436)、[`resyncDreamForUserTimezone`](../apps/server/src/scheduler/boss.ts#L286) |
| [SettingsAccount:138](../apps/web/src/components/settings/SettingsAccount.tsx#L138) | <a id="api-11"></a>[`deleteMe`](../apps/web/src/lib/api.ts#L129) | [`DELETE /api/me`](../apps/server/src/routes/me.ts#L421) | 核对邮箱、设备与工作区归属，清理任务、连接和账号数据。[`cancelRun`](../apps/server/src/agent/runtime.ts#L1984)、[`evictSandboxesForUser`](../apps/server/src/agent/sandbox-registry.ts#L619) |
| [SettingsAccount:107](../apps/web/src/components/settings/SettingsAccount.tsx#L107) | <a id="api-12"></a>[`uploadAvatar`](../apps/web/src/lib/api.ts#L131) | [`PUT /api/me/avatar`](../apps/server/src/routes/me.ts#L88) | 校验大小和图片格式，写入对象存储，更新头像地址。[`detectAvatarFormat`](../apps/server/src/routes/me.ts#L56) |
| [SettingsAccount:112](../apps/web/src/components/settings/SettingsAccount.tsx#L112) | <a id="api-13"></a>[`deleteAvatar`](../apps/web/src/lib/api.ts#L137) | [`DELETE /api/me/avatar`](../apps/server/src/routes/me.ts#L145) | 清空用户头像字段，清理旧对象。[`avatarKeyFromUrl`](../apps/server/src/routes/me.ts#L74) |
| [AccountPasswordCard:64](../apps/web/src/components/settings/AccountPasswordCard.tsx#L64) | <a id="api-14"></a>[`getPasswordStatus`](../apps/web/src/lib/api.ts#L139) | [`GET /api/account/password-status`](../apps/server/src/routes/me.ts#L703) | 读取当前账号密码登录能力。[`getUserAccountPasswordStatus`](../apps/server/src/routes/me.ts#L682) |
| [AccountPasswordCard:137](../apps/web/src/components/settings/AccountPasswordCard.tsx#L137) | <a id="api-15"></a>[`updatePassword`](../apps/web/src/lib/api.ts#L141) | [`POST /api/account/password`](../apps/server/src/routes/me.ts#L714) | 校验可信来源，设置或更新密码并按选项撤销其他会话。[`getUserAccountPasswordStatus`](../apps/server/src/routes/me.ts#L682) |
| [SettingsMemory:39](../apps/web/src/components/settings/SettingsMemory.tsx#L39) | <a id="api-16"></a>[`getMemory`](../apps/web/src/lib/api.ts#L148) | [`GET /api/me/memory`](../apps/server/src/routes/me.ts#L364) | 读取两份文档与最近 50 条版本元数据。[`getMemoryDocuments`](../apps/server/src/memory/service.ts#L152)、[`listMemoryVersions`](../apps/server/src/memory/service.ts#L199) |
| [SettingsMemory:134](../apps/web/src/components/settings/SettingsMemory.tsx#L134) | <a id="api-17"></a>[`putSoul`](../apps/web/src/lib/api.ts#L156) | [`PUT /api/me/memory/soul`](../apps/server/src/routes/me.ts#L374) | 写 SOUL.md 并记录版本。[`updateMemoryDocument`](../apps/server/src/memory/service.ts#L214) |
| [SettingsMemory:92](../apps/web/src/components/settings/SettingsMemory.tsx#L92) | <a id="api-18"></a>[`putMemory`](../apps/web/src/lib/api.ts#L158) | [`PUT /api/me/memory/memory`](../apps/server/src/routes/me.ts#L386) | 写 MEMORY.md、版本和搜索分块。[`updateMemoryDocument`](../apps/server/src/memory/service.ts#L214) |
| [SettingsMemory:150](../apps/web/src/components/settings/SettingsMemory.tsx#L150) | <a id="api-19"></a>[`rollbackMemory`](../apps/web/src/lib/api.ts#L160) | [`POST /api/me/memory/rollback`](../apps/server/src/routes/me.ts#L398) | 查指定历史版本，以新版本写回。[`rollbackMemoryDocument`](../apps/server/src/memory/service.ts#L271) |

### 会话、任务、审批和提问

| Web 引用 | API 方法 | HTTP 与服务端入口 | 业务效果及主要实现 |
| --- | --- | --- | --- |
| [conversations:6](../apps/web/src/lib/conversations.ts#L6) | <a id="api-20"></a>[`getConversations`](../apps/web/src/lib/api.ts#L164) | [`GET /api/conversations`](../apps/server/src/routes/conversations.ts#L109) | 查询当前用户会话，按需建主会话并补充渠道镜像信息。[`getOrCreateMainConversation`](../apps/server/src/db/conversation-repo.ts#L41) |
| [WorkspaceMiniChat:99](../apps/web/src/components/workspace/WorkspaceMiniChat.tsx#L99)、[ChatPage:677](../apps/web/src/pages/ChatPage.tsx#L677) | <a id="api-21"></a>[`createSideQuest`](../apps/web/src/lib/api.ts#L174) | [`POST /api/conversations/side-quest`](../apps/server/src/routes/conversations.ts#L153) | 校验父会话，事务内建支线并按需复制消息。[`cloneConversationMessages`](../apps/server/src/db/conversation-repo.ts#L181) |
| [ChatPage:73](../apps/web/src/pages/ChatPage.tsx#L73) | <a id="api-22"></a>[`getMessages`](../apps/web/src/lib/api.ts#L179) | [`GET /api/conversations/:id/messages`](../apps/server/src/routes/conversations.ts#L187) | 校验归属，读取消息、待审批、活跃运行和镜像绑定。[`listMessages`](../apps/server/src/db/conversation-repo.ts#L128)、[`findActiveRun`](../apps/server/src/db/conversation-repo.ts#L145) |
| [ChatPage:479](../apps/web/src/pages/ChatPage.tsx#L479)、[ChatPage:488](../apps/web/src/pages/ChatPage.tsx#L488) | <a id="api-23"></a>[`patchConversation`](../apps/web/src/lib/api.ts#L195) | [`PATCH /api/conversations/:id`](../apps/server/src/routes/conversations.ts#L227) | 验证可写，更新权限模式或个人资源选项。[`findConversationForUser`](../apps/server/src/db/conversation-repo.ts#L23)、[`assertConversationWritable`](../apps/server/src/routes/conversations.ts#L99) |
| [WorkspaceMiniChat:109](../apps/web/src/components/workspace/WorkspaceMiniChat.tsx#L109)、[ChatPage:573](../apps/web/src/pages/ChatPage.tsx#L573)、[ChatPage:683](../apps/web/src/pages/ChatPage.tsx#L683) | <a id="api-24"></a>[`sendMessage`](../apps/web/src/lib/api.ts#L203) | [`POST /api/conversations/:id/messages`](../apps/server/src/routes/conversations.ts#L249) | 分派用户消息，写入会话或排队，返回运行 ID 和对应行 ID。[`dispatchUserMessage`](../apps/server/src/agent/runtime.ts#L1761) |
| [ChatPage:497](../apps/web/src/pages/ChatPage.tsx#L497) | <a id="api-25"></a>[`getPendingMessages`](../apps/web/src/lib/api.ts#L208) | [`GET /api/conversations/:id/pending-messages`](../apps/server/src/routes/conversations.ts#L276) | 读取当前会话待发队列。[`toPendingMessageItem`](../apps/server/src/agent/runtime.ts#L1646) |
| [ChatPage:518](../apps/web/src/pages/ChatPage.tsx#L518) | <a id="api-26"></a>[`updatePendingMessage`](../apps/web/src/lib/api.ts#L215) | [`PATCH /api/conversations/:id/pending-messages/:pendingId`](../apps/server/src/routes/conversations.ts#L300) | 更新排队正文或 steer 标记，返回权威行。[`findConversationForUser`](../apps/server/src/db/conversation-repo.ts#L23)、[`assertConversationWritable`](../apps/server/src/routes/conversations.ts#L99) |
| [ChatPage:519](../apps/web/src/pages/ChatPage.tsx#L519) | <a id="api-27"></a>[`deletePendingMessage`](../apps/web/src/lib/api.ts#L224) | [`DELETE /api/conversations/:id/pending-messages/:pendingId`](../apps/server/src/routes/conversations.ts#L334) | 删除指定待发消息。[`findConversationForUser`](../apps/server/src/db/conversation-repo.ts#L23)、[`assertConversationWritable`](../apps/server/src/routes/conversations.ts#L99) |
| [ChatPage:698](../apps/web/src/pages/ChatPage.tsx#L698) | <a id="api-28"></a>[`sendCommand`](../apps/web/src/lib/api.ts#L229) | [`POST /api/conversations/:id/commands`](../apps/server/src/routes/conversations.ts#L363) | 按命令开始新话题、压缩、撤销或获取帮助。[`compactConversation`](../apps/server/src/agent/compaction.ts#L318)、[`appendMessage`](../apps/server/src/db/conversation-repo.ts#L108) |
| [ChatPage:382](../apps/web/src/pages/ChatPage.tsx#L382)、[ChatPage:423](../apps/web/src/pages/ChatPage.tsx#L423) | <a id="api-29"></a>[`postOnboarding`](../apps/web/src/lib/api.ts#L255) | [`POST /api/conversations/:id/onboarding`](../apps/server/src/routes/conversations.ts#L496) | 首次欢迎或保存人设，按顺序批量写入会话。[`appendMessagesAtomic`](../apps/server/src/db/conversation-repo.ts#L77)、[`updateMemoryDocument`](../apps/server/src/memory/service.ts#L214) |
| [ChatPage:632](../apps/web/src/pages/ChatPage.tsx#L632) | <a id="api-30"></a>[`cancelRun`](../apps/web/src/lib/api.ts#L283) | [`POST /api/runs/:runId/cancel`](../apps/server/src/routes/conversations.ts#L481) | 核对运行用户并发送取消请求，联动子任务、审批和问题。[`cancelRun`](../apps/server/src/agent/runtime.ts#L1984) |
| [ChatPage:93](../apps/web/src/pages/ChatPage.tsx#L93) | <a id="api-31"></a>[`getConversationTasks`](../apps/web/src/lib/api.ts#L288) | [`GET /api/conversations/:id/tasks`](../apps/server/src/routes/conversations.ts#L457) | 返回会话的后台任务及状态。[`findConversationForUser`](../apps/server/src/db/conversation-repo.ts#L23)、[`listBackgroundTasksForConversation`](../apps/server/src/agent/background-tasks.ts#L758) |
| [ChatPage:115](../apps/web/src/pages/ChatPage.tsx#L115) | <a id="api-32"></a>[`killTask`](../apps/web/src/lib/api.ts#L294) | [`POST /api/tasks/:taskId/kill`](../apps/server/src/routes/conversations.ts#L468) | 请求终止有权操作的后台任务。[`killBackgroundTask`](../apps/server/src/agent/background-tasks.ts#L864) |
| [ChatPage:777](../apps/web/src/pages/ChatPage.tsx#L777) | <a id="api-33"></a>[`decideApproval`](../apps/web/src/lib/api.ts#L301) | [`POST /api/approvals/:id/decision`](../apps/server/src/routes/approvals.ts#L72) | 校验审批人和签名，通知持有副本或调度恢复。[`enqueueApprovalResume`](../apps/server/src/scheduler/boss.ts#L313)、[`processApprovalResume`](../apps/server/src/agent/approval-resume.ts#L235) |
| [ChatPage:791](../apps/web/src/pages/ChatPage.tsx#L791) | <a id="api-34"></a>[`answerQuestion`](../apps/web/src/lib/api.ts#L316) | [`POST /api/conversations/:id/questions/:questionId/answer`](../apps/server/src/routes/ask-questions.ts#L83) | 校验待答问题和答案，投递给运行所在副本。[`deliverQuestion`](../apps/server/src/routes/ask-questions.ts#L75) |
| [ChatPage:805](../apps/web/src/pages/ChatPage.tsx#L805) | <a id="api-35"></a>[`dismissQuestion`](../apps/web/src/lib/api.ts#L331) | [`POST /api/conversations/:id/questions/:questionId/dismiss`](../apps/server/src/routes/ask-questions.ts#L111) | 投递跳过决定和可选原因。[`deliverQuestion`](../apps/server/src/routes/ask-questions.ts#L75) |
| [SavedApprovalsCard:17](../apps/web/src/components/settings/SavedApprovalsCard.tsx#L17) | <a id="api-36"></a>[`getSavedApprovals`](../apps/web/src/lib/api.ts#L347) | [`GET /api/approvals/saved`](../apps/server/src/routes/approvals.ts#L45) | 按用户读取持久批准规则 |
| [SavedApprovalsCard:26](../apps/web/src/components/settings/SavedApprovalsCard.tsx#L26) | <a id="api-37"></a>[`deleteSavedApproval`](../apps/web/src/lib/api.ts#L353) | [`DELETE /api/approvals/saved/:id`](../apps/server/src/routes/approvals.ts#L55) | 限定当前用户并撤销指定规则 |

### 模型与用量

| Web 引用 | API 方法 | HTTP 与服务端入口 | 业务效果及主要实现 |
| --- | --- | --- | --- |
| [ModelPicker:178](../apps/web/src/components/ModelPicker.tsx#L178)、[SetupPage:100](../apps/web/src/pages/SetupPage.tsx#L100) | <a id="api-38"></a>[`getCatalog`](../apps/web/src/lib/api.ts#L360) | [`GET /api/models/catalog`](../apps/server/src/routes/models.ts#L171) | 返回按能力筛选的内存模型目录。[`getModelCatalog`](../apps/server/src/models/catalog.ts#L546)、[`getCatalogUpdatedAt`](../apps/server/src/models/catalog.ts#L551) |
| [ModelPicker:170](../apps/web/src/components/ModelPicker.tsx#L170)、[SettingsModels:26](../apps/web/src/components/settings/SettingsModels.tsx#L26)、[OrganizationsPage:66](../apps/web/src/pages/OrganizationsPage.tsx#L66)、[SetupPage:93](../apps/web/src/pages/SetupPage.tsx#L93) | <a id="api-39"></a>[`getCredentials`](../apps/web/src/lib/api.ts#L365) | [`GET /api/models/credentials`](../apps/server/src/routes/models.ts#L191) | 读取个人、组织、共享、全局凭据及端点并脱敏。[`listAccessibleProviderCredentials`](../apps/server/src/security/access.ts#L372)、[`fetchEndpointRowsForCredentials`](../apps/server/src/routes/models.ts#L100) |
| [ModelProviderPanel:235](../apps/web/src/components/ModelProviderPanel.tsx#L235) | <a id="api-40"></a>[`createCredential`](../apps/web/src/lib/api.ts#L377) | [`POST /api/models/credentials`](../apps/server/src/routes/models.ts#L404) | 校验管理权限和出口 URL，创建加密凭据与模型端点。[`createProviderCredential`](../apps/server/src/models/credentials-service.ts#L63) |
| [ModelProviderPanel:272](../apps/web/src/components/ModelProviderPanel.tsx#L272) | <a id="api-41"></a>[`startOpenRouterOAuth`](../apps/web/src/lib/api.ts#L379) | [`POST /api/models/openrouter/start`](../apps/server/src/routes/models.ts#L292) | Redis 暂存 OAuth 状态，生成 OpenRouter 授权地址 |
| [ModelProviderPanel:234](../apps/web/src/components/ModelProviderPanel.tsx#L234) | <a id="api-42"></a>[`updateCredential`](../apps/web/src/lib/api.ts#L387) | [`PATCH /api/models/credentials/:id`](../apps/server/src/routes/models.ts#L453) | 校验凭据管理权限，更新配置和规范化端点。[`upsertNormalizedEndpoints`](../apps/server/src/models/credentials-service.ts#L25) |
| [ModelProviderPanel:287](../apps/web/src/components/ModelProviderPanel.tsx#L287) | <a id="api-43"></a>[`deleteCredential`](../apps/web/src/lib/api.ts#L392) | [`DELETE /api/models/credentials/:id`](../apps/server/src/routes/models.ts#L530) | 删除可管理的提供商凭据。[`deleteProviderCredential`](../apps/server/src/models/credentials-service.ts#L131)、[`throwServiceError`](../apps/server/src/routes/helpers.ts#L26) |
| [ModelProviderPanel:121](../apps/web/src/components/ModelProviderPanel.tsx#L121) | <a id="api-44"></a>[`testConnection`](../apps/web/src/lib/api.ts#L396) | [`POST /api/models/test-connection`](../apps/server/src/routes/models.ts#L612) | 连接提供商并探测模型及能力。[`testModelConnection`](../apps/server/src/models/connection-test.ts#L187) |
| [ModelProviderPanel:139](../apps/web/src/components/ModelProviderPanel.tsx#L139) | <a id="api-45"></a>[`getPricingOverrides`](../apps/web/src/lib/api.ts#L400) | [`GET /api/models/pricing-overrides`](../apps/server/src/routes/models.ts#L543) | 读取用户的模型定价覆盖 |
| [ModelProviderPanel:242](../apps/web/src/components/ModelProviderPanel.tsx#L242) | <a id="api-46"></a>[`putPricingOverride`](../apps/web/src/lib/api.ts#L406) | [`PUT /api/models/pricing-overrides`](../apps/server/src/routes/models.ts#L553) | 按用户、模型、提供商写入单价。[`sanitizePricingOverride`](../apps/server/src/routes/models.ts#L124) |
| [ModelProviderPanel:244](../apps/web/src/components/ModelProviderPanel.tsx#L244) | <a id="api-47"></a>[`deletePricingOverride`](../apps/web/src/lib/api.ts#L419) | [`DELETE /api/models/pricing-overrides/:id`](../apps/server/src/routes/models.ts#L595) | 仅删除本人的指定定价 |
| [UsagePage:139](../apps/web/src/pages/UsagePage.tsx#L139) | <a id="api-48"></a>[`getUsage`](../apps/web/src/lib/api.ts#L426) | [`GET /api/usage`](../apps/server/src/routes/models.ts#L619) | 校验统计范围，按 UTC 日、用户、组织和模型聚合，计算明细与时序 |

### 设备与本地 MCP

| Web 引用 | API 方法 | HTTP 与服务端入口 | 业务效果及主要实现 |
| --- | --- | --- | --- |
| [DeviceMcpAccordion:23](../apps/web/src/components/DeviceMcpAccordion.tsx#L23)、[ChatPage:56](../apps/web/src/pages/ChatPage.tsx#L56)、[DevicesPage:66](../apps/web/src/pages/DevicesPage.tsx#L66) | <a id="api-49"></a>[`getDevices`](../apps/web/src/lib/api.ts#L447) | [`GET /api/devices`](../apps/server/src/routes/devices.ts#L123) | 合并自有与授权设备，补充在线状态和所有者标签。[`listAccessibleDeviceIds`](../apps/server/src/security/access.ts#L211) |
| [useDesktopAutoPair:74](../apps/web/src/lib/useDesktopAutoPair.ts#L74)、[DevicesPage:82](../apps/web/src/pages/DevicesPage.tsx#L82) | <a id="api-50"></a>[`createPairingCode`](../apps/web/src/lib/api.ts#L455) | [`POST /api/devices/pairing-codes`](../apps/server/src/routes/devices.ts#L158) | 生成短时配对码并持久化摘要。[`generateOpaqueCode`](../apps/server/src/lib/crypto.ts#L123)、[`sha256Hex`](../apps/server/src/lib/crypto.ts#L115) |
| [DeviceList:206](../apps/web/src/components/devices/DeviceList.tsx#L206) | <a id="api-51"></a>[`updateDevice`](../apps/web/src/lib/api.ts#L457) | [`PATCH /api/devices/:id`](../apps/server/src/routes/devices.ts#L182) | 校验设备名与重名，更新设备和在线状态。[`updateLiveDeviceName`](../apps/server/src/mcp/device-gateway.ts#L410) |
| [ResourceTransferDialog:77](../apps/web/src/components/ResourceTransferDialog.tsx#L77) | <a id="api-52"></a>[`transferDevice`](../apps/web/src/lib/api.ts#L459) | [`POST /api/devices/:id/transfer`](../apps/server/src/routes/devices.ts#L261) | 验证同组织接收者，事务内更改所有者与共享记录。[`transferResourceSharesOwnerInTx`](../apps/server/src/security/ownership-transfer.ts#L55)、[`updateLiveDeviceOwner`](../apps/server/src/mcp/device-gateway.ts#L435) |
| [DeviceList:221](../apps/web/src/components/devices/DeviceList.tsx#L221)、[auth:98](../apps/web/src/lib/auth.tsx#L98) | <a id="api-53"></a>[`deleteDevice`](../apps/web/src/lib/api.ts#L464) | [`DELETE /api/devices/:id`](../apps/server/src/routes/devices.ts#L434) | 吊销设备并关闭连接。[`closeDeviceConnection`](../apps/server/src/mcp/device-gateway.ts#L496) |
| [DeviceMcpAccordion:39](../apps/web/src/components/DeviceMcpAccordion.tsx#L39)、[DeviceLocalMcpDialog:35](../apps/web/src/components/devices/DeviceLocalMcpDialog.tsx#L35) | <a id="api-54"></a>[`getDeviceLocalMcp`](../apps/web/src/lib/api.ts#L466) | [`GET /api/devices/:id/local-mcp`](../apps/server/src/routes/devices.ts#L365) | 验证设备归属和在线状态，调用守护进程列出本地 MCP。[`callDeviceTool`](../apps/server/src/mcp/device-gateway.ts#L827) |
| [DeviceLocalMcpDialog:65](../apps/web/src/components/devices/DeviceLocalMcpDialog.tsx#L65) | <a id="api-55"></a>[`upsertDeviceLocalMcp`](../apps/web/src/lib/api.ts#L479) | [`PUT /api/devices/:id/local-mcp`](../apps/server/src/routes/devices.ts#L373) | 调用设备工具保存配置并刷新可用工具。[`callDeviceTool`](../apps/server/src/mcp/device-gateway.ts#L827)、[`refreshDeviceLocalMcpTools`](../apps/server/src/mcp/device-gateway.ts#L681) |
| [DeviceMcpServers:54](../apps/web/src/components/devices/DeviceMcpServers.tsx#L54) | <a id="api-56"></a>[`startDeviceLocalMcpOAuth`](../apps/web/src/lib/api.ts#L501) | [`POST /api/devices/:id/local-mcp/:name/oauth/start`](../apps/server/src/routes/devices.ts#L391) | 登记授权中继状态并启动设备端 OAuth。[`registerDeviceOAuthRelayState`](../apps/server/src/mcp/oauth.ts#L238)、[`callDeviceTool`](../apps/server/src/mcp/device-gateway.ts#L827) |
| [DeviceMcpServers:55](../apps/web/src/components/devices/DeviceMcpServers.tsx#L55) | <a id="api-57"></a>[`deleteDeviceLocalMcp`](../apps/web/src/lib/api.ts#L512) | [`DELETE /api/devices/:id/local-mcp/:name`](../apps/server/src/routes/devices.ts#L423) | 删除本地 MCP 配置并刷新工具。[`callDeviceTool`](../apps/server/src/mcp/device-gateway.ts#L827)、[`refreshDeviceLocalMcpTools`](../apps/server/src/mcp/device-gateway.ts#L681) |

### 文件与工作区

| Web 引用 | API 方法 | HTTP 与服务端入口 | 业务效果及主要实现 |
| --- | --- | --- | --- |
| [ChatPage:756](../apps/web/src/pages/ChatPage.tsx#L756)、[WorkspacePage:69](../apps/web/src/pages/WorkspacePage.tsx#L69) | <a id="api-58"></a>[`getWorkspaces`](../apps/web/src/lib/api.ts#L519) | [`GET /api/workspaces`](../apps/server/src/routes/workspaces.ts#L131) | 确保默认工作区，合并资源授权并生成挂载信息。[`listEnrichedWorkspaces`](../apps/server/src/workspaces/service.ts#L36) |
| [ChatPage:761](../apps/web/src/pages/ChatPage.tsx#L761)、[WorkspacePage:241](../apps/web/src/pages/WorkspacePage.tsx#L241) | <a id="api-59"></a>[`createWorkspace`](../apps/web/src/lib/api.ts#L520) | [`POST /api/workspaces`](../apps/server/src/routes/workspaces.ts#L136) | 建立当前用户拥有的工作区。[`createWorkspace`](../apps/server/src/workspaces/service.ts#L51) |
| [ResourceTransferDialog:75](../apps/web/src/components/ResourceTransferDialog.tsx#L75) | <a id="api-60"></a>[`transferWorkspace`](../apps/web/src/lib/api.ts#L522) | [`POST /api/workspaces/:id/transfer`](../apps/server/src/routes/workspaces.ts#L374) | 核对接收者配额并转让所有权，回收相关沙箱。[`assertWorkspaceQuota`](../apps/server/src/storage/quota.ts#L49)、[`evictSandboxesForWorkspace`](../apps/server/src/agent/sandbox-registry.ts#L598) |
| [WorkspacePage:300](../apps/web/src/pages/WorkspacePage.tsx#L300) | <a id="api-61"></a>[`deleteWorkspace`](../apps/web/src/lib/api.ts#L527) | [`DELETE /api/workspaces/:id`](../apps/server/src/routes/workspaces.ts#L368) | 删除工作区并清理存储和挂载。[`deleteWorkspace`](../apps/server/src/workspaces/service.ts#L102) |
| [WorkspacePage:143](../apps/web/src/pages/WorkspacePage.tsx#L143) | <a id="api-62"></a>[`listFiles`](../apps/web/src/lib/api.ts#L531) | [`GET /api/workspaces/:id/files`](../apps/server/src/routes/workspaces.ts#L142) | 校验访问权和前缀，列出对象并合成目录项。[`assertResourceAccess`](../apps/server/src/security/access.ts#L194)、[`loadWorkspaceOrThrow`](../apps/server/src/routes/workspaces.ts#L119) |
| [WorkspaceFileList:51](../apps/web/src/components/workspace/WorkspaceFileList.tsx#L51)、[WorkspacePreview:50](../apps/web/src/components/workspace/WorkspacePreview.tsx#L50)、[WorkspacePreview:51](../apps/web/src/components/workspace/WorkspacePreview.tsx#L51) | <a id="api-63"></a>[`getFileRawUrl`](../apps/web/src/lib/api.ts#L542) | [`GET /api/workspaces/:id/files/raw`](../apps/server/src/routes/workspaces.ts#L252) | 返回带 MIME 和下载策略的原始对象。[`assertResourceAccess`](../apps/server/src/security/access.ts#L194)、[`sendWorkspaceRawBody`](../apps/server/src/routes/workspaces.ts#L219) |
| [WorkspacePreview:54](../apps/web/src/components/workspace/WorkspacePreview.tsx#L54) | <a id="api-64"></a>[`getFileContent`](../apps/web/src/lib/api.ts#L544) | [`GET /api/workspaces/:id/files/content`](../apps/server/src/routes/workspaces.ts#L268) | 读取文件并区分文本、图片与二进制。[`assertResourceAccess`](../apps/server/src/security/access.ts#L194) |
| [WorkspacePage:201](../apps/web/src/pages/WorkspacePage.tsx#L201)、[WorkspacePage:226](../apps/web/src/pages/WorkspacePage.tsx#L226) | <a id="api-65"></a>[`putFileContent`](../apps/web/src/lib/api.ts#L565) | [`PUT /api/workspaces/:id/files/content`](../apps/server/src/routes/workspaces.ts#L342) | 限制大小并检查配额，写对象并使归档及相关技能索引失效。[`assertWorkspaceQuota`](../apps/server/src/storage/quota.ts#L49)、[`invalidateWorkspaceArchive`](../apps/server/src/agent/workspace-archive-cache.ts#L155) |
| [WorkspacePage:262](../apps/web/src/pages/WorkspacePage.tsx#L262) | <a id="api-66"></a>[`deleteFile`](../apps/web/src/lib/api.ts#L581) | [`DELETE /api/workspaces/:id/files`](../apps/server/src/routes/workspaces.ts#L432) | 删除对象并使归档及相关技能索引失效。[`invalidateWorkspaceArchive`](../apps/server/src/agent/workspace-archive-cache.ts#L155)、[`invalidateSkillsIndex`](../apps/server/src/skills/registry.ts#L465) |
| [ChatPage:765](../apps/web/src/pages/ChatPage.tsx#L765) | <a id="api-67"></a>[`uploadAttachment`](../apps/web/src/lib/api.ts#L586) | [`PUT /api/workspaces/:id/files/content`](../apps/server/src/routes/workspaces.ts#L342) | 上传附件，复用工作区文件写入与配额检查。[`assertWorkspaceQuota`](../apps/server/src/storage/quota.ts#L49)、[`invalidateWorkspaceArchive`](../apps/server/src/agent/workspace-archive-cache.ts#L155) |

### 云 MCP 与技能

| Web 引用 | API 方法 | HTTP 与服务端入口 | 业务效果及主要实现 |
| --- | --- | --- | --- |
| [McpServerSection:45](../apps/web/src/components/McpServerSection.tsx#L45) | <a id="api-68"></a>[`getMcpServers`](../apps/web/src/lib/api.ts#L607) | [`GET /api/mcp/servers`](../apps/server/src/routes/mcp.ts#L61) | 按个人共享或组织范围读取服务器，补充 OAuth 连接状态。[`listSharedResourceIds`](../apps/server/src/security/access.ts#L463)、[`listUserConnectedOAuthServerIds`](../apps/server/src/mcp/oauth.ts#L508) |
| [McpServerSection:63](../apps/web/src/components/McpServerSection.tsx#L63) | <a id="api-69"></a>[`createMcpServer`](../apps/web/src/lib/api.ts#L609) | [`POST /api/mcp/servers`](../apps/server/src/routes/mcp.ts#L99) | 校验组织和出口 URL，加密配置并创建云 MCP。[`createCloudMcpServer`](../apps/server/src/mcp/service.ts#L19) |
| [McpServerSection:93](../apps/web/src/components/McpServerSection.tsx#L93) | <a id="api-70"></a>[`startMcpOAuth`](../apps/web/src/lib/api.ts#L619) | [`POST /api/mcp/:id/oauth/start`](../apps/server/src/routes/mcp.ts#L128) | 解析有效角色并启动服务端中继 OAuth。[`startMcpOAuth`](../apps/server/src/mcp/oauth.ts#L153) |
| [McpServerSection:110](../apps/web/src/components/McpServerSection.tsx#L110) | <a id="api-71"></a>[`deleteMcpServer`](../apps/web/src/lib/api.ts#L624) | [`DELETE /api/mcp/servers/:id`](../apps/server/src/routes/mcp.ts#L206) | 验证管理权限并删除云 MCP。[`deleteCloudMcpServer`](../apps/server/src/mcp/service.ts#L45)、[`throwServiceError`](../apps/server/src/routes/helpers.ts#L26) |
| [ChatPage:86](../apps/web/src/pages/ChatPage.tsx#L86)、[McpPage:65](../apps/web/src/pages/McpPage.tsx#L65) | <a id="api-72"></a>[`getSkills`](../apps/web/src/lib/api.ts#L628) | [`GET /api/skills`](../apps/server/src/routes/skills.ts#L69) | 从默认工作区的技能索引读取列表。[`listWorkspaceSkills`](../apps/server/src/skills/registry.ts#L711) |
| [McpPage:170](../apps/web/src/pages/McpPage.tsx#L170) | <a id="api-73"></a>[`createSkill`](../apps/web/src/lib/api.ts#L635) | [`POST /api/skills`](../apps/server/src/routes/skills.ts#L122) | 检查技能 ID，写入技能文件并刷新索引。[`formatSkillDoc`](../apps/server/src/routes/skills.ts#L41)、[`invalidateSkillsIndex`](../apps/server/src/skills/registry.ts#L465) |
| [McpPage:162](../apps/web/src/pages/McpPage.tsx#L162) | <a id="api-74"></a>[`updateSkill`](../apps/web/src/lib/api.ts#L641) | [`PATCH /api/skills/:id`](../apps/server/src/routes/skills.ts#L158) | 解析旧文件，合并元数据和正文并写回。[`invalidateSkillsIndex`](../apps/server/src/skills/registry.ts#L465) |
| [McpPage:114](../apps/web/src/pages/McpPage.tsx#L114) | <a id="api-75"></a>[`getSkillDetail`](../apps/web/src/lib/api.ts#L655) | [`GET /api/skills/:id`](../apps/server/src/routes/skills.ts#L96) | 读取并解析技能全文 |
| [McpPage:127](../apps/web/src/pages/McpPage.tsx#L127) | <a id="api-76"></a>[`resetBuiltinSkill`](../apps/web/src/lib/api.ts#L657) | [`POST /api/skills/builtin/:id/reset`](../apps/server/src/routes/skills.ts#L215) | 从内置模板恢复一个技能。[`resetBuiltinSkill`](../apps/server/src/skills/registry.ts#L574) |
| [McpPage:142](../apps/web/src/pages/McpPage.tsx#L142) | <a id="api-77"></a>[`resetAllBuiltinSkills`](../apps/web/src/lib/api.ts#L662) | [`POST /api/skills/builtin/reset-all`](../apps/server/src/routes/skills.ts#L229) | 恢复全部内置技能。[`resetAllBuiltinSkills`](../apps/server/src/skills/registry.ts#L594) |
| [McpPage:191](../apps/web/src/pages/McpPage.tsx#L191) | <a id="api-78"></a>[`deleteSkill`](../apps/web/src/lib/api.ts#L667) | [`DELETE /api/skills/:id`](../apps/server/src/routes/skills.ts#L193) | 清理技能目录并记录内置技能删除状态。[`markBuiltinSkillDeleted`](../apps/server/src/skills/registry.ts#L613)、[`invalidateSkillsIndex`](../apps/server/src/skills/registry.ts#L465) |

### 自动化

| Web 引用 | API 方法 | HTTP 与服务端入口 | 业务效果及主要实现 |
| --- | --- | --- | --- |
| [SettingsMemory:44](../apps/web/src/components/settings/SettingsMemory.tsx#L44)、[AutomationsPage:14](../apps/web/src/pages/AutomationsPage.tsx#L14) | <a id="api-79"></a>[`getAutomations`](../apps/web/src/lib/api.ts#L673) | [`GET /api/automations`](../apps/server/src/routes/automations.ts#L99) | 并行读取心跳、梦境、计划、Webhook 和最近运行。[`decorateCronJobsForModel`](../apps/server/src/scheduler/automation-helpers.ts#L546) |
| [HeartbeatCard:66](../apps/web/src/components/automations/HeartbeatCard.tsx#L66) | <a id="api-80"></a>[`putHeartbeat`](../apps/web/src/lib/api.ts#L683) | [`PUT /api/automations/heartbeat`](../apps/server/src/routes/automations.ts#L141) | 持久化心跳偏好并同步调度。[`syncHeartbeatSchedule`](../apps/server/src/scheduler/boss.ts#L208) |
| [DreamCard:35](../apps/web/src/components/automations/DreamCard.tsx#L35) | <a id="api-81"></a>[`putDream`](../apps/web/src/lib/api.ts#L685) | [`PUT /api/automations/dream`](../apps/server/src/routes/automations.ts#L155) | 写梦境配置，根据用户时区同步调度。[`syncDreamSchedule`](../apps/server/src/scheduler/boss.ts#L229) |
| [CronsWebhooks:275](../apps/web/src/components/automations/CronsWebhooks.tsx#L275) | <a id="api-82"></a>[`createCron`](../apps/web/src/lib/api.ts#L687) | [`POST /api/automations/crons`](../apps/server/src/routes/automations.ts#L174) | 创建定时任务并同步调度。[`createCronJob`](../apps/server/src/scheduler/cron-service.ts#L24)、[`throwServiceError`](../apps/server/src/routes/helpers.ts#L26) |
| [CronsWebhooks:326](../apps/web/src/components/automations/CronsWebhooks.tsx#L326)、[CronsWebhooks:340](../apps/web/src/components/automations/CronsWebhooks.tsx#L340) | <a id="api-83"></a>[`updateCron`](../apps/web/src/lib/api.ts#L696) | [`PATCH /api/automations/crons/:id`](../apps/server/src/routes/automations.ts#L192) | 更新配置或启停计划。[`updateCronJob`](../apps/server/src/scheduler/cron-service.ts#L66)、[`throwServiceError`](../apps/server/src/routes/helpers.ts#L26) |
| [CronsWebhooks:353](../apps/web/src/components/automations/CronsWebhooks.tsx#L353) | <a id="api-84"></a>[`deleteCron`](../apps/web/src/lib/api.ts#L713) | [`DELETE /api/automations/crons/:id`](../apps/server/src/routes/automations.ts#L205) | 删除定时任务并移除调度。[`deleteCronJob`](../apps/server/src/scheduler/cron-service.ts#L93)、[`throwServiceError`](../apps/server/src/routes/helpers.ts#L26) |
| [CronsWebhooks:635](../apps/web/src/components/automations/CronsWebhooks.tsx#L635) | <a id="api-85"></a>[`createWebhook`](../apps/web/src/lib/api.ts#L717) | [`POST /api/automations/webhooks`](../apps/server/src/routes/automations.ts#L212) | 生成并保护 Webhook 密钥，返回调用信息。[`generateToken`](../apps/server/src/lib/crypto.ts#L119)、[`sha256Hex`](../apps/server/src/lib/crypto.ts#L115) |
| [CronsWebhooks:650](../apps/web/src/components/automations/CronsWebhooks.tsx#L650) | <a id="api-86"></a>[`updateWebhook`](../apps/web/src/lib/api.ts#L719) | [`PATCH /api/automations/webhooks/:id`](../apps/server/src/routes/automations.ts#L240) | 仅更新允许修改的 Webhook 字段。[`buildWebhookUpdatePatch`](../apps/server/src/scheduler/automation-helpers.ts#L791)、[`sanitizeWebhook`](../apps/server/src/routes/automations.ts#L84) |
| [CronsWebhooks:661](../apps/web/src/components/automations/CronsWebhooks.tsx#L661) | <a id="api-87"></a>[`deleteWebhook`](../apps/web/src/lib/api.ts#L724) | [`DELETE /api/automations/webhooks/:id`](../apps/server/src/routes/automations.ts#L264) | 移除本人的入站 Webhook |

### 组织、成员与授权

| Web 引用 | API 方法 | HTTP 与服务端入口 | 业务效果及主要实现 |
| --- | --- | --- | --- |
| [OrganizationsPage:61](../apps/web/src/pages/OrganizationsPage.tsx#L61)、[UsagePage:133](../apps/web/src/pages/UsagePage.tsx#L133) | <a id="api-88"></a>[`getOrganizations`](../apps/web/src/lib/api.ts#L730) | [`GET /api/organizations`](../apps/server/src/routes/organizations.ts#L167) | 连接成员与组织表，返回本人角色 |
| [OrganizationsPage:107](../apps/web/src/pages/OrganizationsPage.tsx#L107) | <a id="api-89"></a>[`createOrganization`](../apps/web/src/lib/api.ts#L731) | [`POST /api/organizations`](../apps/server/src/routes/organizations.ts#L183) | 事务内写组织和初始所有者。[`slugify`](../apps/server/src/routes/organizations.ts#L158) |
| [OrganizationsPage:149](../apps/web/src/pages/OrganizationsPage.tsx#L149) | <a id="api-90"></a>[`updateOrganization`](../apps/web/src/lib/api.ts#L733) | [`PATCH /api/organizations/:id`](../apps/server/src/routes/organizations.ts#L213) | 管理员或所有者更新组织名 |
| [OrganizationsPage:165](../apps/web/src/pages/OrganizationsPage.tsx#L165) | <a id="api-91"></a>[`deleteOrganization`](../apps/web/src/lib/api.ts#L738) | [`DELETE /api/organizations/:id`](../apps/server/src/routes/organizations.ts#L237) | 所有者删除组织 |
| [OrganizationsPage:128](../apps/web/src/pages/OrganizationsPage.tsx#L128)、[SetupPage:180](../apps/web/src/pages/SetupPage.tsx#L180) | <a id="api-92"></a>[`joinOrganization`](../apps/web/src/lib/api.ts#L742) | [`POST /api/organizations/join`](../apps/server/src/routes/organizations.ts#L248) | 事务内消费有效邀请码并建立成员关系 |
| [OrgMembersGroups:175](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L175) | <a id="api-93"></a>[`createOrgInvite`](../apps/web/src/lib/api.ts#L747) | [`POST /api/organizations/:id/invites`](../apps/server/src/routes/organizations.ts#L338) | 按角色生成限时邀请。[`generateOpaqueCode`](../apps/server/src/lib/crypto.ts#L123) |
| [OrgMembersGroups:60](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L60) | <a id="api-94"></a>[`getOrgMembers`](../apps/web/src/lib/api.ts#L752) | [`GET /api/organizations/:id/members`](../apps/server/src/routes/organizations.ts#L361) | 校验成员身份，联查成员与用户资料 |
| [OrgMembersGroups:71](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L71) | <a id="api-95"></a>[`getOrgGroups`](../apps/web/src/lib/api.ts#L754) | [`GET /api/organizations/:id/groups`](../apps/server/src/routes/organizations.ts#L382) | 查询组织群组和人数 |
| [OrgMembersGroups:190](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L190) | <a id="api-96"></a>[`createOrgGroup`](../apps/web/src/lib/api.ts#L756) | [`POST /api/organizations/:id/groups`](../apps/server/src/routes/organizations.ts#L658) | 验权后创建群组 |
| [OrgMembersGroups:203](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L203) | <a id="api-97"></a>[`deleteOrgGroup`](../apps/web/src/lib/api.ts#L761) | [`DELETE /api/organizations/:id/groups/:groupId`](../apps/server/src/routes/organizations.ts#L673) | 删除组织下的群组 |
| [OrgMembersGroups:127](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L127) | <a id="api-98"></a>[`leaveOrganization`](../apps/web/src/lib/api.ts#L766) | [`POST /api/organizations/:id/leave`](../apps/server/src/routes/organizations.ts#L411) | 退出组织，清理群组与相关授权，回收沙箱。[`cleanupMemberOrgShares`](../apps/server/src/routes/organizations.ts#L25)、[`evictSandboxesForUser`](../apps/server/src/agent/sandbox-registry.ts#L619) |
| [OrgMembersGroups:97](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L97) | <a id="api-99"></a>[`updateOrgMemberRole`](../apps/web/src/lib/api.ts#L771) | [`PATCH /api/organizations/:id/members/:userId`](../apps/server/src/routes/organizations.ts#L460) | 校验角色变更并更新成员记录 |
| [OrgMembersGroups:110](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L110) | <a id="api-100"></a>[`removeOrgMember`](../apps/web/src/lib/api.ts#L776) | [`DELETE /api/organizations/:id/members/:userId`](../apps/server/src/routes/organizations.ts#L512) | 移除成员和相关授权，回收沙箱。[`cleanupMemberOrgShares`](../apps/server/src/routes/organizations.ts#L25)、[`evictSandboxesForUser`](../apps/server/src/agent/sandbox-registry.ts#L619) |
| [OrgMembersGroups:87](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L87) | <a id="api-101"></a>[`getOrgGroupMembers`](../apps/web/src/lib/api.ts#L781) | [`GET /api/organizations/:id/groups/:groupId/members`](../apps/server/src/routes/organizations.ts#L571) | 查询指定群组的成员资料 |
| [OrgMembersGroups:153](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L153) | <a id="api-102"></a>[`addOrgGroupMember`](../apps/web/src/lib/api.ts#L787) | [`POST /api/organizations/:id/groups/:groupId/members`](../apps/server/src/routes/organizations.ts#L599) | 检查组织和群组归属，添加成员 |
| [OrgMembersGroups:164](../apps/web/src/components/orgs/OrgMembersGroups.tsx#L164) | <a id="api-103"></a>[`removeOrgGroupMember`](../apps/web/src/lib/api.ts#L792) | [`DELETE /api/organizations/:id/groups/:groupId/members/:userId`](../apps/server/src/routes/organizations.ts#L629) | 移出群组并回收失去授权的沙箱。[`evictSandboxesForUser`](../apps/server/src/agent/sandbox-registry.ts#L619) |
| [ResourceShareDialog:54](../apps/web/src/components/ResourceShareDialog.tsx#L54)、[ResourceTransferDialog:36](../apps/web/src/components/ResourceTransferDialog.tsx#L36) | <a id="api-104"></a>[`getShareTargets`](../apps/web/src/lib/api.ts#L799) | [`GET /api/shares/targets`](../apps/server/src/routes/shares.ts#L36) | 汇总可选组织、群组和同组织用户 |
| [ResourceShareDialog:61](../apps/web/src/components/ResourceShareDialog.tsx#L61) | <a id="api-105"></a>[`getResourceShares`](../apps/web/src/lib/api.ts#L800) | [`GET /api/shares/:resourceType/:resourceId`](../apps/server/src/routes/shares.ts#L90) | 验证共享管理权限，补充共享对象标签。[`canManageResourceShares`](../apps/server/src/security/access.ts#L487)、[`listResourceSharesDetailed`](../apps/server/src/security/access.ts#L593) |
| [ResourceShareDialog:120](../apps/web/src/components/ResourceShareDialog.tsx#L120) | <a id="api-106"></a>[`putResourceShares`](../apps/web/src/lib/api.ts#L809) | [`PUT /api/shares/:resourceType/:resourceId`](../apps/server/src/routes/shares.ts#L108) | 校验目标，事务替换授权，按需回收沙箱并返回最新列表。[`applyResourceShares`](../apps/server/src/workspaces/service.ts#L136) |

### 渠道

| Web 引用 | API 方法 | HTTP 与服务端入口 | 业务效果及主要实现 |
| --- | --- | --- | --- |
| [OrgChannels:135](../apps/web/src/components/orgs/OrgChannels.tsx#L135) | <a id="api-107"></a>[`getOrgChannelsDetailed`](../apps/web/src/lib/api.ts#L822) | [`GET /api/orgs/:orgId/channels`](../apps/server/src/routes/channels.ts#L160) | 验证管理权限，读取渠道连接和镜像绑定。[`requireOrgAdmin`](../apps/server/src/routes/channels.ts#L106) |
| [OrgChannels:196](../apps/web/src/components/orgs/OrgChannels.tsx#L196) | <a id="api-108"></a>[`createOrgChannel`](../apps/web/src/lib/api.ts#L831) | [`POST /api/orgs/:orgId/channels`](../apps/server/src/routes/channels.ts#L205) | 校验并加密机器人配置，刷新连接。[`requireOrgAdmin`](../apps/server/src/routes/channels.ts#L106)、[`normalizeCredentials`](../apps/server/src/routes/channels.ts#L120) |
| [OrgChannels:190](../apps/web/src/components/orgs/OrgChannels.tsx#L190) | <a id="api-109"></a>[`updateOrgChannel`](../apps/web/src/lib/api.ts#L849) | [`PATCH /api/orgs/:orgId/channels/:connectionId`](../apps/server/src/routes/channels.ts#L229) | 合并已有和新凭证，刷新机器人连接。[`requireOrgAdmin`](../apps/server/src/routes/channels.ts#L106)、[`isChannelKind`](../apps/server/src/channels/types.ts#L166) |
| [OrgChannels:217](../apps/web/src/components/orgs/OrgChannels.tsx#L217) | <a id="api-110"></a>[`deleteOrgChannel`](../apps/web/src/lib/api.ts#L867) | [`DELETE /api/orgs/:orgId/channels/:connectionId`](../apps/server/src/routes/channels.ts#L291) | 停止连接并删除机器人。[`requireOrgAdmin`](../apps/server/src/routes/channels.ts#L106) |
| 无调用 | <a id="api-111"></a>[`updateOrgChannelBinding`](../apps/web/src/lib/api.ts#L872) | [`PATCH /api/orgs/:orgId/channels/:connectionId/bindings/:bindingId`](../apps/server/src/routes/channels.ts#L362) | 更新渠道绑定策略，Web 尚未引用这一方法。[`patchBindingPolicy`](../apps/server/src/routes/channels.ts#L316) |
| [SettingsChannels:27](../apps/web/src/components/settings/SettingsChannels.tsx#L27) | <a id="api-112"></a>[`getPersonalChannels`](../apps/web/src/lib/api.ts#L886) | [`GET /api/channels/personal`](../apps/server/src/routes/channels.ts#L383) | 读取个人渠道和已关联身份 |
| [SettingsChannels:95](../apps/web/src/components/settings/SettingsChannels.tsx#L95) | <a id="api-113"></a>[`deletePersonalChannel`](../apps/web/src/lib/api.ts#L893) | [`DELETE /api/channels/personal/:id`](../apps/server/src/routes/channels.ts#L476) | 停止个人渠道，清理微信二维码会话 |
| [SettingsChannels:78](../apps/web/src/components/settings/SettingsChannels.tsx#L78) | <a id="api-114"></a>[`startWechatQr`](../apps/web/src/lib/api.ts#L897) | [`POST /api/channels/wechat/qr`](../apps/server/src/routes/channels.ts#L499) | 申请微信登录二维码。[`sanitizeErrorMessage`](../apps/server/src/channels/types.ts#L238) |
| [SettingsChannels:42](../apps/web/src/components/settings/SettingsChannels.tsx#L42) | <a id="api-115"></a>[`pollWechatQr`](../apps/web/src/lib/api.ts#L902) | [`GET /api/channels/wechat/qr/:sessionId`](../apps/server/src/routes/channels.ts#L513) | 查询扫码状态，成功后刷新渠道连接。[`sanitizeErrorMessage`](../apps/server/src/channels/types.ts#L238)、[`sanitizeChannelConfig`](../apps/server/src/routes/channels.ts#L79) |
| [BindChannelPage:26](../apps/web/src/pages/BindChannelPage.tsx#L26) | <a id="api-116"></a>[`getBindInfo`](../apps/web/src/lib/api.ts#L908) | [`GET /api/channels/bind`](../apps/server/src/routes/channels.ts#L597) | 验证绑定令牌和接收人资格。[`requireValidBindToken`](../apps/server/src/routes/channels.ts#L546)、[`assertCanBindChannelConnection`](../apps/server/src/routes/channels.ts#L562) |
| [BindChannelPage:36](../apps/web/src/pages/BindChannelPage.tsx#L36) | <a id="api-117"></a>[`confirmBind`](../apps/web/src/lib/api.ts#L912) | [`POST /api/channels/bind`](../apps/server/src/routes/channels.ts#L632) | 消费一次性绑定凭证并建立渠道身份。[`requireValidBindToken`](../apps/server/src/routes/channels.ts#L546)、[`assertCanBindChannelConnection`](../apps/server/src/routes/channels.ts#L562) |

### 语音与推送

| Web 引用 | API 方法 | HTTP 与服务端入口 | 业务效果及主要实现 |
| --- | --- | --- | --- |
| [ChatPage:63](../apps/web/src/pages/ChatPage.tsx#L63) | <a id="api-118"></a>[`getVoiceModels`](../apps/web/src/lib/api.ts#L922) | [`GET /api/voice/models`](../apps/server/src/routes/voice.ts#L167) | 枚举可用实时凭据，按提供商映射协议、语音和模型。[`listAccessibleProviderCredentials`](../apps/server/src/security/access.ts#L372) |
| [useVoiceCall:274](../apps/web/src/lib/voice/useVoiceCall.ts#L274) | <a id="api-119"></a>[`startVoiceCall`](../apps/web/src/lib/api.ts#L926) | [`POST /api/voice/calls`](../apps/server/src/routes/voice.ts#L216) | 校验会话与凭据，构建上下文并创建语音会话。[`getMemoryDocuments`](../apps/server/src/memory/service.ts#L152)、[`listMessages`](../apps/server/src/db/conversation-repo.ts#L128) |
| [useVoiceCall:151](../apps/web/src/lib/voice/useVoiceCall.ts#L151) | <a id="api-120"></a>[`appendVoiceTurns`](../apps/web/src/lib/api.ts#L931) | [`POST /api/voice/calls/:id/turns`](../apps/server/src/routes/voice.ts#L360) | 批量持久化语音轮次和工具消息。[`appendMessagesAtomic`](../apps/server/src/db/conversation-repo.ts#L77) |
| [useVoiceCall:330](../apps/web/src/lib/voice/useVoiceCall.ts#L330) | <a id="api-121"></a>[`executeVoiceToolCall`](../apps/web/src/lib/api.ts#L939) | [`POST /api/voice/calls/:id/tool-call`](../apps/server/src/routes/voice.ts#L421) | 校验语音会话并通过工具执行入口调用。[`executeVoiceToolCall`](../apps/server/src/voice/tools.ts#L133) |
| [useVoiceCall:225](../apps/web/src/lib/voice/useVoiceCall.ts#L225) | <a id="api-122"></a>[`getVoiceCallNotices`](../apps/web/src/lib/api.ts#L952) | [`GET /api/voice/calls/:id/notices`](../apps/server/src/routes/voice.ts#L462) | 同步后台任务通知、审批状态和语音活跃时间。[`appendMessagesAtomic`](../apps/server/src/db/conversation-repo.ts#L77)、[`formatBackgroundTaskNotice`](../apps/server/src/agent/background-tasks.ts#L731) |
| [useVoiceCall:193](../apps/web/src/lib/voice/useVoiceCall.ts#L193)、[useVoiceCall:283](../apps/web/src/lib/voice/useVoiceCall.ts#L283)、[useVoiceCall:384](../apps/web/src/lib/voice/useVoiceCall.ts#L384)、[useVoiceCall:407](../apps/web/src/lib/voice/useVoiceCall.ts#L407) | <a id="api-123"></a>[`endVoiceCall`](../apps/web/src/lib/api.ts#L964) | [`POST /api/voice/calls/:id/end`](../apps/server/src/routes/voice.ts#L589) | 结束语音会话并按需唤醒后台运行。[`unregisterActiveVoiceCall`](../apps/server/src/voice/registry.ts#L114)、[`triggerBackgroundWakeupRun`](../apps/server/src/agent/runtime.ts#L1593) |
| [PushNotificationsCard:80](../apps/web/src/components/settings/PushNotificationsCard.tsx#L80) | <a id="api-124"></a>[`getPushConfig`](../apps/web/src/lib/api.ts#L971) | [`GET /api/push/config`](../apps/server/src/routes/push.ts#L25) | 返回 Web Push 配置与公钥。[`getVapidKeys`](../apps/server/src/notifications/web-push.ts#L45) |
| [PushNotificationsCard:103](../apps/web/src/components/settings/PushNotificationsCard.tsx#L103) | <a id="api-125"></a>[`subscribePush`](../apps/web/src/lib/api.ts#L973) | [`POST /api/push/subscribe`](../apps/server/src/routes/push.ts#L31) | 校验推送服务 URL 并保存订阅。[`assertSafeHttpsCredentialUrl`](../apps/server/src/lib/safe-fetch.ts#L86) |
| [PushNotificationsCard:125](../apps/web/src/components/settings/PushNotificationsCard.tsx#L125) | <a id="api-126"></a>[`unsubscribePush`](../apps/web/src/lib/api.ts#L975) | [`DELETE /api/push/subscribe`](../apps/server/src/routes/push.ts#L58) | 删除当前用户的指定订阅 |
| [PushNotificationsCard:142](../apps/web/src/components/settings/PushNotificationsCard.tsx#L142) | <a id="api-127"></a>[`sendTestPush`](../apps/web/src/lib/api.ts#L977) | [`POST /api/push/test`](../apps/server/src/routes/push.ts#L78) | 发送测试推送到已订阅设备。[`sendPushToUser`](../apps/server/src/notifications/web-push.ts#L112) |

## 独立入口及没有直接 Web 方法的路由

| 服务端处理器 | 来源或作用 |
| --- | --- |
| [`GET /ws/device`](../apps/server/src/app.ts#L72) | 设备 WS 握手、工具与状态 |
| [`GET /api/approvals`](../apps/server/src/routes/approvals.ts#L31) | 审批列表，聊天界面随会话快照取得待办 |
| [`POST /api/webhooks/:id`](../apps/server/src/routes/automations.ts#L280) | 外部 Webhook 调用方提交触发事件，验证凭证后入队 |
| [`PATCH /api/orgs/:orgId/channel-bindings/:bindingId`](../apps/server/src/routes/channels.ts#L372) | 渠道绑定策略的另一条路由，当前 Web 没有按钮 |
| [`POST /api/channels/personal`](../apps/server/src/routes/channels.ts#L443) | 个人渠道创建，微信绑定走二维码流程 |
| [`GET /api/runs/:runId/stream`](../apps/server/src/routes/conversations.ts#L583) | 运行事件由 lib/sse.ts 拉取 |
| [`POST /api/desktop-auth/exchange`](../apps/server/src/routes/desktop-auth.ts#L76) | Electron 主进程兑换会话 |
| [`GET /health`](../apps/server/src/routes/health.ts#L22) | 存活探测 |
| [`GET /ready`](../apps/server/src/routes/health.ts#L24) | 就绪探测 |
| [`GET /install.sh`](../apps/server/src/routes/health.ts#L51) | 命令行安装脚本 |
| [`GET /install/ovo.mjs`](../apps/server/src/routes/health.ts#L62) | 守护进程包 |
| [`GET /install/ovo.mjs.sha256`](../apps/server/src/routes/health.ts#L83) | 安装文件校验值 |
| [`GET /privacy`](../apps/server/src/routes/health.ts#L104) | 隐私页面 |
| [`GET /terms`](../apps/server/src/routes/health.ts#L111) | 条款页面 |
| [`GET /api/mcp/oauth/callback`](../apps/server/src/routes/mcp.ts#L162) | 云 MCP 或设备 OAuth 回跳 |
| [`GET /api/avatars/:userId/:filename`](../apps/server/src/routes/me.ts#L163) | 浏览器加载头像 |
| [`GET /api/models/openrouter/callback`](../apps/server/src/routes/models.ts#L325) | OpenRouter 授权回跳 |
| [`GET /api/organizations/:id/channels`](../apps/server/src/routes/organizations.ts#L687) | 组织渠道列表，Web 读取包含绑定详情的另一接口 |
| [`GET /api/attachments/raw`](../apps/server/src/routes/workspaces.ts#L234) | 浏览器用附件链接打开原始对象 |
| [`POST /api/workspaces/:id/files/presign`](../apps/server/src/routes/workspaces.ts#L300) | 工作区签名 URL，当前 Web 走内容和原文接口 |

服务端清单与请求体说明见 [API 合约](API_CONTRACT.md)。方法和路由并非一一对应，多个登录方法共用 Better Auth 入口，附件上传与文件上传也共用写入路由。
