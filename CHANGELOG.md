# Changelog

## [Unreleased]

### Added

- **裁决循环 `ai_adjudicate`**：执行产出 → 异源裁判评判 → 第一次不合格打回重做（`redo_required` + `redo_brief`，带同一 `run_id` 重新提交）→ 到尝试上限（默认 2 次，`max_attempts` 可调 1-5）仍不合格升级给用户决定（`escalated`：停下呈现结论/findings/选项，等用户拍板；agent 不得自行 `decision:"accept"`，接受记录标 `agent_relayed_unverified`、`human_reviewed:false`）。运行状态落盘 `~/.dsh/ai-review/adjudications/`，只传 `run_id` 可只读查询；执行者始终是会话模型（插件只裁判、不代跑生成——曾设想的 `executor_model` 代跑在发布前删除：直连生成的文本接不进会话上下文、文件工具与落盘，产出也取不回来）。`/review` 命令的 steer 已改走该循环，通过后才用 `ai_review_resolve` 声明采纳。

### Fix

- 裁决通过判定 fail-closed：有 `must_have` 时裁判必须显式 `pass:true`（`pass:null` 漏填不再放行），critical/high findings 永不通过
- 裁决状态必须先落盘才能开始（目录不可写直接 `persist_error`、不调用模型），各出口落盘失败如实报错，不再返回不可续跑的 `run_id`
- `newRunId` 改用 `crypto.randomBytes`：旧写法 `Math.random().toString(16)` 会被截掉尾随 0 生成短 id，被自己的 `RUN_ID_RE` 拒之门外
- 续跑传入的 `plan`/`must_have`/`focus`/`author_model`/`max_attempts` 不再静默忽略（显式传入即更新并落盘；升级后调高 `max_attempts` 并随新交付物提交可继续多轮）
- 打回简报按 ~2400 字截断（只截条目边界）；escalated 选项去掉与渲染层叠加的双重序号

### Test

- 离线测试 124 → 129 项（新增：run_id 格式恒定、must_have 下 pass=null 不放行、persist_error 不调模型、只读查询不烧调用、升级后调高上限续跑与 accept 来源标注、resolveModel 转发裁判；`/review` steer 断言改为裁决循环三分支）

## [0.10.5] - 2026-12-11

新增审查记录删除，`/review` 命令的模型名解析放宽。

### Added

- **删除审查记录**：面板列表项点一次进入待确认态，再点才真正删除（防误触，不可恢复）；后端 `POST /api/records/delete`，请求体 `{"id":"r20261211-a1b2c3"}`，只删自己 `~/.dsh/ai-review/` 下的记录，不动被审对象
- 该接口位于 `handleApi` 内、准入闸门之后，与列表/详情接口同一套宿主会话鉴权（见 0.10.4 的 Security 说明），未登录/跨域同样 401/403

### Changed

- **`/review` 命令解析优化**：模型名支持带空格的形式，用引号包裹（如 `/review "Qwen 3.8 Max" 审查这份代码`）；解析器按模型目录做最长前缀匹配，先尝试完整命中、再按空格切分逐段匹配，避免把带空格的名字误拆成多个参数
- 测试从 103 项增加到 **116 项**（覆盖删除接口与模型名解析的边界）

## [0.10.4] - 2026-12-11

面板 API 的准入改成只有一条路：宿主会话鉴权。审查记录里可能带被审文档的片段，所以鉴权不可用时一律拒绝查阅，不再退回复刻围栏。

### Security

- `lib/trust.js` 删掉自建围栏（Host loopback + Origin 同源）兜底，`index.js` 的 `handleApi` 不再保留 `hostAllowed`/`originOk`。判定只剩宿主 `connection` 一条路：
  - `connection.admit` 返回 `{ peer }` → 放行（`peer.principal` 就是身份）
  - 宿主没有 `connection` 服务 → 403（无法确认身份）
  - 闸门没建立起来 → 503
  - 宿主判定抛错、或没给出结论 → 503（fail-closed，不放行）
  - 老宿主（DSH < 0.2.3）只有 `requestRejection`、只给得出"过了/没过"给不出身份 → 503
