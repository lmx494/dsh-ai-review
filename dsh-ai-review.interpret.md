# dsh-ai-review interpret
（https://github.com/lmx494/ai-history解读）
## 概览

`dsh-ai-review` 是一个 DSH 本地插件，用于让 agent 在产出交付物后“召唤独立审查员”：由另一个模型按统一协议审查文件或内联文本，返回结构化判定、分级 findings、确定性核验结果，并可选进入裁决循环、存档、采纳声明与 Web 面板查看。项目定位强调“独立上下文 + 协议 + 证据 + 结构化输出”，而不是依赖某个特定裁判模型。参见 `DESIGN.md:6-16`、`docs/guide/README.md:8-18`。

从已读取内容看，它的主要能力包括：

- 注册审查工具与命令：教材列出 `ai_review`、`ai_review_resolve`、`ai_adjudicate`、`ai_review_record` 四个工具，以及 `/review` 命令入口（`docs/guide/01-command-trigger.md:31-36`、`docs/guide/README.md:12-14`）。
- 审查链路：送证、模型解析、OpenAI 兼容单轮调用、JSON 解析、引文反查、两遍审查、Panel 聚合、存档与 JSONL 留痕（`docs/guide/README.md:35-54`）。
- 裁决循环：不合格打回重做，到上限升级给用户，状态落盘到 `~/.dsh/ai-review/adjudications/`（`CHANGELOG.md:7`、`lib/judge.js:1-17`）。
- Web 面板：`client.js` 提供审查记录列表、详情和删除；后端接口位于 `/ai-review/api` 前缀下（`client.js:1-20`、`client.js:81-97`、`CHANGELOG.md:25-33`）。
- 访问控制：面板 API 通过宿主 `connection` 服务做会话鉴权，无法确认身份时 fail-closed（`lib/trust.js:1-23`、`lib/trust.js:119-152`）。

项目明确不是 PR 机器人、自动修复器或 dispatcher 子模块；只给意见，不自动修改被审对象（`DESIGN.md:12-16`、`docs/guide/README.md:14-15`）。

## 结构与职责

### 宿主入口与配置

`index.js` 是 Host 半区入口。文件头阅读地图说明其职责包括配置合并、宿主接线、审查编排、两遍审查、渲染、存档、模型隔离、补证、核验、留痕、文件解析与 LLM 调用（`index.js:1-21`）。

可见部分包含：

- 导出插件名与版本，声明 `inject = ['tools', 'webServer']`（`index.js:37-39`）。
- `DEFAULTS` 配置集合，覆盖网关地址、密钥文件、审查模型、超时、证据预算、两遍审查开关、历史/存档目录、裁决目录与最大尝试次数（`index.js:48-81`）。
- `expandHome`、`loadLocalSettings`、`mergeConfig`：合并默认配置、cordis 传入配置与本机 `settings.json`，仅允许 `DEFAULTS` 中已声明的键覆盖（`index.js:83-115`）。
- `ai_review` 工具的描述、参数 Schema、输出渲染与入口校验；可见部分只到 `execute` 开头（`index.js:119-172`）。
- 文件头阅读地图与 `import` 还显示它依赖 `lib/workspace.js`、`lib/review.js`、`lib/judge.js`、`lib/resolve.js`、`lib/render.js`、`lib/trust.js`、`lib/model-catalog.js` 等模块（`index.js:23-35`）。

需要说明：本次 `index.js` 只读取到第 172 行，后续的工具注册、`/review` 命令、Web API 路由和 `apply()` 不在可见片段中；具体实现需结合 `docs/guide/01-command-trigger.md` 与 `CHANGELOG.md` 的转述理解。

`cordis.patch.yml` 是随仓库分发的插件配置片段：插入 `id: ai-review`、`name: dsh-ai-review`、`enabled: true`，并注释列出可省略的配置项。文件明确说明 `config` 是整行替换而非合并，本机差异配置写到 `~/.dsh/ai-review/settings.json`，且优先级高于仓库配置（`cordis.patch.yml:1-40`）。`.gitignore` 忽略 `settings.json`、`node_modules/` 与 `*.log`（`.gitignore:1-3`）。

### 审查核心库

