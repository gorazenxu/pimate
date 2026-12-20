# Pimate Changelog

开发日志 / 变更记录。

- 🛠 **Working / Uncommitted** — 当前 working tree 有但还没 commit 的修改
- 📦 **Released** — 已经发版的版本，每个版本下列出本次发版的修改项

每次改代码时，往 🛠 Working 加一条；
commit 时把对应条目挪到对应版本的 📦 Released 下。

---

## 📦 v1.2.14

- 修复切标签、切智能体、恢复会话及等待连接时，输入、图片、停止操作和异步回复可能落到其他会话的问题。发送失败时保留草稿，避免覆盖更新的输入。
- 修复 Pi 分支恢复、凭据刷新、命令执行和会话删除的状态校验。目录编码重名时，按会话头的工作目录区分 Vault。
- 修复 AGY 启动、取消、切换账号和调整模型时旧进程或迟到响应干扰新会话的问题。自动切号仅采用目标时段的实测额度，周额度缓存和估算值单独标注。
- 修复 AGY 历史翻页漏行、恢复失败后丢失未写入的消息和重试状态、长对话导出不完整的问题。
- 修复 DSH 重试时重复显示文字、单个订阅结束影响其他标签、断线选模型未生效，以及恢复会话后无法插入最后一条回复的问题。
- 修复 Pi、AGY 和 DSH 用量统计中的重复计数、归属错误、增量缓存和日期范围问题。AGY 多窗口更新保留各自记录，Orchestrator 明细与本轮用量核对后再拆分。
- 修复快速打开侧栏和连续保存设置时的冲突。应用选区改写前核对笔记、编辑器和原文，保留手动调整的空白和缩进。
- Pi 断线后可在发送时恢复原会话。恢复已有对话时核对会话文件和 Pi 返回的会话 ID，防止文件丢失或被替换后把待发消息发给新对话。切走、编辑草稿或连续按回车也会重新核对发送目标。
- 修复禁用 AGY 时忙碌会话仍能接收新请求、结束后没有切回 Pi 的问题。会话列表优先采用 AGY 实际工作区，避免旧分类覆盖已变更的归属；修复带百分号的路径识别和并发刷新时的重复扫描。
- 修复标签上限和默认模型逐字生效的问题。输入完成后按回车或移开焦点生效，缩减上限后重新打开面板优先保留原先选中的标签。
- 修复旧版密钥跨服务商回退、登录取消后仍等待、迟到的登录响应覆盖新凭据，以及错误提示可能包含服务端返回内容的问题。单条配置损坏不再阻止打开设置或会话列表。
- 保存或移除 Pi 凭据前核对其他窗口的变更。自定义服务商的密钥写入失败时，仅在服务商和凭据均未被他人改动时回退本次配置，避免把旧密钥用于新地址。
- 修复切换账号后额度缓存未刷新、AGY 额度接口只返回部分时段时误判、多个标签同时运行时顶部用量刷新被取消的问题。
- 按当前智能体显示支持的命令，修复 Bash 命令执行失败却显示成功、上下文附件误发及特定图片路径无法从历史恢复的问题。

## 🛠 Working / Uncommitted

---

## 📦 v1.2.13

- 优：AGY Orchestrator 思考强度和执行器选择中显示 CLI 当前默认规划器与执行器，便于识别“CLI 默认”实际使用的配置。

## 📦 v1.2.12

- 修：AGY 切换模型、思考档位或 Orchestrator 规则时改为即时关闭旧空闲子进程（不再同步阻塞等待 6–8 秒重启），并立即关闭模型弹窗；下次发消息时按最终配置启动一次。
- 修：为 AGY 配置变更增加代际校验（`configGeneration`），防止旧进程晚到的 `init` 事件把刚切回的 `Orchestrator` 模型覆盖回普通模型。
- 新：补充 `gemini-helium` 的官方标准 API 单价（\$1.50 / \$7.50 / \$0.075 每百万 tokens），用量明细表正常显示参考费用。
- 新：AGY Orchestrator 会话在用量统计和活动看板中改为流式读取本地 `transcript.jsonl` 的 `PLANNER_RESPONSE` 记录，按实际执行的规划器/执行器子模型（如 Neon / Helium / Hydrogen / Sonnet）拆分 Token 与计价，缺失日志时回退原快照。
- 新：Antigravity CLI Orchestrator 模式支持按会话配置规划器思考强度（Planner Effort）、执行器模型（Executor Model，如 Gemini Helium、Hydrogen、Neon、Claude Sonnet 5.5）及执行器思考强度，通过 `--settings` 注入模型 ID 而不改写全局 CLI `settings.json`。
- 优：Orchestrator 规划器/执行器列表改为完全由实时模型目录驱动，并优化顶部栏与账号额度池匹配（非 3P 统一归入 Gemini 池），未来新增模型无需修改代码即可直接适配。
- 新：Pimate 可直接为当前 AGY 会话执行原生上下文压缩，并在确认写入压缩检查点后提示成功。
- 修：Pi 的 Fork/Clone 历史消息只计一次用量，AGY 的全零快照不再导致重复累计。看板和明细共用缓存命中率公式。

---

## 📦 v1.2.11

- 修：Pi 顶部栏供应商额度查询与 `npx skills` 搜索/安装接入系统代理和 Obsidian 网络层；合并重复的额度请求，减少并发网络调用。
- 修：恢复 Pi 历史时过滤已被 `context_edit` 撤回的失败尝试；重试时恢复 Smart Review 目标，并在会话重载、后台标签切换及 Fork/Clone 重绑时正确维护失败状态提示。

---

## 📦 v1.2.10

- 修：AGY 账号凭据与额度请求使用 Obsidian 网络层，兼容系统代理；为超时请求增加合并与恢复机制，并发刷新额度，同时避免过期状态触发错误切号。
- 修：Pi 在 macOS 下可沿用经过校验的本机 HTTPS 系统代理；请求失败或取消时正确呈现状态，避免误触发 Smart Review，并可安全重试失败回合。

---

## 📦 v1.2.9