- 原因：旧围栏只看 Host/Origin、不看登录，等于默认本机任意进程都能读走全部审查记录
- `connection` 仍从 `ctx.inject(['connection', 'connection.authentication'], …)` 拿到的 context 读：新宿主的 `admit` 内部要读 `connection.authentication`，读服务的 context 没声明这个 registry 会抛错，围栏把抛错转成拒绝，结果是所有浏览器全部 403（dshmarket issue #1299）

### Changed

- `ai_review` 的 `model` 参数说明改为「可写裸名（插件自动从网关目录解析 provider），或完整 provider/model」
- `/review` 的 steer 指令区分裸名与完整 id，并要求宿主 AI 原样传入、不要自己猜或改写 provider 前缀

### Test

- 离线测试现为 103 项全绿（`npm test`：注入 mock chat，不联网）。0.10.3 记的 92 项是模型目录与准入改动加入之前的数

## [0.10.3] - 2026-12-07

修复 0.10.2 里一条实际不可达的输入校验分支，并给 0.10.2 引入的 `/review` 改动补上离线测试。

### Fix

- `parseReviewInput`「只写了模型名、没写任务」的提示在 0.10.2 里是死代码：函数开头先 `trim()`，尾部空白已被吃掉，`sp === -1` 必然成立，而那条分支要求 `sp !== -1 && rest === ''`，永远进不去。后果是 `/review deepseek/deepseek-chat` 会把模型 ID 当成任务描述，静默按默认路由去审查一个不存在的目标（白烧一次审查、结论无意义）。改为在 `sp === -1` 分支里用单 token 形态兜住：`/^[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+$/`
- 该提示同时给出两种解读的正确写法（`/review <model> <任务>` 与 `/review auto <任务>`），因为 `src/index.js` 这类单 token 也可能真是用户想审查的文件；无斜杠的单 token（如 `README.md`）仍按任务处理

### Test

- 离线测试 80 → 92 项。新增 12 条：
  - `parseReviewInput` 8 条：空输入只回用法；`auto`/`-`/`default`（含大小写与首尾空白）报缺任务；只写模型名报缺任务并给出两种写法；粘连（漏空格）报错；正常拆分与多空格 trim；纯中文无空格整体当任务；任务内空格与换行原样保留；无斜杠单 token 不被新规则误伤
  - `/review` handler 集成 3 条：断言 steer 消息 `source.kind === 'user'` 且只有 `kind` 一个键（0.10.2 的回归点）、`role`/`id` 形态、指令正文内容；`auto` 时改写「model 留空」；解析失败返回 `error` 且一次都不 steer
  - `loadCreateUserMessage` 宿主分支 1 条：用 `module.registerHooks` 把 `@deepseek-ai/dsh-llm` 打桩，验证拿到宿主实现时直接用、不再自补 id

### Added（补记：0.10.3 已随包发布，但当时没写进 CHANGELOG）

- `lib/model-catalog.js`：把模型名解析成网关认可的 `provider/model`。裸名自动补 provider；未命中抛 `MODEL_NOT_FOUND` 并列相似候选；带 `/` 时锁定该 provider；目录拉取失败时全部原样透传
- `lib/review.js`：显式 `model` 与默认路由/panel 的模型都过一遍解析。显式裸名命中多个 provider 时，provider 失败会换同名其他 provider（换 provider 不换模型）；配置驱动的模型解析失败不阻断审查（原样透传），显式 `model` 解析失败则报错

### Fixed（同上）

- `client.js`：记录面板浮层改用 `ReactDOM.createPortal(overlay, document.body)`。插槽祖先的 `transform` 会让 `position: fixed` 相对插槽而不是视口，面板被挤在底部

> 0.10.3 是从未提交的工作区直接 `npm publish` 的（npm 记录的 gitHead `9c89897` 的树里没有这些改动），所以仓库到 0.10.4 才与已发布内容对齐。

## [0.10.2] - 2026-12-07

修复 `/review` 在宿主 v4 会话格式下指令不被接受的问题，并给命令输入补三处误用提示。

### Fix