- `lib/llm.js`：OpenAI 兼容单轮调用，是文档所称的“唯一网络出口”。提供 `Fail` 错误类、`readApiKey`、`chat`；支持 API Key 环境变量优先、超时、宿主中断信号、`temperature` 兼容重试、429/401/403/网络错误分类（`lib/llm.js:1-77`、`docs/guide/README.md:17`）。
- `lib/files.js`：解析 `files`、`plan`、`diff`，读文件时按 `MAX_FILE_READ` 限读，按行加行号；支持 `working`、`staged`、`HEAD` 三种 git diff 关键字（`lib/files.js:1-24`、`lib/files.js:27-46`、`lib/files.js:79-119`、`lib/files.js:122-172`）。
- `lib/review.js`：审查核心编排。可见部分包括 `parseVerdict`、`enforceVerdict`、`evidenceWindows`、`fileEvidence` 开头；文件头说明其能力覆盖异源独立性、证据策略、受控补证、反幻觉核验与 JSONL 留痕（`lib/review.js:1-20`、`lib/review.js:25-95`、`lib/review.js:104-200`）。
- `lib/models.js`：模型家族识别、同源判断、主审查模型解析、Panel 选型（`lib/models.js:10-24`、`lib/models.js:27-58`、`lib/models.js:64-139`）。
- `lib/model-catalog.js`：从网关 `/models` 拉取目录并缓存，把裸名或 `provider/model` 解析成网关认可的模型 id；目录拉取失败时透传（`lib/model-catalog.js:1-11`、`lib/model-catalog.js:19-42`、`lib/model-catalog.js:69-142`）。
- `lib/plan-review.js`：两遍审查的第二遍，按施工说明裁决第一遍 findings；确定性检查撤销/降级必须引用真实 plan 原句，等级只能降不能升，未裁决维持（`lib/plan-review.js:1-13`、`lib/plan-review.js:25-43`、`lib/plan-review.js:95-124`、`lib/plan-review.js:164-233`）。
- `lib/verify.js`：建立证据索引、按文件/行号/引文做反幻觉核验；文件头还说明 `mergePanelVerdicts` 用于多模型结果去重聚合（`lib/verify.js:1-7`、`lib/verify.js:46-73`、`lib/verify.js:93-129`）。
- `lib/json-util.js`：JSON 提取、severity 归一化、无损 JSON 清洗（`lib/json-util.js:7-57`）。
- `lib/history.js`：审查摘要追加写入 JSONL，写入失败静默，不阻断主流程；提供历史统计读取（`lib/history.js:1-7`、`lib/history.js:20-73`）。
- `lib/resolve.js`：审查编号、finding 编号、审查存档、采纳声明校验与追加写入、最近记录查找（`lib/resolve.js:1-14`、`lib/resolve.js:25-100`、`lib/resolve.js:106-213`、`lib/resolve.js:217-244`）。
- `lib/render.js`：审查过程视图、采纳结果视图、记录卡片视图；均为确定性拼接，不调模型（`lib/render.js:1-6`、`lib/render.js:55-121`、`lib/render.js:124-159`、`lib/render.js:169-222`）。

### 裁决循环

`lib/judge.js` 只做循环编排，不复制裁判逻辑，也不新增裁判 prompt；执行者始终是会话模型，插件只裁判、计数、落盘并生成打回简报（`lib/judge.js:1-17`、`judge.js` 对应 `CHANGELOG.md:7`）。

可见部分包括：

- `newRunId` 使用 `crypto.randomBytes` 生成固定 6 位 hex 的 `adj<yyyymmdd>-<rand6>`（`lib/judge.js:26-43`）。
- `saveRun` 先写临时文件再原子 rename；`loadRun` 对损坏或缺失状态 fail-closed；同 `run_id` 续跑用 `withRunLock` 串行化（`lib/judge.js:45-87`）。
- `buildRedoBrief` 按严重度排序，限制条数与约 2400 字符，空 finding 时给出自查提示（`lib/judge.js:93-121`）。
- `escalationOptions` 生成升级选项，不自行加序号；`decision:"accept"` 只能用于已 `escalated` 的运行，且记录来源为 `agent_relayed_unverified`、`human_reviewed: false`（`lib/judge.js:123-131`、`lib/judge.js:204-232`）。
- `_adjudicate` 可见部分处理新建/续跑、落盘失败 `persist_error`、`files` 与 `decision` 互斥、`accept` 写入等（`lib/judge.js:139-233`）。

`passed`、`redo_required`、`escalated` 三分支的完整实现位于本次未读取的 `lib/judge.js` 后续片段；教材给出流程说明（`docs/guide/01-command-trigger.md:16-25`、`docs/guide/01-command-trigger.md:77-82`），`CHANGELOG.md:7-15` 也描述了行为与修复。

### 记录、采纳与渲染