- 新：AGY 历史会话支持在右键菜单中确认并删除原始会话。
- 修：Antigravity 连接期间打开模型选择器时正常显示返回的列表，查询失败时结束加载并提示重试。
- 修：切换或移除 AGY 账号时清理并回收空闲的 `agy` 子进程、刷新模型缓存与顶部额度；默认模型更新为 `gemini-4-hydrogen-high`，并在 `resolveLaunchSelection()` 中按实时模型目录校验与回退已下线或无权限的模型。
- 修：AGY 切换思考强度（Effort）同步更新带档位后缀的模型 ID，且弹窗在无缓存加载时显示加载提示、不因后台重连而丢失。
- 优：提升 `agy models` 超时与缓存时长并增加本地磁盘缓存；恢复/切换 AGY 会话时复用已读预览快照避免二次闪烁重绘，同时修复多步工具回合覆盖、`ERROR_MESSAGE` 历史解析及 Carbon/Argon/Orchestrator 顶部额度匹配。

---

## 📦 v1.2.8

- 优：切换智能体时立即显示新对话，旧客户端在后台退出，连接期间提交的草稿在新客户端就绪后发送。
- 修：手动关闭会话标签时立即更新界面，客户端在后台清理，失败时在关闭面板时重试。
- 修：调低会话标签上限时安全关闭空闲客户端，保留当前会话、进行中的任务和未发送的草稿。
- 修：聊天消息移出视图时释放关联的 Markdown 渲染资源。
- 优：AGY 和 DSH 历史按页加载，AGY 翻页保留原始尾部快照。
- 优：限制 Pi RPC 单帧缓冲，减少 Pi 历史索引内存，DSH 用量流式解压并逐行解析。

---

## 📦 v1.2.7

- 修：调低会话标签上限时关闭被移除标签的空闲客户端，保留当前会话、进行中的任务和未发送的草稿。

---

## 📦 v1.2.6

- 优：限制 Pi 会话的内存历史快照和工具结果大小，切换或清空聊天时释放旧的 Markdown 渲染组件。
- 优：大型线性 Pi 会话从本地日志读取历史，分支会话保留原有恢复路径。
- 优：Pi 用量统计从上次读取的字节位置继续扫描，日志截断时重建缓存。
- 修：Pi 进程分块输出时增量缓存数据，进程关闭时释放未完成的缓冲。

---

## 📦 v1.2.5

- 优：切换会话时先更新底栏模型和思考强度。Pi 冷启动先显示本地历史预览，AGY 会话记录未变化时复用已加载的历史。
- 优：AGY 历史列表按文件和目录修改时间缓存，长会话先读取末尾记录，按需加载完整历史。
- 修：恢复 AGY 会话时，在启动前应用对应的模型和思考强度，避免重复重启进程。
- 测：覆盖历史缓存失效、长记录读取、冷启动预览及切换会话的时序。

---

## 📦 v1.2.3

- 修：AGY 额度刷新核对凭据所属账号，切号后迟到的请求不会改写当前账号或覆盖当前额度缓存。
- 修：对话结束后的额度刷新失败时跳过本轮自动切号。

---

## 📦 v1.2.2

- 修：文件右键菜单只使用本次有效选区。编辑器标签和正文链接的菜单忽略侧栏多选。
- 修：断连的 DSH 会话调整思考强度时先恢复会话。Pi 进程退出后保存所选档位供重试，并隔离 Pi 与 DSH 的默认模型设置。
- 修：DSH 用量统计可重建旧版空缓存，扫描暂时失败时保留已有统计。子代理的 Token 与费用继续累计，会话数只统计主会话。
- 修：停止 DSH 时清理待审批事项。关闭 Codex 登录弹窗后忽略迟到的授权结果。
- 修：AGY 日志写入期间仍能查询，写入失败后保留记录供重试。改善从 macOS 桌面启动时的技能命令查找。

---

## 📦 v1.2.1

- 新：新增 DeepSeek Harness（DSH）作为第三引擎，支持本地 CLI 检测、模型选择、会话新建/恢复/切换及流式对话。
- 新：DSH 会话历史和 Token 用量纳入历史恢复、统一模型统计与活动看板。
- 安：DSH 仅通过绑定本机回环地址的 Web 桥接通信；发送前校验会话工作区，并在每轮执行前确认工作区写入与工具审批策略。
- 优：统一 Pi、AGY、DSH 的 CLI 安装状态检查；会话卡显示标题和后台状态。
- 测：新增 DSH 会话协议、权限策略、历史分页、用量解析和费用估算回归覆盖。

---

## 📦 v1.1.33

- 新：用量统计增加活动总览，以热力图和时间视图展示 Token、费用及活跃情况。
- 优：支持按 Pi 和 AGY 筛选用量，改进模型费用估算和模型名称归一化。
- 测：补充看板数据和费用计算回归测试。

---

## 📦 v1.1.32

- 优：AGY 额度优先使用直接接口；Gemini 周额度缺失时通过只读 `/usage` 后台校准，并保留额度窗口的重置时间。
- 修：额度缓存和异步校准按活动账号隔离，切换账号时不串用或写入其他账号的数据。
- 修：长 AGY 对话不再受固定 print-mode 超时限制；客户端销毁时会及时结束等待。
- 优：设置页和顶部额度显示会随账号/校准结果刷新，并在页面关闭时清理监听。

---

## 📦 v1.1.31

- 修：AGY 额度刷新和直接额度同步完成后重新读取最新账号存储，避免异步请求期间的旧快照覆盖并发账号变更；账号已被删除时不再写回。

---

## 📦 v1.1.30

- 新：AGY 设置页支持多账号 OAuth 登录、导入当前账号、额度刷新与账号切换；可启用额度阈值自动切换备用账号。
- 优：顶部状态栏显示输出速度、首字等待状态、Pi/AGY 剩余额度和历史累计 Token。
- 修：静默额度刷新可在下一轮重新运行；移除当前 AGY 账号时会切换到备用账号的实际凭据。
- 测：新增 AGY 账号管理和顶部额度/速度指标回归测试。

---

## 📦 v1.1.29

- 修：AGY 用量统计区分 Pimate 新建与恢复的会话；新建会话首次上报也计入本次用量，避免误按历史基线扣除，计数器重置后按新轮次统计。
- 优：AGY 费用按模型系列合并不同 effort 后缀，补充 Gemini 4、Neon、Argon、Carbon、Orchestrator 和 Claude 4.6 的估算费率及适用日期。
- 修：Gemini 3.8 Flash、Gemini 3.1 Pro 与 Gemini 4 Hydrogen 费率按官方标准价估算；按官方日期处理促销切换。3.1 Pro 用量无法还原单次提示长度时按 ≤200K 档估算。
- 测：新增 usage origin、计数器重置、模型费率和 effort 后缀回归测试。