- `/review` 的 steer 消息原来写 `source: { kind: 'plugin', plugin: 'ai-review' }`；宿主 v4 会话格式只认 producer-owned source（`user`，或带 form/summary 的 `plugin`），指令因此被丢掉。改为调用宿主的 `createUserMessage()`，`source` 用 `{ kind: 'user' }`（与官方 dsh-plan-mode 的 steer 用法一致）
- `createUserMessage` 改为懒加载（`loadCreateUserMessage()`）：只在 `/review` 真正触发时才 `import('@deepseek-ai/dsh-llm')`，`node test/run.mjs` 这类独立环境加载 `index.js` 时不依赖宿主包；宿主缺该模块时退回 `node:crypto` 的 `randomUUID` 拼一个最小合法 user 消息
- handler 由同步改为 `async`（等待懒加载）

### Change

- `parseReviewInput` 把三处误用从静默兜底改成明确报错：
  - 只写 `auto`/`-`/`default`、没写任务 → 提示缺少任务描述
  - 只写了模型名、没写任务 → 提示缺少任务描述
  - `provider/model` 后直接跟中文（漏了分隔空格）→ 按粘连正则识别出模型名并提示补空格
- 离线测试 80 项，本次改动未新增测试（`parseReviewInput` 此前也没有测试覆盖）

## [0.10.1] - 2026-12-05

### Docs

- README 里 `/review` 的说明与实现对不上：原文写「依赖 `~/.dsh/AGENTS.md` 第七节的提示词约定触发……并非插件代码层注册的独立命令」，但插件自己就注册了这个斜杠命令（`ctx.inject(['commands'], ...)` → `commands.register({name: 'review'})`）。改成如实描述，并说明 `auto`/留空走默认路由
- README 的离线测试数从 64 改成 80（0.10.0 已把测试从 68 项加到 80 项，README 当时没跟上）
- 代码未改，npm 上的行为与 0.10.0 完全一致

## [0.10.0] - 2026-12-05

新增 `/review` 斜杠命令，面板接口改走宿主准入检查。

- `/review <裁判模型> <任务>`：插件自己注册的斜杠命令（`ctx.inject(['commands'], ...)` → `commands.register({name: 'review'})`），handler 用 `agent.steer` 把审查请求交给当前 agent；首段写 `auto`/`-`/`default` 或留空则走插件默认路由。命令名不带斜杠、全部小写
- 面板接口改为走宿主准入检查

- 原因：路由挂在 `/ai-review/api/*` 长前缀下，webServer 最长前缀优先命中，**根本走不到宿主 `/api` 的准入检查**；原来的自建围栏只查 Host loopback + Origin 同源，未登录的浏览器只要同源就能读到审查记录
- 新增 `lib/trust.js`：`createRequestGate()` 优先用宿主 `connection.admit`（老宿主退回 `requestRejection`），宿主调用抛错一律 503 不放行（fail-closed），没有 connection 服务时才退回自建围栏（自 0.10.4 起失效：不再退回 `requestRejection` 与自建围栏，只走宿主会话鉴权，见本文顶部 [0.10.4]）
- 准入判定必须在声明了 `connection` registry 的 context 里读取（否则 `admit` 抛错 → 全部 403，这是 dshmarket issue #1299 记过的坑）
- 复刻宿主 `isTrustedApiRequest` 的判定形状：loopback/trustedHosts、cross-site 拒、Origin 同源、`Origin: null` 拒、Chrome 151+ loopback 无端口按 hostname 匹配
- 实测：未带宿主 cookie 401、跨域 Origin 403、带 cookie 200，与宿主 `/api` 路由行为一致
- 离线测试 68 → 80 项

## [0.9.1] - 2026-12-04

修复面板接口 404。

- 原因：`inject` 只声明了 `tools`，`ctx.webServer` 不可用，路由注册被跳过，`/ai-review/api/*` 落到宿主的 404
- 改为 `inject: ['tools', 'webServer']`；路由注册改用 `ctx.on('dispose')` 释放，并记录已挂载的前缀便于排查

## [0.9.0] - 2026-12-04