- `lib/resolve.js` 用 `r<8位日期>-<hex>` 生成 `review_id`，给保留项分配 `F1...`、撤销项分配 `W1...`（`lib/resolve.js:24-40`）。
- 审查存档只保留 finding 摘要与引文，不存送审源码全文（`lib/resolve.js:42-58`、`lib/resolve.js:61-84`）。
- 采纳声明由执行方自述：校验 id 是否存在、动作是否合法；未修改/有异议/部分修改缺理由、严重问题未修、声明已修改但未说明改动等会进入 `needs_human`（`lib/resolve.js:106-164`）。
- 采纳记录写入 JSONL 时带 `source: 'author_claim'`、`human_reviewed: false`（`lib/resolve.js:178-213`）。
- `renderReview` 展示结论、硬性要求、裁判、两遍审查过程、保留问题、撤销问题与说明，并故意不在过程视图展示裁判自然语言总评（`lib/render.js:55-121`；`CHANGELOG.md:148-152`）。
- `renderResolution` 展示采纳统计、未写入磁盘警告、逐条处理与人工复核项（`lib/render.js:124-159`）。
- `renderRecordCard` 将审查记录与采纳声明拼成紧凑卡片，不经过模型（`lib/render.js:165-222`）。

`index.js:32` 还导入 `listReviewSummaries`、`recordReviewView`、`deleteReviewRecord`，但本次读取的 `resolve.js` 片段未包含这些函数的完整定义；具体实现从已读取内容无法确定。

### Web 面板与准入

`client.js` 是浏览器端面板：

- 通过 `window.__ModuleLoader__.load` 加载，依赖宿主提供的 `react`，尝试加载 `react-dom`；注释说明挂载点为 `conversation.composer.dock` 与 `sidebar.footer.action`（`client.js:1-20`）。
- API 前缀为 `/ai-review/api`，使用 `fetch` 调用列表、详情与删除接口（`client.js:19-20`、`client.js:81-97`）。
- 列表、详情、删除逻辑在可见片段中：`loadList`、`openDetail`、`onDelete`、`doDelete`；删除采用两步内联确认，避免宿主 webview 禁用 `window.confirm`（`client.js:130-173`）。
- 记录卡片文本按行解析，`renderBold` 用 `**` 分段生成 React 元素，不使用 `innerHTML`，避免把模型输出当 HTML 注入（`client.js:99-115`）。
- 文件头声明 fail-open：面板失败不影响工具与审查流程（`client.js:6`）。

`lib/trust.js` 负责 API 准入：

- 插件路由是长前缀，可能绕过宿主 `/api` 的准入检查，因此需要独立确认“谁在读”（`lib/trust.js:1-8`）。
- 只走宿主 `connection` 服务：优先 `admit(request)` 返回 `{peer}` 或 `{rejection}`；老宿主只有 `requestRejection` 时，放行但给不出身份也会被拒绝为 503；没有 `connection` 服务返回 403；宿主判定抛错或无结论返回 503（`lib/trust.js:10-23`、`lib/trust.js:119-152`）。
- `createRequestGate` 通过 `ctx.inject(['connection', 'connection.authentication'], ...)` 获取合法读取 context，避免新宿主上因未声明 registry 导致 `admit` 抛错、全部浏览器 403（`lib/trust.js:25-33`、`lib/trust.js:90-106`）。
- `admissionFacts` 构造宿主判定需要的 `method/headers/socket/url`（`lib/trust.js:65-79`）。
- `check` 只返回放行/拒绝，拒绝时调用诊断回调但不记录请求头、URL、令牌（`lib/trust.js:39`、`lib/trust.js:153-164`）。

### 文档与配置包

- `DESIGN.md` 是设计稿 v0.2，记录定位、数据流、工具面、输出契约、证据策略、模型解析、配置表、非目标与测试计划（`DESIGN.md:1-183`）。
- `docs/guide/README.md` 是面向项目主人的教材目录，说明章节地图、前置知识与维护方式（`docs/guide/README.md:1-101`）。
- `docs/guide/01-command-trigger.md` 专门解释 `/review` 为什么最终由模型发起工具调用，以及模型能看见什么、计划书要求的软硬两层（`docs/guide/01-command-trigger.md:1-187`）。
- `CHANGELOG.md` 记录 0.8.0 至 Unreleased 的功能与修复，包括面板、准入、模型目录解析、`/review` 命令和裁决循环（`CHANGELOG.md:1-170`）。

## 关键流程与核心逻辑

### 配置合并

`mergeConfig(raw)` 的顺序是：先合并 `DEFAULTS` 与 cordis 传入的 `raw`，再用 `~/.dsh/ai-review/settings.json` 中 `DEFAULTS` 已声明的键覆盖。路径类键会展开 `~`，`reviewerFallbacks` 与 `panelModels` 归一为字符串数组（`index.js:98-115`）。这意味着本机 `settings.json` 优先级高于仓库 `cordis.patch.yml`，与配置文件注释一致（`cordis.patch.yml:3-4`）。