---

## 📦 v1.1.28

- 优：AGY 模型探测增加 30 秒缓存并合并并发请求，改善 Windows 下的可执行文件解析，减少设置页重复启动 CLI。
- 兼容：解析不同 AGY 套餐返回的 Orchestrator 别名；生成标题时优先使用轻量模型。
- 修：Pi 启动参数、API Key 环境变量映射和凭证更新流程更加稳妥；补强队列清理、自动重试取消、Prompt 完成与进程关闭时序。
- 新：聊天图片支持内置灯箱缩放、拖动和多图浏览；历史恢复 AGY 保存到 Vault 的图片引用。
- 优：统一语言值默认与 provider 图标样式，修正 Bash 模式状态样式；导出笔记包含 AGY 工具调用与结果。
- 测：新增 AGY 模型缓存/Windows 路径、Pi 凭证/生命周期、图片恢复/灯箱与队列中断行为测试。

## 📦 v1.1.27

- 优：Antigravity 模型列表按系列聚合，思考强度跟随当前模型的真实可用档位，支持 `xhigh` / `max` 并识别固定推理预算模型。
- 修：AGY 模型目录不可用时保留已配置模型，不再猜测不存在的模型 ID；切换模型后的会话恢复失败会明确报错。
- 修：Pi 启动等待有效状态响应，模型配置文件按 provider 安全更新，保留其他配置并拒绝覆盖损坏、链接或并发修改的文件。
- 优：Pi/AGY 客户端不可用时仍可打开模型选择器；替换失效客户端模型时保留当前会话。
- 测：覆盖 AGY 模型目录、effort 选择、Pi 文件保护、启动恢复及真实 Pi 合成会话恢复。

---

## 📦 v1.1.26

- 优：切回已加载的 Pi 会话时先显示内存中的历史快照，后台校验并更新当前分支。
- 修：快照按会话和客户端隔离，消息生成、压缩及会话重新绑定时失效，避免跨会话显示。
- 测：新增切换时先显示缓存、再更新为最新历史的行为测试。

---

## 📦 v1.1.25

- 修：AGY 历史刷新按轮次合并尚未落盘的输入和回复，避免切换会话后用户消息被旧日志覆盖。
- 修：日志补齐后在同一轮去重，连续相同输入不合并为一条；缺失回复保留在对应输入之后，不追加到后续轮次末尾。
- 安：保留机制只影响内存历史，不改写 AGY 原生日志，不自动重发请求或重跑工具。
- 测：新增生成中、成功/异常收尾、延迟/部分落盘、重复输入、队列及会话隔离等 17 项行为回归测试。

---

## 📦 v1.1.24

- 修：Pi 图片消息在回复结束刷新、历史恢复及历史分页时恢复原生图片缩略图，不再只显示文字。
- 优：仅在存在有效图片块时隐藏 Pi 自动追加的末尾图片尺寸说明；不修改实际请求和原生历史，保留图片处理失败提示。
- 修：实时回显优先使用 Pi 返回的图片，排队消息复用已有附件行，避免缩略图重复。
- 测：新增图片实时回显、排队确认、纯图片、多图、JSONL/RPC 历史与分页恢复等 10 项行为回归测试。

---

## 📦 v1.1.23

- 兼容：最低 Obsidian 版本由 1.5.0 提升至 1.7.2，与侧栏展开使用的 `workspace.revealLeaf()` 当前 API 定义一致，修正 Community 审核的 `obsidianmd/no-unsupported-api` 阻断项。
- 文档：同步版本映射、开发依赖声明和 README；不改动运行逻辑或已发布版本的记录。
- 检查：发布规则新增 Obsidian API `@since` 与最低版本声明的核对项。

---

## 📦 v1.1.19

- 新：AGY 设置页可选显示 Google 登录邮箱，通过 AGY 官方状态栏数据获取，不读取 OAuth Token。
- 修：macOS/Linux 上账号显示改用系统 Shell 桥接，不再要求 Obsidian 的 PATH 中存在 Node；关闭后可正常重新启用。
- 兼容：识别并迁移旧版账号显示桥接，保留已有自定义状态栏，不覆盖用户配置。
- 测：增加账号桥接启停、邮箱校验与设置恢复测试。

---

## 📦 v1.1.18

- 优：扩展 `@` 上下文选择器，支持常见文本、代码、数据、Office、PDF 和图片文件。
- 安：统一文件类型识别并排除 `.obsidian`、`.trash`、`.git`、`node_modules` 等内部目录，避免内部文件出现在候选列表。
- 测：新增上下文文件筛选、路径规范化和类型图标测试。

---

## 📦 v1.1.17

- 修：OpenAI ChatGPT 订阅 Device Code 登录改为保存 Pi 兼容的 OAuth 凭证格式，补齐 `accountId`，修复 GPT 配置成功后无法使用的问题。
- 修：自动迁移旧版本错误写入的 OAuth 凭证，避免用户重新登录。
- 优：OpenAI ChatGPT 订阅设置项只显示 Device Code 登录入口，不再误显示 API Key 输入框。
- 测：新增 OAuth 凭证解析、迁移和格式校验测试。

---

## 📦 v1.1.16

- 修：Windows 上启动 Pi Coding Agent 时读取 Pi 包声明的 `bin.pi` 入口；兼容 Pi 0.85+ 的 bundled CLI，避免 `@earendil-works/pi-server` 模块缺失导致无法启动。
- 修：兼容全局安装与本地 `node_modules/.bin` 安装的 Pi 路径布局，并保留旧版 Pi 入口回退。
- 修：AGY 回复被内容安全策略拦截时，准确区分为内容安全终止，不再误报为用户停止或可自动重试的连接问题。
- 修：AGY 在错误终态前已返回的 Token 用量会被保留；未返回用量的 AGY 请求显示为未知，而非错误地显示为 0。
- 修：AGY 返回的 Vault 内 `file:///` 链接会转为可点击的 Obsidian 链接，并隐藏 Vault 外的本地绝对路径。