新增前端记录面板（`client.js`）——工具结果卡片在 DSH 里默认收起，用户看不到流程，改为由插件自己在界面里展示。

- 挂载点：`conversation.composer.dock`（输入框上方）+ `sidebar.footer.action`，按钮"审查记录"
- 列表：结论、时间、裁判模型、问题数、撤销数、采纳统计（已改/未改/异议/未声明）、待复核数
- 详情：服务端用 `renderRecordCard` 拼好的记录卡片，只读
- 新增 HTTP 接口 `/ai-review/api/records`、`/ai-review/api/record?id=`；回环地址 + 同源校验，只读（自 0.10.4 起失效：不再用回环地址 + 同源校验，只走宿主会话鉴权，见本文顶部 [0.10.4]）
- 新增 `listReviewSummaries()`；`package.json` 增加 `./client` 导出与 `dsh.client`
- 前端 fail-open：任何失败只影响面板，不影响工具与审查流程
- 离线测试 67 → 68 项


## [0.8.1] - 2026-12-04

清除遗留的"让模型复述"指令：

- `~/.dsh/AGENTS.md` 第七节原来写着"审查结果原样转述给用户"，与第八节"不复述工具结果"冲突，已改为"由卡片呈现，不再转述"
- 过程视图不再显示裁判的自然语言总评（`summary`），视图中只保留记录字段；总评仍保留在 JSON 里
- README 中"human-readable summary"的表述改为"由记录字段拼成的视图"

## [0.8.0] - 2026-12-04

新增只读工具 `ai_review_record`，把审查存档和采纳声明拼成一张记录卡片。

- 卡片内容全部由 `reviews/<id>.json` 与 `resolutions.jsonl` 拼接，不经过模型：第一遍条数、第二遍维持/撤销/降级/新增计数、保留条目及处理状态、撤销条目及理由和 plan 原句、待人工复核项
- 不传 `review_id` 取最近一次（按文件修改时间）
- 目的是让"记录"取代"执行方手写总结"成为唯一可信视图；配合 `~/.dsh/AGENTS.md` 第八节的展示约束，模型不再复述工具结果
- 离线测试 64 → 67 项


## [0.7.0] - 2026-12-03

**破坏性变更**：移除 `mode` 参数与相关配置。

- **删除 `mode`**（`deliverable` / `plan` / `security`）。它同时管三件不相干的事：提示词侧重、按场景换模型、自动开双模型；而 `mode=plan` 还会跳过取舍检查，等于给调用方留了一条绕开硬规则的路。审查侧重改用 `focus` 表达
- **删除配置 `modeModels`、`securityPanel`**
- **Panel 只在调用方显式传 `panel: true` 时启用**，不再有任何自动触发路径。工具描述明确写着"只在用户明确要求时传 true，不要自行决定"
- 删掉取舍检查的 `mode=plan` 豁免：审计划本身时把计划文档放 `files`、不传 `plan` 参数即可
- 输出 `meta.mode` 移除；`history.jsonl` 不再记录 mode
- `resolveJudgeModel` / `resolvePanelModels` 去掉 mode 参数
- 离线测试 64 项，全部通过


## [0.6.1] - 2026-12-03

修复 `Error: tool "ai_review" returned invalid output: value is not lossless JSON`。

- **原因**：DSH 把工具返回值写进会话事件日志，日志要求无损 JSON 往返——显式 `undefined` 字段、`NaN`/`Infinity`、函数都会被拒，导致整轮中断。审查结果里 `author_model`、`note`、`unverified_findings` 等大量可选字段此前会以 `undefined` 出现
- **修复**：新增 `toLosslessJson()`（`lib/json-util.js`），两个工具的返回值在交给宿主前统一清洗——去掉 undefined 字段（不写成 null）、NaN/Infinity → null、Date → ISO 字符串、循环引用 → null
- 只改返回给宿主的值；`review()` / `resolveReview()` 内部返回值不变，测试和直接调用方不受影响
- 离线测试 62 → 64 项（含"真实审查结果无损往返"用例）


## [0.6.0] - 2026-12-03

plan 必须写明取舍，防止施工说明变成走过场。