默认配置中 `reviewerModel` 为空，且没有内置第三方默认模型；未配置且调用时未传 `model` 时，`resolveJudgeModel` 会直接报错（`index.js:55-58`、`lib/models.js:64-73`）。

### `ai_review` 工具调用

`ai_review` 的参数 Schema 要求 `goal` 与 `files` 必填，并设置 `additionalProperties: false`；可选参数包括 `plan`、`diff`、`focus`、`must_have`、`model`、`author_model`、`root_dir`、`lookup`、`panel`（`index.js:141-164`）。`execute` 在可见部分再次校验 `goal` 为非空字符串、`files` 为非空数组，这是宿主 Schema 之外的第二层防护（`index.js:169-171`）。

工具描述明确要求：

- 提供 plan 时必须写取舍，否则报错；提供 plan 后走两遍审查，第一遍盲审、第二遍按 plan 裁决（`index.js:119-124`）。
- plan 要与交付物分开传，否则第一遍盲审失效（`index.js:124`）。
- `author_model` 用于同源拦截；仓库内文件或 `root_dir` 可触发受控只读补证（`index.js:125-126`）。
- `panel: true` 只在用户明确要求时使用（`index.js:127`）。
- 需要“不合格打回重做、到上限交用户决定”的闭环时，使用 `ai_adjudicate`，不要只调一次 `ai_review` 就自行声明 fixed 收尾（`index.js:128`）。
- 只给意见，不执行、不修改被审对象（`index.js:129`）。

### `/review` 命令触发链

教材说明 `/review` 命令本身不直接执行审查，而是向会话注入一条 user 消息；模型下一轮看到工具清单与这条指令后，才决定发起 `ai_adjudicate` 工具调用（`docs/guide/01-command-trigger.md:10-25`）。

按教材描述，流程为：

1. 宿主识别 `/review`，把后面原文交给插件 handler（`docs/guide/01-command-trigger.md:45-50`）。
2. 插件拉取网关目录，用 `parseReviewInput` 解析模型名与任务；支持引号包裹的带空格模型名、目录最长前缀匹配、`auto/-/default` 和若干防呆报错（`docs/guide/01-command-trigger.md:49-53`；`CHANGELOG.md:30-33`、`CHANGELOG.md:98-101`）。
3. 生成 `model` 文案，调用宿主 `createUserMessage` 注入带 `source: { kind: 'user' }` 的 user 消息；宿主缺失时用 `randomUUID` 兜底（`docs/guide/01-command-trigger.md:55-71`）。
4. 命令立即返回成功回执，但这不是审查结果（`docs/guide/01-command-trigger.md:74-75`）。
5. 模型下一步调用 `ai_adjudicate`；裁决循环每次尝试内部走完整 `review()`，根据结果返回 `passed`、`redo_required` 或 `escalated`（`docs/guide/01-command-trigger.md:77-82`）。

从已读取的 `index.js` 片段看不到 `parseReviewInput`、命令注册和 `agent.steer` 的具体代码；以上依据教材与变更记录转述。教材也指出 `presentCall` 只影响工具卡 UI，不影响模型输入（`docs/guide/01-command-trigger.md:98`）。

### 文件、plan、diff 送证

`lib/files.js` 的规则：

- 字符串先按路径尝试读取；存在且是文件则读文件；像路径但不存在则报错；多行文本不按路径误判，交给内联文本处理（`lib/files.js:59-67`、`lib/files.js:97-105`）。
- 对象可用 `{path, label}` 读文件，或用 `{text|content, label}` 作为内联文本（`lib/files.js:107-116`）。
- `files` 传成 JSON 字符串数组时会尝试解析，兼容宿主 AI 把数组序列化的情况（`lib/files.js:87-92`）。
- 单文件读取上限 `MAX_FILE_READ = 2_000_000` 字节，超出会截断并追加提示（`lib/files.js:14`、`lib/files.js:27-46`）。
- `numberLines` 给每行加 `N| ` 前缀，供裁判精确引用行号（`lib/files.js:78-83`）。
- `resolvePlan` 对 plan 文本或文件读取后最多保留 8000 字符（`lib/files.js:121-133`）。
- `resolveDiff` 支持 `working/staged/HEAD` 三种 git diff 关键字，也支持 diff 文件路径或内联 diff 文本；空 diff 返回 `empty: true`（`lib/files.js:135-172`）。

### 模型解析与异源隔离