---

## 📦 v1.1.4

- 修：按 Obsidian Community 审核要求，移除源码中的直接 `.style.*` 赋值，统一使用 `setCssProps()`。
- 修：AGY 终态与中断诊断更准确，避免正常完成、远程中断或网络异常被误报为用户主动停止。
- 修：AGY 用量统计将缓存读取单独计入总量和费用，避免与原始 `total_tokens` 重复或漏算。
- 优：优化长任务中工具调用和 Markdown 内容增长时的自动跟随，用户上滑阅读时不强制拉回底部。
- 文档：新增项目级审核红线与发布前检查规则。

---

## 📦 v1.1.5

- 修：AGY 已产生回复内容但终态收尾异常时，保留回复并明确区分“有回复后的收尾异常”与真正的用户停止。
- 修：切换回仍在使用的 AGY 会话时重新读取原生历史，避免最新回复只留在旧的内存快照中。
- 改：Pi 与 AGY 的次数统一按用户提交的请求统计，不再把 Pi 的多个助手用量片段当成多条消息。
- 改：Pi 首次升级统计缓存时自动重建，后续按会话文件增量更新；AGY 不回填旧 transcript。
- 新：从本版本开始记录 Pimate 实际提交的 AGY 请求，失败或没有用量回执的请求也能计数；旧 AGY 快照仍保留用量数据。
- 优：请求数界面统一显示为“请求”，历史 AGY 未回填的说明放入悬停提示，不干扰表格阅读。

---

## 📦 v1.1.3

- 修：AGY stream-json print mode 显式设置 15 分钟等待上限，避免长工具链在默认 5 分钟时被 AGY 提前终止
- 修：将 AGY 等待超时单独识别并提示为“等待本轮响应超时”，不再误报为网络中断
- 优：压缩 AGY 连续工具调用、Thought 和助手消息块的垂直间距，减少长任务日志占用屏幕空间
- 文档：README 页面示意图改为脱敏的通用界面，不包含真实 Vault 信息

---

## 📦 v1.1.2

- 新：AGY 历史会话支持在“当前空间”和“未归属”之间手动调整，提供悬停快捷按钮与右键菜单
- 新：按 Vault 持久化 AGY 会话归属覆盖标记，不删除或修改 AGY 原生历史数据
- 修：补强 AGY 历史会话的工作区校验，避免跨 Vault 误绑定、误恢复和新会话遗漏
- 优：优化 AGY 流中断、停止和进程退出状态处理，保留会话并提供手动重试，不自动重连

---

## 📦 v1.1.1

- 新：引入 Antigravity CLI（AGY）双引擎，支持在 Obsidian 内使用 Google OAuth 登录的 Gemini Agent
- 新：AGY 当前仓库历史视图、历史消息恢复与会话范围筛选
- 新：AGY Token 用量、缓存命中率、费用估算与设置页剩余用量展示
- 新：AGY 会话命名隔离与固定命名会话，降低自动命名对原生历史记录的污染
- 新：AGY 图片附件保存到 Vault 内的 `999agy对话图片` 目录，并以本地路径交给 AGY 读取
- 优：增强 AGY/Pi 进程生命周期、会话切换、历史加载及权限处理
- 优：完善双引擎设置页、会话统计、费用展示和中英文界面

---

## 📦 v1.0.49

- 优：`/skill:name` 展开消息改为紧凑显示
  - 对话气泡只显示技能命令与“已加载技能”状态
  - 完整 `SKILL.md` 内容移入可展开详情，保留检查能力
  - 不改变发送给 Pi 的原始 prompt 与 session 内容
- 优：Slash Command / Skill 补全仅在消息开头的 `/` 触发，确保所选命令会被 Pi 实际执行
- 修：`/reload` 不再发送 Pi 不支持的 `{ type: "reload" }` RPC
  - 通过 Pimate 私有扩展命令调用 Pi 的 `ctx.reload()`，保留当前进程与会话
  - bridge 不可用时安全重启 Pi 并恢复原 session；无法保证恢复时不会销毁当前会话
- 优：Pi session 历史列表不再限制前 200 条
  - session 预览只读取 JSONL 文件前 128KB，并按文件修改时间/大小缓存
  - 恢复会话弹窗取消前 80 条限制
- 修：多会话 tab 输入串台
  - 每个 tab 独立保存草稿、上下文、图片和智能审核状态
  - 发送时锁定当前 tab 对应的 Pi client
  - 异步切换采用最新请求优先，过期切换不会覆盖当前会话状态

---

## 📦 v1.0.48

- 新：深度集成 Pi (earendil-works/pi) 原生核心实用功能
  - 新增可 Fork 的历史节点列表 Modal (`SessionTreeModal`) 与消息卡片 `🌿 Fork` 分支按钮
  - 修：消息卡片 Fork 仅对 Pi `get_fork_messages` 确认的非空 User 提问启用；Assistant 回复、思考过程、工具消息与摘要不提供标准 RPC Fork
  - 修：区分 Fork 成功、Pi 拒绝、扩展取消与通信异常；历史节点列表仅在 Fork 成功后关闭
  - 改：Streaming 时点击「调整方向」会先中断当前回复，再立即按所选消息转向；普通 Enter 发送仍进入 Pi follow-up queue
  - 增加 Header 顶部菜单 `重载扩展与技能 (/reload)` 项，免重启即时刷新本地 extensions 与 skills
  - 优：斜杠 `/` 选单统一展示扩展、Skill 与 Pi 内建 RPC 操作（如 `/compact`、`/model`、`/fork`、`/tree`、`/reload`、`/export`），并支持直接执行
  - 新增对话记录一键导出为 Obsidian Vault Markdown 笔记 (`Pimate Export YYYY-MM-DD HH-MM-SS.md`)
  - 详细说明文档参见 `docs/RELEASE_NOTES_PI_INTEGRATION.md`

---

## 📦 v1.0.47 (unreleased)

- 修：同步 npm `package-lock.json`，修复 Obsidian Community 审核的 lockfile 过期与依赖安装失败
- 配：发布脚本在版本递增后自动同步 npm lockfile，避免后续发版再次失配

---

## 📦 v1.0.46 (unreleased)