- **新增 `checkPlanDeclaration()`**（`lib/plan-review.js`）：结构检查，只看有没有声明，不判断取舍是否真实
  - 有"取舍 / 权衡 / trade-off"且后面有内容 → 通过
  - "取舍：无" 必须补一句原因（"取舍：无（本改动只改注释）"），光写"无"不通过
  - 没有这一段、或后面空白 → 报错，错误信息给出写法提示
- **新增配置 `requireTradeoff`（默认 true）**：提供 plan 时执行上述检查；`mode=plan` 时跳过（此时 files 就是计划本身）；设为 false 可关闭
- 第二遍裁决新增规则：作者声明"无取舍"但产出显示存在明显取舍时，作为新问题提出
- 工具描述与 plan 参数说明同步
- 离线测试 59 → 62 项


## [0.5.1] - 2026-12-03

精简与可读性整理（行为不变，59 项测试全过）：

- 抽出 `lib/json-util.js`：`extractJson` / `tryJson` / `normalizeSeverity` / `SEVERITY_ORDER` 原先在 review.js 与 plan-review.js 各有一份，改格式要改两处
- `buildSystemPrompt` 不再用"遍历替换第 3 条"的写法，规则 3 按 `planWithheld` 二选一直接写在数组里
- `runSingleJudge` 的 6 个 `finalXxx` 变量收成一个 `outcome` 对象
- 裁决应用拆出 `collectDecisions()`，`applyAdjudication` 主循环只处理"维持/撤销/降级"三种情况
- `index.js` 两个工具共用 `renderBoth()`，不再各写一遍"视图 + JSON"
- 修正：未声明处理结果的 finding 之前只打标记、没进 `needs_human`，与文档不符；现在高等级不改、理由缺失、未声明都会列入人工复核
- 移除 `runAdjudicationPass` 未使用的 `mode` 参数


## [0.5.0] - 2026-12-03

过程可视化（工具结果内，不做独立面板）+ 执行方采纳声明。

- **新增 `lib/render.js`**：审查结果排成人读过程视图——第一遍盲审结论、第二遍裁决计数、保留的问题（带维持/降级/新增标注）、按 plan 撤销的问题（撤销理由 + 引用的 plan 原句）、未核验与故障转移说明。纯排版，不调模型
- **审查结果带编号**：每次成功审查生成 `review_id`（`r<日期>-<hex>`），保留项编号 `F1..`，撤销项 `W1..`，存档到 `reviewsDir`
- **新增 `ai_review_resolve` 工具**（`lib/resolve.js`）：执行方改完后按 id 声明 `fixed / partially_fixed / not_fixed / disputed`，附 `reason` / `change`
  - 确定性校验：id 必须存在、动作合法、不改的必须给理由（≥6 字）、fixed 应说明改了什么
  - 高等级问题 `not_fixed` / `disputed`、理由缺失、未声明，全部列入 `needs_human`
  - 记录追加到 `resolutionsFile`，标 `source: 'author_claim'`、`human_reviewed: false`——自述不是结论，入库仍须人审
  - `review_id` 白名单校验，防路径穿越
- **新增配置** `reviewsDir`、`resolutionsFile`
- history.jsonl 增加 `review_id`、`plan_provided`、`first_pass_findings`、`plan_adjudication`
- 工具结果先渲染过程视图再附 JSON；离线测试 53 → 59 项


## [0.4.0] - 2026-12-03

两遍审查：第一遍盲审，第二遍按施工说明裁决。目的是避免作者自述把裁判的注意力带走（锚定）。

- **新增 `lib/plan-review.js`**：第二遍裁决的 prompt 构建、解析和确定性应用
- **提供 plan 时默认走两遍**（`planBlindReview`，默认 true）：
  - 第一遍：施工说明不送审，system 规则 3 换成盲审规则，只按交付物判
  - 第二遍：把第一遍 findings 编号，连同施工说明和原证据交给同一裁判，逐条裁决 `upheld / withdrawn / downgraded`，承诺未兑现的作为 `new_findings` 提出