`lib/models.js` 用规则识别常见模型家族，例如 claude、openai、gemini、deepseek、qwen、llama、mistral、grok、glm、kimi、minimax，并把 `swe` 系归入 kimi 家族；未知名称退回归一后的模型标识（`lib/models.js:10-44`）。

`isSameSource` 判断精确相同、归一化后相同或同家族（`lib/models.js:46-58`）。`resolveJudgeModel`：

- 无显式 `model` 且无配置 `reviewerModel` 时报错；
- 未声明 `author_model` 时放行；
- 显式指定模型与作者同源时直接报错；
- 默认模型与作者同源时，从 `reviewerFallbacks` 中找第一个异源备选；找不到则报错（`lib/models.js:64-101`）。

`resolvePanelModels` 从 `panelModels`、`reviewerFallbacks`、`reviewerModel` 选不同家族的模型；找不到第二个异源模型时降级为单模型并在 note 说明，不阻塞执行（`lib/models.js:103-139`）。

`lib/model-catalog.js` 进一步处理网关要求 `provider/model` 的问题：

- `getCatalogIds` 拉取 `GET /models`，成功缓存 5 分钟、失败缓存 30 秒，任何失败返回 `[]`（`lib/model-catalog.js:14-42`）。
- `resolveModelId` 先精确匹配完整 id；带 `/` 时锁定 provider，不存在则报错并给候选；目录未列出的同 provider 模型原样透传；裸名唯一命中自动补 provider，多 provider 命中返回 `alternatives`，唯一模糊子串命中可解析，未命中给相似候选（`lib/model-catalog.js:69-137`）。
- 目录为空时 `resolveModelId` 直接原样返回，因此目录拉取失败不会阻断；但如目录存在而明确 provider 不存在，会抛 `MODEL_NOT_FOUND`（`lib/model-catalog.js:69-72`、`lib/model-catalog.js:85-109`）。
- `splitModelPrefix` 用于从命令输入开头贪心切出可含空格的 ASCII 模型名，剩余为任务（`lib/model-catalog.js:144-173`）。

### 单次审查与解析

`parseVerdict` 从模型文本提取 JSON，校验 `verdict`；缺失 `verdict` 时按 `pass` 与 findings 严重度确定性推导，避免 `ok:true` 但 `verdict:null` 被静默放行；`pass` 仅接受布尔值，否则为 `null`；`confidence` 截到 0-1；findings 按 severity 排序并丢弃空 `msg` 项（`lib/review.js:29-80`）。

`enforceVerdict` 做交叉校正：只要存在 `critical/high` 或 `pass === false`，就把结论强制为 `request_changes`（`lib/review.js:82-95`）。

证据策略由 `evidenceWindows` 与 `fileEvidence` 承担：短文件全文带行号直进 prompt；长文件切窗口，调用摘录员提取与审查重点相关的原文引用；预算/时间不足时降级为头尾或开头片段（`lib/review.js:104-200`）。设计稿描述的证据预算包括：`inlineMaxChars=3000`、窗口约 3600 字、单文件最多 6 窗口、摘录调用总数 20、证据总字符 40000，超预算文件如实标记未送审（`DESIGN.md:73-88`）。

### 两遍审查与反幻觉核验

两遍审查的动机是：第一遍不把施工说明给裁判看，避免作者自述锚定裁判；第二遍只判断第一遍 findings 是否因施工说明而撤销或降级，并提出承诺未兑现的新 findings（`lib/plan-review.js:1-13`）。

确定性保护包括：

- 撤销或降级必须提供 `plan_ref`，且该原句必须真实出现在施工说明中；`quoteInPlan` 允许整句命中或前 20 字命中，前缀至少 6 字（`lib/plan-review.js:164-170`）。
- 非法 id、重复 id、非法状态、缺少有效 `plan_ref` 的撤销/降级都计为 invalid，对应 finding 按维持处理（`lib/plan-review.js:172-191`）。
- 等级只能降不能升；未裁决 finding 按维持处理；被撤销的 finding 进入 `withdrawn`（`lib/plan-review.js:207-233`）。
- 文件头声明 `pass` 由第一遍锁定，施工说明不能把 `must_have` 违规变成通过（`lib/plan-review.js:12`）。
- `checkPlanDeclaration` 要求施工说明中存在“取舍：/权衡：”声明段；标题里仅提及“取舍”不算；写“无/没有/不存在”但过短时提示补原因（`lib/plan-review.js:83-124`）。