- 新：新建会话首次发送消息后可自动生成标题
  - 设置页新增「自动起标题」开关，默认开启
  - 通过独立的无会话 Pi 请求生成简短标题，不写入主会话历史
  - 手动标题始终优先；统一规范化会话路径，兼容 Windows 路径大小写与分隔符差异
- 修：加载更早历史消息时按时间顺序前插，并保持当前阅读位置稳定
- 修：Z.ai 国内 Coding Plan provider 改用 `zai-coding-cn` 与专用 `ZAI_CODING_CN_API_KEY`，避免与通用 Z.ai provider 混用

---

## 📦 v1.0.45 (unreleased)

- 优(model-sync): 以 Pi getState() 作为权威数据源，思考档位弹窗按 thinkingLevelMap 动态渲染
  - PiAgentClient 新增 PiModel/PiAgentState/AvailableModelsResult/SetModelResult 类型；sendCommand<T> 泛型化
  - 新增 syncSeq 单调计数器，废弃过时 getState() 响应；废弃旧 piModelMeta local 类型，改用 Pi 返回的 PiModel
  - updateActiveTabModel 改以 setModel RPC 响应中的 Pi 确认状态写入 tab/settings，避免 local 值与 Pi clamp 结果不一致
  - 新增 syncTabStateFromPi() 统一同步入口，替代散落在各处的局部写入
  - thinking_level_changed / model_changed 事件触发 syncTabStateFromPi() 权威同步
  - 设置页 provider/model/effort 联动改走 updateActiveTabModel 统一入口，catch setModel 异常防崩溃
  - 思考档位弹窗不再用静态硬编码列表，改为从 model.thinkingLevelMap keys 动态渲染；非推理模型显示 informational 行
  - getStaticLevelDescription() 提供已知档位的中英文 label 映射
  - **fix**：档位选项从已知基础档位出发再按 thinkingLevelMap 覆盖，避免空 map 时无选项；新增 max 档位；已知档位 label 更精确（最低/较低/中等/较高/极高/极限）
  - **fix**：移除弹窗中的 auto 入口，简化为只列 Pi 实际支持的档位；getEffortPopupOptions 返回类型去 auto

---

## 📦 v1.0.42 (unreleased)

- 新：智能审核（Smart Review）—— Agent 长任务自检与自动继续
  - 设置页新增开关 + 最大自动继续次数（1-10，默认 3）；footer 栏「审/Review」按钮一键切换
  - `message_end` 后插件用规则自检最后一条 assistant 文本：done markers（已完成/测试通过/LGTM 等）放行；continue markers（未完成/我将/还需要/failed 等）触发自动继续
  - `getSmartReviewPrompt()` 在 system prompt 注入「完成后请明确回复 Done」指令
  - `buildSmartReviewContinuePrompt()` 构造续接指令：提醒原始目标 + 要求立刻执行而非复述
  - 最多自动继续 N 轮后停止，中止时清空状态；`abort()` 时也重置
  - 中英文 prompt 模板

---

## 📦 v1.0.41 (unreleased)

- 优：@ 提及弹窗改为评分排序
  - 引入 `MentionEntry` 统一类型（替代之前 `TFile[] as any`）
  - `scoreMentionMatch`：精确 1000 / 名前缀 800 / 路径前缀 700 / 名字包含 600 / 路径包含 400
  - 加分：当前打开文件 +100、文件夹 +20
  - 二级排序：分数 → 路径短优先 → 字典序
  - 结果数 12 → 20
  - 文件项新增完整路径副标题（文件夹不显示避免重复）
  - 入口 `insertMentionSelection` 显式 narrow `entry.file` / `entry.folder`，去除 `!` non-null 断言

---

## 📦 v1.0.40 (unreleased)

- 优：Token Usage 统计加入增量缓存
  - 拆 `scanUsageRange` 为 `scanUsageIncremental` + `aggregateUsage`：先按文件 mtime/size 复用缓存，只解析新增行；按时间范围过滤在内存里做
  - 缓存写到 `~/.pi/agent/usage-cache.json`，按文件记录 `processedLines`，下次启动接着追加；文件截断/轮转（size 变小）触发全量重建
  - 删除过的 session 文件不清理 records（历史保留参与统计）
  - 切时间预设只调 `render()`，避免重复扫盘

---

## 📦 v1.0.39 (unreleased)

- 修：思考过程状态丢失与显示缺陷
  - **症状**：切换 Tab 或热切换历史会话后，支持 thinking 的模型（如 MiniMax-M3）思考状态莫名变回 `off`；流式思考过程默认折叠收起不可见
  - **根因**：
    - `ensureTabClient` 在 Tab 进程已运行时直接 return，跳过 preferences 对齐，导致切换后前后端状态脱节
    - `switchSession` 成功后未重新灌入 preferences，后端重放历史后状态变默认值
    - `thinking_start` 写死 `is-collapsed` 类名，CSS 默认 `display: none`，流式过程被隐藏
  - **修法**：
    - `ensureTabClient` 快速返回前先调用 `applyTabRuntimePreferences(tab)` 强对齐
    - `switchSession` 成功后立即 `applyTabRuntimePreferences(active)` 覆盖重放后的默认状态
    - `thinking_start` 移除 `is-collapsed` → 默认展开流式思维
    - `thinking_end` 自动添加 `is-collapsed` → 正文输出时自动折叠
    - 顺手：`persistSessionTabs` 简化过滤（不再要求必须持久化有值的 tab）；`onClose` 清理所有 timer 防泄漏

---

## 📦 v1.0.38 (unreleased)

- 修：添加内置 provider 后焦点跳到自定义 model 列表最后一个 input
  - 原因：`containerEl.querySelectorAll("input[type='password']")` 拿到所有 tab 里的密码框，`.at(-1)` 选中页面上**最后一个**
  - 自定义 provider 区在内置区之后，它的 password input 被误中
  - 修：记录刚添加的 id `justAddedBuiltinId`，渲染时给该行 `settingEl` 加 `data-just-added="true"` 标记，display() 后用该选择器精确定位
  - 兑底：若该 provider 是 OAuth（无 password input），focus 到行内任意 input