- **代码强制的护栏**（不依赖模型自觉）：
  - 撤销/降级必须给 `plan_ref`，且原句必须真实出现在施工说明中，否则该裁决无效，finding 原样保留
  - 等级只能降不能升；未裁决的 finding 一律保留
  - `pass` 由第一遍锁定，施工说明不能把 must_have 违规改成通过；verdict 按裁决后的 findings 重新推导
  - 第二遍新增的 finding 同样做原文核验
  - 第二遍调用失败或输出无法解析时，按第一遍结论输出，并在 `meta.note` 和 `meta.plan_adjudication.status` 留痕
- **输出新增**：`withdrawn_findings`（被撤销项及理由、引用的 plan 原句）、`meta.plan_provided`、`meta.review_passes`、`meta.first_pass`、`meta.plan_adjudication`（各裁决计数）；保留下来的 finding 带 `adjudication` 字段
- **新增配置 `requirePlan`**（默认 false）：为 true 时缺 plan 直接报错，供流水线或团队强制施工说明
- Panel 模式下各模型独立两遍，撤销记录与裁决计数汇总进 meta
- 工具描述更新：说明两遍流程、plan 须与交付物分开传、引文核验只核验能否定位不核验结论对错；"只提问不判刑"改为"只给意见，不执行"
- 离线测试 44 → 53 项，全部通过


## [0.3.0] - 2026-12-02

针对实测长审查（22min）的耗时治理 + 精简：

- **新增 `reviewTotalTimeoutMs`（默认 600s，0=不限）**：整个 review() 的总时限——单次调用超时管不住"多文件摘录+多轮补证+多轮裁判"的串行叠加。超时后证据阶段如实标记"未送审"，裁判阶段返回 `deadline` 错误
- **新增运行时故障转移**：走默认路由（未显式传 `model`）时，裁判调用遇 timeout/network/http/auth/rate/empty 等 Fail 自动沿 `reviewerFallbacks` 换下一异源模型重试（候选池同样过滤同源）；**显式指定 `model` 时不转移**——裁判人选是调用方的决定。`aborted`/`deadline`/非 Fail（bug）不重试。转移链记入 `meta.note`，全候选失败时 `meta.note` 列出已尝试模型
- 单次裁判调用超时改为 `min(reviewTimeoutMs, 剩余总时限)`，不再可能超出总预算
- Panel 模式下每个异源裁判同样获得独立故障转移链；显式 model 的 Panel 成员不转移
- 精简：两处 `runSingleJudge` 调用点重复的 13 字段参数对象合并为 `judgeCtx`；移除 verify.js 重复 docstring、index.js 过时的 OVERRIDE_KEYS 逐键注释
- 离线测试 38 → 42 项（新增故障转移×3 + 总时限×1），全部通过

## [0.2.1] - 2026-12-02

全量代码复查修复（8 项问题 + 3 项死配置）：

- **反幻觉核验收紧**（`lib/verify.js`）：evidence 须命中所标行号 ±2 行才算 `verified`；空 evidence、真实原文挂错行号、前 24 字真实+编造尾巴三种情况不再误判为 verified；行号错位时在 `verify_note` 给出实际行号；删除"前缀命中即通过"的宽松回退
- **施工说明入证据索引**（`lib/review.js` / `lib/verify.js`）：裁判对 plan 本身的 finding 现在可核验（修复 `mode=plan` 且 plan 走 plan 参数时核验全废）
- **verdict 缺失不再静默放行**（`lib/review.js`）：按 findings 严重度确定性推导 verdict 并标记 `meta.verdict_derived` 与 note，`ok:true` 不再带 `verdict:null`
- **JSON 提取改取最后一个围栏块**（`lib/review.js`）：裁判先复述协议示例（如 lookup JSON）再给结论时不再解析失败
- **宿主 cwd 不再当补证白名单根**（`lib/review.js`）：补证只认显式 `root_dir` / 新增配置 `rootDir` / files 同 `.git` 仓库自动探测；cwd 仅作 git diff 执行目录
- **预算预检修正**（`lib/review.js`）：剩余预算不足以容纳最坏摘录块（约 `evidenceWindow*2`）时直接跳过，不再空耗最多 6 次摘录调用后丢弃
- **路径启发不再误伤多行文本**（`lib/files.js`）：plan/diff/内联多行文本以路径指代结尾时按内容处理；单行路径形态仍报错防笔误
- **Cognition SWE 系归入 kimi 家族**（`lib/models.js`）：SWE-2/2.1 官方声明基于 Kimi K3 训练，不再绕过同源拦截
- 新增可配置项 `temperature` / `rootDir`（DEFAULTS/OVERRIDE_KEYS/patch 注释补齐，settings.json 可覆盖）；移除未文档化的 `rigor:'panel'` 别名
- 离线测试从 30 项扩充至 38 项，全部通过