反幻觉核验由 `lib/verify.js` 完成：建立送审文件、补证文件、diff、plan 的证据索引；按文件名、basename、绝对路径匹配；引文去掉 `[e]`、行号前缀后，若包含省略号则拆段要求每段都出现；行号容差为 ±2 行，命中窗口算 verified，内容在但不在窗口内算 elsewhere，找不到算 nowhere（`lib/verify.js:42-116`）。`verifyOne` 对未指定文件但 evidence 能命中任一条目时也视为 verified；后续实现被截断（`lib/verify.js:118-129`）。

### 裁决循环

裁决循环的核心约束：

- 执行者始终是会话模型；插件不代跑生成，不直连网关产出交付物（`lib/judge.js:8-12`、`CHANGELOG.md:7`）。
- 裁判失败 `review ok:false` 时 fail-closed，不消耗重做额度（`lib/judge.js:14-15`）。
- 运行状态必须先落盘；目录不可写时返回 `persist_error`，不把不可续跑的 `run_id` 当有效凭据（`lib/judge.js:176-193`、`CHANGELOG.md:12`）。
- 新建运行需要 `goal`；续跑用 `run_id`；`max_attempts` 会被钳到合法范围（`lib/judge.js:143-173`、`lib/judge.js:82`）。
- 打回简报按严重度列出最多 8 条，总长约 2400 字符，单条过长截断；没有 findings 时也给自查提示（`lib/judge.js:89-121`）。
- 升级后的 `decision:"accept"` 只能用于 `escalated` 运行，且不能同时带 `files`；接受记录标注 `source: 'agent_relayed_unverified'`、`human_reviewed: false`（`lib/judge.js:204-232`）。
- `passed` / `redo_required` / `escalated` 的完整分支在本次未读取的 `judge.js` 后续片段；教材与 CHANGELOG 说明其行为（`docs/guide/01-command-trigger.md:16-25`、`CHANGELOG.md:7-15`）。

### 存档、采纳与面板

一次成功审查后，`saveReviewRecord` 把 finding 摘要写入 `reviews/<review_id>.json`；执行方随后通过 `ai_review_resolve` 声明每条 finding 的处理结果。`evaluateResolution` 会统计 `fixed/partially_fixed/not_fixed/disputed/missing`，把未声明、未修改、有异议、部分修改缺理由、严重问题未修等情况列入 `needs_human`（`lib/resolve.js:106-164`）。`resolveReview` 追加写入 `resolutions.jsonl`，行内标明 `source: 'author_claim'` 与 `human_reviewed: false`（`lib/resolve.js:178-213`）。

面板侧通过 `/ai-review/api/records` 拉列表、`/ai-review/api/record?id=` 拉详情、`POST /ai-review/api/records/delete` 删除；删除前需二次点击确认（`client.js:19-20`、`client.js:130-173`、`CHANGELOG.md:25-33`）。面板 API 的访问控制由 `lib/trust.js` 的 `connection` 鉴权承担，未确认身份时不返回记录（`lib/trust.js:119-152`、`CHANGELOG.md:35-48`）。

## 关键配置与依赖

### 配置来源与优先级

配置来源为：

1. `index.js` 的 `DEFAULTS`（`index.js:48-81`）
2. `cordis.patch.yml` 传入的 `config`（`cordis.patch.yml:5-40`）
3. `~/.dsh/ai-review/settings.json` 本机覆盖，只覆盖 `DEFAULTS` 已声明的键（`index.js:90-115`）

`settings.json` 被 `.gitignore` 忽略（`.gitignore:1-3`）。`cordis.patch.yml` 注释说明 `config` 整行替换而非合并，改字段时要写全（`cordis.patch.yml:1-4`）。

### 主要配置项

从 `index.js:48-81` 与 `cordis.patch.yml:8-40` 可见：