- 修：MiniMax 国内 provider 的 env 映射错误导致模型 picker 出现国际 MINIMAX
  - Pi 官方映射是 `minimax -> MINIMAX_API_KEY`、`minimax-cn -> MINIMAX_CN_API_KEY`
  - Pimate 原来把 `minimax-cn` 也映射到 `MINIMAX_API_KEY`，使 Pi 子进程误判国际 `minimax` 已配置
  - 改为 `minimax-cn -> MINIMAX_CN_API_KEY`，对齐 pi-web / pi-ai 行为
- 修：显示思考过程开关默认开启但更新后需手动关开一次才生效
  - 加载配置时规范化 `showThinking`：只有明确保存为 `false` 才关闭，其余缺省/旧值都按开启
  - 设置页切换后通知已打开的 Pimate 视图刷新当前会话消息，避免 UI 状态与聊天渲染不同步

---

## 📦 v1.0.37 (unreleased)

- 配：加 commit message 模板 `.gitmessage`
  - 规范：subject 限定 50 字内、type 前缀（新/修/改/配/样式/清/文档）、body 多行 bullet 列明改了什么
  - 已 `git config commit.template .gitmessage`，以后 `git commit` 不带 -m 会进编辑器带模板
  - 后续 commit 都按多段 body 写
- 配：加 Issue 模板 + README 反馈段
  - `.github/ISSUE_TEMPLATE/bug.md` / `feature.md` / `config.yml`
  - bug 模板：复现步骤 / 预期 / 实际 / 环境（插件 / Obsidian / Pi / 模型） / DevTools console log / 截图
  - config.yml 关闭空 issue、加 contact_links 指向 Pi / Obsidian 插件文档避免噪音
  - README 补 "Reporting Issues" 段，列出反馈前要准备的 6 项信息
- 修：选项 chip 解析器过于激进
  - 原 `parseOptionsFromMessage` 把 `[-*•]` 开头的普通 bullet 也当选项，回复里随手列点就跳出"快速选项"
  - 收紧 regex：只识别显式编号（`1.` / `2)` / `a.` / `一、` 等）
  - 跟踪块位置，限制为「最后一个块」后面**紧跟**的下一行必须是问题
  - 问题须以 `?` / `？` 结尾或含"选哪个"类
  - 排除 `要...吗` yes/no 模式

---

---

## 📦 v1.0.36 (unreleased)

- 改：凭证配置区全面重构 —— 以「内置 vs 自定义」两栏区分
  - 新增 `BUILTIN_PROVIDERS` 清单（与 `pi-ai` env-api-keys 对齐），覆盖 Anthropic / OpenAI / Google / Groq / xAI / OpenRouter / Mistral / Together / Fireworks / NVIDIA / DeepSeek / Z.ai / Kimi / Moonshot / Xiaomi 等 19+ provider
  - 「添加服务商凭证」下拉拆成两栏：栏 1 内置（配 key 即用，含 OAuth），栏 2 自定义（来自 `models.json`）
  - 「默认服务商」下拉动态化：内置 ∪ 自定义，供用户一键切到自己的 zhipu / volcengine-ark 等
  - 新增「自定义 Provider 向导」Modal（`pi-agent-wizard-modal`）：表单输入 provider id / 名称 / baseUrl / API key / 模型列表（多条目），确认后写入 `models.json`
  - 凭证行下展开 `pi-agent-custom-model-list`：列出当前 provider 在 models.json 里实际配置的模型 id（`pi-agent-custom-model-id` / `-name` / `-tag` 样式）
- 配：新增 `sync-plugin.sh` 同步脚本
  - 源仓 `obsidian-pi-agent/` 根目录下的 helper：跑 `npm run build` 后 `cp` 到 vault 插件目录，再用 md5 校验一致性
  - 避免手动 `cp` 遗漏
- 样式：`styles.css` 新增 72 行，自定义 provider 凭证行 + 向导 modal 专用样式
- 修：选项 chip 解析器过于激进
  - 原 `parseOptionsFromMessage` 把 `[-*•]` 开头的普通 bullet 也当选项，回复里随手列点就跳出"快速选项"，给用户造成困扰
  - 收紧 regex：只识别显式编号（`1.` / `2)` / `a.` / `一、` 等）
  - `asksQuestion` 由软标签改为硬性条件：必须含 `?` / `吗` / `请选择`，否则不渲染 chip
  - 保留了 AI 真问"选 A/B/C？"的场景
- 修：选项 chip 仍有误判（`要 commit 吗？` 也会跳）—— 进一步收紧
  - 跟踪每个选项块的位置，限制为「最后一个块」后面**紧跟**的下一行必须是问题
  - 如果列表后还有其他段落 / 表格 / 列表，就不是问选哪个
  - 问题需是「选哪个」式：必须以 `?` / `？` 结尾，或含 `请选择` / `选哪个` / `choose` / `pick` / `select`
  - 排除 `要...吗` yes/no 模式：这种是「是/否」问句，不是选项选择

---

## 📦 v1.0.35

- 新：在设置面板添加"智谱 (Zhipu GLM)"服务商
  - 三个下拉（默认服务商 / 添加服务商 / 自动检测默认模型）都加上 `zhipu`
  - `providerDefaults` 默认模型 `glm-5.2`（Z.ai 最新旗舰，1M 上下文）
  - 国内版端点 `https://open.bigmodel.cn/api/coding/paas/v4`（GLM Coding Plan 专属端点，OpenAI 兼容，`compat.thinkingFormat: deepseek`）
  - 列出 `glm-5.2`（后续精简为只列 `glm-5.2`）
  - 新增 `pi-agent-icon-zhipu` 图标 + 映射规则（按 `zhipu` / `智谱` / `glm` 匹配）

- 修：zhipu 等自定义 provider "面板已配置但实际调不通" —— 打通凭证注入链路
  - 根因：面板填的 key 存 `~/.pi/agent/auth.json`，但 `createClient()` 传的是全局 `settings.apiKey`（非 provider 专属），且 `PiAgentClient` 的 env `keyMap` 不含 zhipu，导致 pi 后端 models.json 的 `$ZHIPU_API_KEY` 解析失败、provider 不可用
  - `PiAgentView.createClient()`：`apiKey` 改为按当前 provider 从 auth.json 读（新增 `readProviderApiKey()`，与 `PiAgentSettings.readApiKey` 同源），回退 `settings.apiKey`
  - `PiAgentClient` env `keyMap` 补 minimax / minimax-cn / siliconflow / zhipu，按 provider 注入对应环境变量
  - 受益：所有在 models.json 用 `$XXX_API_KEY` 鉴权的自定义 provider，面板填 key 即生效，不再依赖单独设系统环境变量