## [0.2.0] - 2026-12-02

面向独立质检门禁的全面增强：

- **模型家族隔离与路由**（`lib/models.js`）：支持按模型家族（claude / openai / gemini / deepseek / qwen 等）拦截同源审查与挑选异源 fallback；支持 `modeModels` 按 `deliverable`/`plan`/`security` 路由；宿主 `exec.model` 存在时自动填充作者模型
- **带行号证据与预算修复**（`lib/files.js`、`lib/review.js`）：送审及分块摘录均注入行号；修复 `evidenceWindows` 衔接处漏字并支持换行边界对齐；在调用 `fileEvidence` 前先判定 `evidenceTotalCap`，避免超预算空耗摘录请求
- **支持 `diff` 视角**：支持传入 unified diff 文本、diff 文件路径或 `working` / `staged` / `HEAD`
- **受控只读补证**（`lib/workspace.js`）：显式 `root_dir` 或同 `.git` 仓库内自动开启白名单沙箱查询（`read_lines` / `grep` / `list_files`），严禁软链/目录逃逸，默认最多 2 轮
- **确定性反幻觉核验**（`lib/verify.js`）：零 LLM 成本反查每条 `finding` 的 `file`/`line`/`evidence` 是否命中真实送审或补证材料，标注 `verified` 与 `verify_note`
- **可选双模型 Panel**（`panel: true` / `securityPanel: true`）：并发调用两个异源模型交叉审查并聚合 `consensus` / `single_model`
- **轻量 JSONL 留痕**（`lib/history.js`）：默认将审查统计摘要落盘 `~/.dsh/ai-review/history.jsonl`
- **兼容性加固**（`lib/llm.js`）：遇到不支持自定义 `temperature` 的推理模型端点时自动回退重试
- 离线测试从 21 项扩充至 30 项，全部通过

## [0.1.0] - 2026-11-30

首个版本，按 DESIGN.md 实施：

- `ai_review` 工具：goal + files（路径/对象/内联）+ plan 施工说明 + focus/must_have/mode/model/author_model
- 输出契约：verdict(approve/approve_with_changes/request_changes) + confidence + pass(仅 must_have 决定) + findings[{severity:critical|high|medium|low, file, line, msg, hint, evidence}]
- 分块送证：>inlineMaxChars 文件切窗口并行摘录相关证据，预算护栏（maxEvidenceCalls/evidenceTotalCap），耗尽如实标记不假装看过
- 审查者≠作者：author_model 声明后同模型显式指定→报错、默认→reviewerFallbacks 自动降级、无备选→报错；未声明→meta 诚实标记
- prompt 防注入围栏 + 取舍注释约定（裁判核对合理性但注释不豁免缺陷）
- 模型来源无关：默认 DSH 网关，baseUrl/apiKey 可配任意 OpenAI 兼容端点
- 21 项离线测试

### 复查加固（同日）

- **施工说明移入防注入围栏**——plan 是作者自述=不可信内容，原在围栏外可被注入绕过
- **路径笔误不再静默降级**——`files:["src/x.c"]` 不存在时改为报错（附 `{text}` 替代写法提示），防止路径字符串本身被当成交付物送审
- `confidence:null` 正确解析为 null（原 `Number(null)=0` 显示成 0% 把握）
- ≤windowSize 文件单窗口整送（原被无谓切半且边界丢字符）
- verdict 解析大小写不敏感；findings msg/hint 加长度上限；摘录 prompt 补 goal 上下文