| 配置 | 默认/说明 |
|---|---|
| `enabled` | `true`，总开关（`index.js:49`） |
| `baseUrl` | 默认 `http://127.0.0.1:<gateway port>/v1`，端口可由 `DSH_OPENAI_GATEWAY_PORT` 覆盖，否则 8326（`index.js:43-52`） |
| `apiKeyFile` / `apiKey` | 默认读 `~/.dsh/openai-gateway/api-key`；`apiKey` 可直接给（`index.js:53-54`） |
| `reviewerModel` | 默认空；未配置且未传 `model` 时 fail-closed（`index.js:55-58`、`lib/models.js:64-73`） |
| `reviewerFallbacks` | 同源冲突或故障转移池（`index.js:59`、`cordis.patch.yml:17,23`） |
| `panelModels` / `panelSize` | Panel 备选池与目标大小，默认 2（`index.js:60-61`） |
| `reviewTimeoutMs` / `reviewTotalTimeoutMs` / `evidenceTimeoutMs` | 单次裁判、总时限、单窗口摘录超时（`index.js:62-64`） |
| `inlineMaxChars` / `evidenceWindow` / `evidenceMaxWindowsPerFile` / `evidenceTotalCap` / `maxEvidenceCalls` | 证据预算参数（`index.js:65-69`） |
| `maxLookupRounds` | 白名单目录只读补证轮数，0 关闭（`index.js:70`） |
| `planBlindReview` | 默认 true；有 plan 时两遍审查（`index.js:71`） |
| `requirePlan` / `requireTradeoff` | 默认 false / true；`requireTradeoff` 管“传了 plan 必须写取舍”（`index.js:72-73`、`docs/guide/01-command-trigger.md:109-113`） |
| `historyEnabled` / `historyFile` | 默认 true；写入 `~/.dsh/ai-review/history.jsonl`（`index.js:74-75`） |
| `reviewsDir` / `resolutionsFile` | 审查存档与采纳声明路径（`index.js:76-77`） |
| `adjudicationsDir` | 裁决运行状态目录，默认 `~/.dsh/ai-review/adjudications`（`index.js:79`、`cordis.patch.yml:38`） |
| `adjudicateMaxAttempts` | 默认 2，钳 1-5（`index.js:80`、`cordis.patch.yml:39`） |
| `temperature` | 默认 0.2；设为 `null` 则请求不带 temperature（`index.js:50`、`lib/llm.js:50`） |
| `rootDir` | 补证白名单根目录；留空时按显式参数或 git 仓库探测（`index.js:51`、`cordis.patch.yml:30`） |

### 环境变量与外部依赖

已读取内容中明确出现的环境变量：

- `DSH_OPENAI_GATEWAY_PORT`：覆盖默认网关端口（`index.js:43-46`）。
- `DSH_OPENAI_GATEWAY_API_KEY`：优先于 `apiKeyFile`（`lib/llm.js:13-16`）。
- `AI_REVIEW_OFFLINE_CATALOG=1`：测试离线开关，使目录返回空数组（`lib/model-catalog.js:21`）。

网络访问集中在 `lib/llm.js` 的 `fetch` 到 `${baseUrl}/chat/completions`（`lib/llm.js:40-77`），以及 `lib/model-catalog.js` 的 `GET ${baseUrl}/models`（`lib/model-catalog.js:19-42`）。`lib/files.js` 还会在 `diff` 为 `working/staged/HEAD` 时调用 `git diff`（`lib/files.js:135-163`）。

`package.json` 未在本次读取文本中，因此无法从已读取内容确认完整依赖、导出字段或 `dsh` 配置；`client.js` 通过宿主模块加载 `react` 与 `react-dom`（`client.js:12-17`）。

## 使用方式

1. **通过工具审查**：调用 `ai_review`，至少提供 `goal` 与 `files`；`files` 可传文件路径、`{path,label}`、内联文本或 `{text,label}`。建议同时提供 `plan`、`focus`、`must_have`、`author_model`（`index.js:141-164`、`DESIGN.md:32-46`）。
2. **需要闭环时使用裁决循环**：调用 `ai_adjudicate`；新建运行需 `goal`，续跑传 `run_id` 与新 `files`；到上限升级后，只有在用户明确决定后才可传 `decision:"accept"`（`docs/guide/01-command-trigger.md:16-25`、`lib/judge.js:204-232`）。
3. **通过命令触发**：输入 `/review <裁判模型> <任务>`；模型名可用引号包裹；首段为 `auto`、`-`、`default` 或留空时走默认路由（`CHANGELOG.md:32`、`CHANGELOG.md:116`、`docs/guide/01-command-trigger.md:145-149`）。
4. **查看记录**：在界面中打开“审查记录”面板，查看列表与详情；删除需要二次点击确认（`client.js:1-7`、`client.js:150-173`、`CHANGELOG.md:25-33`）。
5. **声明采纳**：执行方处理完 findings 后，用 `ai_review_resolve` 按 `review_id` 与 finding id 声明 `fixed/partially_fixed/not_fixed/disputed`（`lib/resolve.js:1-14`、`lib/resolve.js:106-164`）。
6. **离线验证**：教材给出的命令为 `node test/run.mjs`（`docs/guide/01-command-trigger.md:141-143`、`docs/guide/README.md:18`）。本次 `test/` 目录被截断，具体测试内容无法从已读取内容确定。

## 注意事项与风险