- 修：Pimate 渲染带编号/列表项的 AI 回复时崩溃 —— `parseOptionsFromMessage` 捕获组索引笔误
  - 现象：AI 回复含 `1. xxx` / `a. xxx` / `- xxx` 等列表项时，控制台报 `Cannot read properties of undefined (reading 'trim')`，该条消息渲染异常
  - 根因：正则 `^(?:...)\s+(.+)$` 中 `(?:...)` 是非捕获组，唯一捕获组（选项文本）对应 `m[1]`，但代码写了 `m[2].trim()` —— `m[2]` 恒为 undefined
  - 修复：`m[2]` → `m[1]`（`PiAgentView.ts parseOptionsFromMessage`）

- 修：zhipu（智谱 GLM）端点配错 → GLM Coding Plan 套餐不生效、报 429 余额不足
  - 根因：models.json 里 zhipu `baseUrl` 用了通用端点 `https://open.bigmodel.cn/api/paas/v4`；GLM Coding Plan 必须用专属端点 `https://open.bigmodel.cn/api/coding/paas/v4`，用错会按量扣费、套餐不抵扣 → 账户余额耗尽 → 429
  - 证据：智谱官方文档 `docs.bigmodel.cn/cn/coding-plan/quick-start`「需配置专属 Coding API 端点 `/api/coding/paas/v4` 而非通用端点」；官方 FAQ「报余额不足/扣账号余额是未满足套餐使用条件」
  - 修复：models.json zhipu `baseUrl` → `…/api/coding/paas/v4`
  - 同步：`PiAgentSettings.ts` zhipu hint 更新端点说明（提示通用端点会按量扣费报 429）

---

## 📦 v1.0.34 (unreleased)

- 清：从设置面板的下拉 / 默认值列表 / 自动检测列表里移除"火山引擎 / 豆包 (volcengine)"选项
  - Pi Coding Agent 后端并没有 `volcengine` 这个内置 provider，配置后实际不可用
  - 仅保留 icon 注册名（PiAgentView 里 provider 图标映射），不影响功能
- 新：凭证配置区底部增加提示，引导用户通过 Pimate 对话接入列表外模型
  - "💡 需要接入其他模型？" 提示行，告知可通过已配置的模型提供商与 Pimate 对话让 AI 帮完成接入

---

## 📦 v1.0.33 (2026-06-17)

- 优：新建 / 重启 tab 直接使用全局 settings 的 provider / modelId / thinkingLevel
  - 之前会在 `createAndSwitchTab()` 里继承当前 active tab 的状态，导致 provider 切换后新建 tab 仍跑旧 provider

---

## 📦 v1.0.32 (2026-06-17)

- 修：Obsidian 在 macOS / Linux 上启动 Pi 时提示 `process not running`
  - `~/.local/bin/pi` 是带 `#!/usr/bin/env node` shebang 的 JS shim，Obsidian GUI 环境 `PATH` 没有 Node，导致子进程立刻退出
  - 新增 POSIX 解析：找到 `node`（PATH / Homebrew / `/usr/local/bin`）并把 `pi` 解析到真实 `cli.js`，用 `node cli.js --mode rpc ...` 启动
  - 完整路径的 `piPath`（如 `/Users/.../.local/bin/pi`）也走同一解析逻辑
- 配：新增 `.gitattributes` 固定跨平台换行符
  - 统一 Windows / macOS / Linux 下生成文件与发布关键文件的 LF 行尾
  - 避免 `main.js` / `styles.css` / `manifest.json` 等文件在不同系统 checkout 或 build 后出现无意义 diff
  - 不影响插件运行逻辑

---

## 📦 v1.0.31 (2026-06-11)

- 修：避免模型选择时 provider / modelId 串台
  - 选择模型时同步更新 active tab 与全局 settings，避免出现 `openai-codex + MiniMax-M3` 这类错误组合
  - 新建 tab 会继承当前 tab / 全局的 provider、model、thinking level
  - 启动 Pi client 时优先使用 tab 自己保存的 provider / model / thinking level，而不是只读全局 settings
- 配：MiniMax-M3 国内 provider 改走 Anthropic-compatible 端点
  - `minimax-cn` 改为 `https://api.minimaxi.com/anthropic` + `anthropic-messages`，让 Pi 原生接收 `thinking_start` / `thinking_delta` / `thinking_end`
  - 旧 OpenAI-compatible 端点保留为 `minimax-cn-openai` fallback

---

## 📦 v1.0.30 (2026-06-11)

- 修：pretty / auto 渲染时 fenced code block 边界识别误判
  - 新增 `isInsideUnclosedFence()`，要求 fence 行只有 fence 标记 + 可选语言名，避免 inline ```` ``` ```` / ` ~~~ ` 被误识别
  - 同时支持 ```` ``` ```` 和 `~~~` 两种 fence
  - `renderMarkdownWithCursor()` 改用同一检测，光标与临时闭合 `\n```` ` 补齐基于正确状态
  - auto 模式换行触发 pretty 走同一逻辑，行为一致

---

## 📦 v1.0.29 (2026-06-10)

- 优：auto 模式重写为按行符触发 pretty
  - 文本输出中以 fast（`textContent`）跟手
  - 遇到 `text_delta` 含 `\n` 时立即调一次 `MarkdownRenderer.render`，使段落 / 列表项 / 表格行等 markdown 边界成型为 pretty
  - 停顿 idle 触发作为补充，避免单行长句、表格内不换行等场景不 pretty
  - message_end 仍走原 pretty 收尾，结果一致性不变
- 优：pretty 模式节流频率 80ms → 150ms，给主线程留更多余量
  - 纯 pretty 模式下重渲次数减少约一半，长回复闪烁与卡顿明显改善
  - auto 模式不受影响
  - fast 模式不受影响

---

## 📦 v1.0.28 (2026-06-10)

- 修：切走 tab 时正在流式回复的对话看不见（错过 message_start）
  - 新增 `ensureAssistantStreamMessage()`：遇到 `text_delta` / `thinking_start` / `error` 但当前没有 assistant 卡片时现场创建，继续接流