- **快照截断导致无法完整核对**：`index.js` 只读取到 172 行，`client.js`、`lib/judge.js`、`lib/review.js`、`lib/resolve.js`、`lib/render.js`、`lib/verify.js` 均有截断；`scripts/`、`test/` 目录树被截断。`lib/workspace.js` 被 `index.js:15` 导入，但目录树未列出该文件；其实现和是否存在无法从已读取内容确定。`package.json` 未读取，依赖与导出无法确认。
- **测试数量口径不一致**：`CHANGELOG.md:17-19` 的 Unreleased 写“离线测试 124→129 项”，而教材写“当前 137 项”（`docs/guide/README.md:98`、`docs/guide/01-command-trigger.md:142`）。从已读取内容无法确定当前实际测试数，可能是文档与快照不同步。
- **审查结论是建议，不是自动修复**：插件不修改被审对象（`DESIGN.md:14-16`、`docs/guide/README.md:14-15`）。采纳声明是执行方自述，记录中标 `source: 'author_claim'`、`human_reviewed: false`；未修改/有异议/未声明等进入人工复核（`lib/resolve.js:106-164`、`lib/resolve.js:178-213`）。
- **裁决接受来源不可核实**：`decision:"accept"` 由 agent 转达用户决定，插件标注 `agent_relayed_unverified` 与 `human_reviewed: false`，不能冒充人工审定（`lib/judge.js:216-224`、`CHANGELOG.md:7`）。
- **模型未配置或同源时 fail-closed**：没有 `reviewerModel` 且未传 `model` 会报错；显式指定与作者同家族的模型会报错；默认模型同源且无可用 fallback 会报错（`lib/models.js:64-101`）。
- **持久化失败处理不同**：历史记录、审查存档写入失败不会阻断主流程（`lib/history.js:1-7`、`lib/resolve.js:60-84`）；但裁决循环状态无法落盘时返回 `persist_error`，且明确提示不要用该 `run_id` 续跑（`lib/judge.js:176-193`、`CHANGELOG.md:12`）。
- **API 访问不是“本机即放行”**：没有宿主 `connection` 服务返回 403；老宿主给不出身份返回 503；宿主判定异常或无结论返回 503（`lib/trust.js:119-152`）。这比只看 Host/Origin 更严格，也意味着旧宿主或鉴权异常时面板不可用。
- **记录中可能包含被审片段**：虽然审查存档不存源码全文（`lib/resolve.js:42-58`），但 finding 的 `evidence` 与引文可能包含文档片段；`lib/trust.js:6-8` 也明确说审查记录里可能带文档内容，因此需要会话鉴权。
- **输入与预算截断**：单文件读取上限 2MB，超出截断并提示（`lib/files.js:14`、`lib/files.js:27-46`）；plan 最多 8000 字（`lib/files.js:132`）；证据有总字符与窗口预算，超出可能未送审或降级为头尾片段（`DESIGN.md:83-88`、`lib/review.js:175-191`）。
- **模型目录解析的边界**：目录拉取失败时全部原样透传；如果目录可用但显式 provider 不存在，会抛 `MODEL_NOT_FOUND` 并给候选；裸名未命中也会报错，不应静默换成别的模型（`lib/model-catalog.js:69-137`、`lib/model-catalog.js:139-142`）。
- **前端渲染安全**：`client.js` 按行解析 `**` 粗体并生成 React 元素，不使用 `innerHTML`（`client.js:99-115`）；面板失败声明为 fail-open，不影响工具与审查流程（`client.js:6`）。

## 阅读建议

1. 先读 `docs/guide/README.md:1-101`，了解项目边界、主流程地图和章节安排。
2. 再读 `docs/guide/01-command-trigger.md:1-187`，理解 `/review` 只是注入指令，真正执行靠模型调用 `ai_adjudicate`。
3. 读 `DESIGN.md:1-183`，掌握设计目标、输出契约、证据策略和“审查者 ≠ 作者”的硬约束。
4. 读 `cordis.patch.yml:1-40` 与 `index.js:48-115`，核对默认配置、本机 `settings.json` 覆盖顺序和 fail-closed 条件。
5. 读 `lib/models.js`、`lib/model-catalog.js`，理解模型家族隔离与裸名解析。
6. 读 `lib/review.js` 与 `lib/plan-review.js`，理解单次审查、两遍盲审/裁决和确定性保护。
7. 读 `lib/judge.js` 与 `CHANGELOG.md:7-19`，理解裁决循环状态、打回简报、升级与 `persist_error`。
8. 读 `lib/resolve.js`、`lib/render.js`、`lib/history.js`，理解存档、采纳声明、记录卡片与留痕。
9. 读 `lib/trust.js` 与 `client.js`，理解面板 API 的会话鉴权与前端展示边界。
10. 由于快照多处截断，阅读源码时优先按函数名/导出名定位；教材也建议“锚点优先于行号”（`docs/guide/README.md:88-92`）。