- 修：切到 streaming tab 时 jsonl 写盘可能滞后，丢失最新 in-flight 消息
  - `loadMessages()` 在 `tab.isStreaming` 时优先走 RPC `getMessages()`，非 streaming 走文件直读
- 优：header 速度 pill 隐藏时不再用 `display:none` 顶开右侧按钮位置
  - 改用 title 自身 `margin-inline-end: auto` 顶 right actions
  - speed pill 只负责内容，layout 不再受隐藏影响
- 修：model / effort 弹窗又写回全局 settings
  - 统一封装 `updateActiveTabModel` / `updateActiveTabThinkingLevel`
  - footer 弹窗、命令面板入口（`showModelSelector` / `showThinkingLevelSelector`）改为只写 `activeTab` + 调用该 tab 自己的 client
  - 启动 / 恢复 tab client 时执行 `applyTabRuntimePreferences(tab)`，把 tab 保存的 model / effort 应用到该 client
- 优：RPC 拉到的消息按 `maxHistoryDisplay` 截最后 N 条，避免大历史切回时一次性渲染过多

---

## 📦 v1.0.27 (2026-06-10)

- 优：实时速度状态按 tab 隔离；切换 tab 后 header 速度面板会按当前 tab 的状态重绘（不再被上一个 tab 残留）
- 修：切回之前生成过的 tab 后看不到速度（之前会再次清空状态）

---

## 📦 v1.0.26 (2026-06-10)

- 修：过滤空 assistant 消息；toolCall-only assistant 只显示工具块，不再显示单独的 `π Pi` 空标签
- 新：header 右侧增加实时输出速度指示（估算 `tok/s`），生成中显示，结束后保留 8 秒

---

## 📦 v1.0.25 (2026-06-10)

- 修：pretty 渲染 / thinking / fast streaming 时自动滚动偶发失效；现在会在内容变高前记录是否贴底，渲染后只对原本贴底的场景强制跟随到底
- 优：assistant 正文 Markdown 渲染前增加轻量容错，只修两类常见格式问题：
  - `文字###标题` → `文字\n\n### 标题`
  - `###A.` / `###第1步` / `###C.暂停` → `### A.` / `### 第1步` / `### C. 暂停`
  - 仅作用于 assistant 正文显示，不修改 session 原文，不处理 tool output，不处理代码块内文本

---

## 📦 v1.0.24 (2026-06-09)

- 改：默认开启“显示思考过程”（`showThinking: true`），保留历史 thinking 块可见
- 改：默认流式渲染模式改为 `pretty`（原版美观体验）

---

## 📦 v1.0.23 (2026-06-09)

### Runtime / tab state

- 修：tab 切换时 model / effort 显示错乱
  - 每个 tab 独立保存 `modelProvider` / `modelId` / `thinkingLevel`
  - 切 tab 只重绘 footer，不下发 `setModel` / `setThinkingLevel`
  - 首次打开插件时从 persisted tabs 恢复 model / effort
- 修：model / effort 弹窗选中项不再使用全局 settings，而是使用当前 active tab 的保存值
- 修：queue 状态（`1 2` 图标）切 tab 后残留
  - 每个 tab 独立保存 `queueCount`
  - 非当前 tab 的 queue 事件只记录状态，不污染当前 UI
  - 切换 tab 时按当前 tab 状态重绘 statusBar

### Conversation UI

- 改：默认开启“显示思考过程”（`showThinking: true`），保留历史 thinking 块可见
- 新：当前会话在历史列表中加高亮标识
  - 紫色竖线
  - `message-square-dot` 图标
  - `Current session` 副标题
  - 位置保持原时间排序，不置顶
- 优：对话区区分 user / assistant
  - user 使用气泡 + 紫色左边 + 右对齐
  - assistant 使用透明通栏 + 灰色细线
  - 隐藏 user 的 `You` 标签
  - assistant 保留 `π Pi` 标签

### Context guard cleanup

- 删：`buildRecentContextGuard()` 不再发送 `<recent_context_guard>` 给后端，避免污染 session 历史
- 新：`stripRecentContextGuard()` 兼容旧历史中的残留显示 / 复制 / 复用

---

## 📦 v1.0.22 (2026-06-08)

- 修：恢复 model popup 中 provider 图标的 brand 色
- 修：queue 清空时 status 没有回到 Ready（per-tab queueCount 跟踪）
- 优：直接读历史 jsonl 文件代替 RPC `get_messages`，大幅提升 5MB+ session 加载速度
- 清：清理 review warnings（safe review / Obsidian scan）
- 修：minAppVersion 兼容的 settings 按钮

## 📦 v1.0.16 (2026-06)

- 修：Obsidian marketplace 自动化 review 反馈的若干问题
- 修：发布版本号去掉 v 前缀（`1.0.16`，不是 `v1.0.16`）

## 📦 v1.0.14

- 新：4 个消息导航按钮（first / prev / next / last），按用户消息维度跳转
- 优：Pi 启动后 `refreshStateDisplay` / `loadAvailableCommands` 改为并行，UI 响应更快
- 修：消息导航按钮的滚动定位改用 `getBoundingClientRect()`，在复杂布局下更稳

## 📦 v1.0.13

- 删：YOLO / Safe Mode 开关（Pi 始终以完整工具集启动，含 git/snapshot 安全网）
- 文档：新增 Security & Permissions 章节，说明 `fs` 与 `child_process` 用途

## 📦 v1.0.12

- 优：Token Usage 弹窗加宽到 `1400px` / `95vw`，单页可看完整统计

## 📦 v1.0.11

- 修：description 文案适配 Obsidian 自动化 review

## 📦 v1.0.10

- 改：从 `Pisidian` 重命名为 `Pimate`（marketplace 校验拒绝 `sidian` 子串）

## 📦 v1.0.9

- 新：More 菜单支持多选
- 优：'current open note' 标签更清晰

## 📦 v1.0.8 (initial release)

- 基础：聊天视图、Pi RPC client、settings、ribbon 图标
- 基础：Pi spawn、OAuth / device-code、history 面板
- 基础：compaction、streaming、inline edit、snippets、`@` mention
- 基础：Token Usage 弹窗
