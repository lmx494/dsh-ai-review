# dsh-ai-review interpret

## 1. 我理解的目的（AI 自述）

我认为这份代码存在的目的是：在 DSH 会话里给执行方一个“召唤独立审查员”的把手。执行模型写完后，把文件或内联文本、任务目标、施工说明和硬性要求交给另一个模型家族的裁判，按统一协议输出 verdict、分级 findings 和可回查的原文证据。它给两类人用：写代码/文档的 agent 用它拿第二意见，人用它查看审查记录、采纳声明和裁决循环状态。代码里明确写着它只给意见、永不修改被审对象；我推测作者更看重的是独立性和可核对性，而不是审查速度或自动修复的便利，所以用模型家族隔离、带行号送证、确定性引文核验、fail-closed 和裁决循环来守住底线，牺牲了“一次调用就自动修好”的流畅感（`index.js:117-130`、`lib/judge.js:139-160`）。

最容易被误解的一点：第一眼会以为它是 PR bot 或自动修复器，或者以为 `ai_review` 只是调一次模型。从代码看，它不绑 Git/PR，不自动改文件；除了单次审查，还有 `ai_adjudicate` 的“不合格打回、到上限升级给用户”状态机，以及 `ai_review_resolve` 的采纳声明。采纳声明是执行方自述，记录里明确标 `human_reviewed:false`，不会被当成人工审定。这个闭环是“建议 + 计数 + 交人决定”，不是自动验收（`lib/resolve.js:182-213`、`lib/judge.js:408-470`）。

## 2. 它实际跑起来是什么样（一次运行推演）

执行模型调用 `ai_review`，参数是 `goal:"实现折扣计算"`、`files:[{text:buggy,label:"discount.js"}]`、含“取舍：SQL 只是示例占位”的 plan、`must_have` 和 `author_model`。工具入口先校验 goal/files 非空，取宿主传入的作者模型，清洗返回值类型后进入 `review()`（`index.js:168-175`）。

`review()` 解析 files 和 plan，读文件时给内容加行号；plan 必须含取舍声明，否则直接报错。因为有 plan 且 `planBlindReview` 未关闭，它决定走两遍审查：第一遍把 plan 扣下盲审，第二遍再拿 plan 裁决第一遍 findings（`lib/review.js:551-577`）。

接着解析模型：显式 `model` 先查网关目录并严格解析，裸名可自动补 provider；默认路由则走 `reviewerModel`，失败时沿 `reviewerFallbacks` 换异源模型，但先过滤与作者同家族的模型。显式模型不换模型，只允许在同模型的多个 provider 之间候补（`lib/review.js:584-652`）。

送证阶段按预算处理文件：小文件全文带行号直进 prompt，大文件才分块摘录；本次小文件未触发摘录调用，证据块和 diff 块被汇总后构建盲审消息（`lib/review.js:614-637`）。

裁判调用可能先返回只读补证请求；若没有，则解析最终 JSON。解析器提取最后一个 JSON 围栏或花括号内容，过滤空 msg，归一 severity，缺失 verdict 时按 findings 推导；随后用送审原文和补证文件建立索引，核验 finding 的 file/line/evidence 是否命中（`lib/review.js:427-471`）。

两遍审查的第二遍只裁决“哪些 finding 因 plan 改变”：撤销或降级必须引用 plan 原句，未裁决项维持，严重问题不能被 plan 豁免；最后再用 `enforceVerdict` 做一次“有 critical/high 或 pass=false 就不许宽松通过”的强制校正（`lib/review.js:449-471`）。

成功后生成 `r<日期>-<hex>` 审查编号，给 findings 编 F1、F2，给撤销项编 W1，存档到 `reviews/<id>.json`，并向 `history.jsonl` 追加一行统计；失败也会留痕。返回结果先经 `toLosslessJson` 清洗，再由工具渲染成人读视图和完整 JSON（`lib/review.js:673-680`）。

## 3. 主链路总览与模块分工

- 入口与宿主接线：`index.js` 负责配置合并、注册 `ai_review`、`ai_review_resolve`、`ai_review_record`、`ai_adjudicate`，注册 `/review` 命令、面板 API 和 workflow reviewer 槽位。
- 审查编排：`lib/review.js` 是主链路，负责参数归一、证据收集、模型解析、故障转移、只读补证、解析、反幻觉核验、两遍裁决、强制 verdict、存档和留痕。
- 证据与文件：`lib/files.js` 解析 files/plan/diff，做行号标注和有界读取；`lib/review.js` 内部按预算做长文件分块摘录。
- 模型选择：`lib/model-catalog.js` 把裸模型名解析成网关认可的 provider/model；`lib/models.js` 做模型家族归一和同源隔离（该文件只读取到前 27 行，完整实现未读全）。
- 确定性核验与两遍裁决：`lib/verify.js` 用送审/补证内容反查引文（只读取到前 46 行）；`lib/plan-review.js` 做第二遍 plan 裁决和结构检查（只读取到前 243 行）。
- 存档与闭环：`lib/resolve.js` 存审查记录、处理采纳声明和面板列表；`lib/judge.js` 实现裁决循环；`lib/history.js` 写统计 JSONL。
- 展示与鉴权：`lib/render.js` 排版人读卡片（只读取到前 43 行）；`lib/trust.js` 做面板 API 准入（只读取到前 31 行）；`client.js` 是审查记录面板。

## 4. 逐步实现详解

### 步骤 1：宿主接线与工具入口校验

- **代码定位**：`index.js#apply@380`（`index.js:380-550`）

输入与触发：宿主加载插件时调用 `apply(ctx, config)`，或会话模型直接调用已注册工具。`apply` 先 `mergeConfig` 合并 `DEFAULTS`、宿主传入配置和 `~/.dsh/ai-review/settings.json`，只允许覆盖 `DEFAULTS` 已声明的键，并对路径做 `~` 展开；`enabled=false` 时直接返回，不注册工具（`index.js#mergeConfig@100`（`index.js:100-113`））。

具体机制：启用后通过 `ctx.effect` 依次注册 `TOOL`、`RESOLVE_TOOL`、`RECORD_TOOL`、`ADJUDICATE_TOOL`。面板 API 用 `ctx.webServer.register` 挂 `/ai-review` 前缀，并用 `createRequestGate` 建准入闸门；webServer 失败时只记警告，保留工具。`/review` 命令通过 `commands.register` 注入，handler 解析输入后向会话 `agent.steer` 一条 user 指令，要求模型调用 `ai_adjudicate`，它本身不执行审查。`TOOL.execute` 校验 `goal` 非空字符串、`files` 非空数组，从 `exec.model`/`author_model`/`session.model` 取作者模型，取 cwd，然后调用 `review(CURRENT, args, ...)`（`index.js#TOOL@141`（`index.js:141-177`））。

输出与去向：工具调用进入 `lib/review.js` 的 `review()`；`/review` 命令只把指令写回会话，下一轮模型再发起工具调用。边界：`goal` 或 `files` 不符合要求直接抛错；webServer、workflowBus、commands 任一服务不存在时 fail-open，只保留其余能力；面板鉴权闸门不存在时 API 返回 503，而不是放行。

### 步骤 2：审查参数归一与 plan 结构检查

- **代码定位**：`lib/review.js#review@544`（`lib/review.js:544-681`）

输入与触发：`review(cfg, args, deps)` 收到工具层传入的 goal、files、plan、focus、must_have、model、author_model、root_dir、lookup、diff 等。先用 `resolveFiles` 解析交付物：字符串先按路径存在性判断，存在且是文件则读，像路径但不存在则报错，否则当内联文本；对象支持 `{path,label}` 或 `{text/content,label}`；还兼容宿主把整个 files 数组序列化成 JSON 字符串的情况。`resolvePlan` 把存在的 plan 路径读成文本，否则当作者自述，并截到 8000 字；`resolveDiff` 支持 unified diff 文本、diff 文件路径和 `working/staged/HEAD` 三种 git 关键字（`lib/files.js#resolveFiles@86`（`lib/files.js:86-119`）、`lib/files.js#resolvePlan@122`（`lib/files.js:122-133`）、`lib/files.js#resolveDiff@142`（`lib/files.js:142-172`））。

具体机制：goal 去空白后为空直接抛错；focus 和 must_have 分别截到 1000 和 2000 字。`requirePlan` 为真且没有 plan 内容时抛错；有 plan 且 `requireTradeoff !== false` 时调用 `checkPlanDeclaration`，要求出现“取舍：/权衡：”标签且后面有正文，写“取舍：无”还必须补原因。`checkCorrectionRecords` 只做修正记录结构提示：找“修正记录/修改记录/自审记录/自查记录”段，逐条检查是否含可定位的文件名或文件:行，不阻断审查（`lib/plan-review.js#checkPlanDeclaration@96`（`lib/plan-review.js:96-125`）、`lib/plan-review.js#checkCorrectionRecords@140`（`lib/plan-review.js:140-167`））。

输出与去向：得到归一后的 `files`、`plan`、`focus`、`mustHave`、`correctionNotes`，并确定 `planTwoPass = Boolean(plan?.content) && cfg.planBlindReview !== false`。补证根目录只认显式 `root_dir`、配置 `rootDir` 或 files 同 git 仓库自动探测；宿主 cwd 只作为执行 git diff 的目录，不把整个会话目录开放给裁判。边界：非法 files、缺失 goal、缺 plan、取舍声明不合格都抛错；修正记录缺位置只进 `meta.note`，不逼作者编造位置。

### 步骤 3：模型解析、作者同源隔离与故障转移链

- **代码定位**：`lib/model-catalog.js#resolveModelId@69`（`lib/model-catalog.js:69-137`）

输入与触发：参数里可能有显式 `model`，也可能只有配置的 `reviewerModel`，同时 `deps.authorModel` 或 `args.author_model` 提供作者模型。显式 `model` 先经 `resolveModel` 拉网关目录并严格解析：目录为空时原样透传；完整 provider/model 精确命中则用目录规范写法；带 `/` 但 provider 不存在时抛 `MODEL_NOT_FOUND` 并带候选；裸名按最后一段归一化匹配，唯一命中自动补 provider，多个 provider 时返回 `alternatives`，唯一子串命中可模糊匹配，未命中抛错并给相似候选（`lib/model-catalog.js#resolveModel@140`（`lib/model-catalog.js:140-142`））。

具体机制：显式模型解析失败会直接阻断，因为用户已经指定了模型；配置驱动的 `judgeModel` 解析失败则不阻断，只记 note 并原样透传给端点。`resolveJudgeModel` 负责生成裁判计划和作者信息（该函数实现位于未读全的 `lib/models.js`，此处只能确认 `review()` 在 603 行调用它并把 `author` 取出）。随后把 `reviewerFallbacks` 去重、去空，并过滤掉与作者同源的模型；`chainFor` 对默认路由把 fallback 池接在后面，对显式模型只保留显式模型及同模型的其他 provider，不换模型。调用 `chatWithFailover` 时，只有 `Fail` 且原因不是 `aborted`/`deadline`、且还有下一个模型才切换，并记录 `failovers`。

输出与去向：得到 `judgeModels` 故障转移链、`judgeNote`、`author`，交给 `runSingleJudge` 和证据收集。边界：显式裸名解析不到时给清晰错误和候选，不静默换模型；同源 fallback 被过滤；目录拉取失败时保留原字符串，兼容目录外或隐藏模型。

### 步骤 4：送证、长文件摘录与总预算护栏

- **代码定位**：`lib/review.js#collectEvidenceBlocks@218`（`lib/review.js:218-265`）

输入与触发：拿到已解析的 files、diffObj、goal/focus/mustHave，以及总时限函数 `timeLeft`。`collectEvidenceBlocks` 初始化 `budget={used:0,max:cfg.maxEvidenceCalls}`，逐个文件调用 `fileEvidence`；每个证据块带 `### 标签（来源，字数）` 头，小文件直接全文加行号，长文件走摘录或降级。

具体机制：`fileEvidence` 先判断 `raw.length <= cfg.inlineMaxChars`，是则直接返回 `numberLines(raw)` 的全文，不花摘录调用。否则看剩余摘录调用预算：小于 2 时只送带行号头 60 行和尾 30 行，并标明超出摘录预算；否则用 `evidenceWindows` 把带行号文本切成不超过 `maxN` 个窗口，能放下时按行边界连续覆盖，超长时头中尾均匀采样，然后 `Promise.all` 并发调用摘录 prompt，每个窗口一次 `chat`。摘录结果全部为空则降级为只送开头 4500 字；部分失败则逐块标注失败；聚合文本超过 `evidenceWindow*2` 时截断。`aborted` 不能被吞成空摘录，会继续上抛；其他失败才降级。

输出与去向：`collectEvidenceBlocks` 用 `evidenceTotalCap` 控制总字符预算，超预算的后续文件标记“超出证据总预算未送审”；diff 单独按剩余预算截断，最大 12000、最小 2000；最终返回 `blocks`、`diffBlock` 和 `evidenceMeta`（文件数、摘录文件数、字符数、摘录调用数、是否有 diff）。边界：总时限耗尽时后续文件标“未送审”；摘录预算不足或全失败都有带行号头尾/开头兜底；`numberLines` 为每行加 `行号|` 前缀供后续定位（`lib/review.js#fileEvidence@167`（`lib/review.js:167-215`）、`lib/review.js#evidenceWindows@121`（`lib/review.js:121-151`）、`lib/files.js#numberLines@79`（`lib/files.js:79-83`））。

### 步骤 5：裁判调用、只读补证、输出解析与反幻觉核验

- **代码定位**：`lib/review.js#parseVerdict@30`（`lib/review.js:30-80`）

输入与触发：`runSingleJudge` 拿到 baseMessages、judgeModels、rootDir、lookupEnabled、maxLookupRounds 等，进入最多 `maxLookupRounds` 轮的循环。每轮先经 `chatWithFailover` 调 `chat`：先检查总时限，取 `min(reviewTimeoutMs, left)` 作为单次超时；`Fail` 且非 `aborted/deadline` 且还有模型时切换下一个，并记录故障转移。

具体机制：如果允许补证且当前轮未到上限，`parseLookupAction` 会从模型文本里提取 `action:"lookup"` 且带非空 `requests` 的 JSON；命中后 `executeLookupRequests` 在白名单根目录内执行只读查询，把 assistant 原回复和带“只读补证结果”的 user 消息追加进上下文，最后一轮会明确要求“立即输出最终审查 JSON”。如果模型没有发起补证，就调用 `parseVerdict`：先用 `extractJson` 取最后一个 JSON 围栏或最外层花括号；`action:"lookup"` 且无 verdict 时返回 null；verdict 只接受三个枚举，缺失但 findings 是数组时按 pass=false 或存在 critical/high 推导 `request_changes`，否则按 findings 数量推导 `approve_with_changes/approve`；confidence 夹到 0~1；findings 逐条过滤空 msg，severity 归一，按严重度排序。

输出与去向：解析成功后用 `buildEvidenceIndex` 建立送审文件、补证文件和 diff、plan 的索引，再 `verifyFindings` 逐条核对 file/line/evidence，产出 `verified` 标记和 `unverified` 数量；如果 `planTwoPass` 为真，继续进第二遍 plan 裁决。最后 `enforceVerdict` 做确定性交叉校正：只要 `pass=false` 或存在 critical/high，就强制 `request_changes`，并标记 `verdict_forced`。边界：无法解析为约定 JSON 时返回 `ok:false`；`aborted` 继续上抛；补证轮数到上限后强制最终 JSON；引文核验只检查引文能否定位，不判断结论对错（`lib/review.js#parseLookupAction@97`（`lib/review.js:97-102`）、`lib/review.js#enforceVerdict@88`（`lib/review.js:88-95`））。`lib/verify.js` 只读取到前 46 行，其文件头注释说明 evidence 需命中所标行号附近 ±2 行才 verified，具体实现细节未读全。

### 步骤 6：两遍审查的 plan 裁决与 fail-closed

- **代码定位**：`lib/plan-review.js#applyAdjudication@241`（`lib/plan-review.js:241-319 [不可见]`）

输入与触发：当有 plan 且 `planBlindReview !== false` 时，第一遍 `buildReviewPrompt` 把 plan 扣下，系统提示换成“只以交付物为准”的规则；第一遍 findings 带 `id`（1 开始）后，`runAdjudicationPass` 用 `buildAdjudicationMessages` 构造第二遍消息，内容是任务目标、硬性要求、第一轮 findings、施工说明、证据块和 diff，要求输出 `adjudications`、`new_findings`、`record_checks`。

具体机制：`parseAdjudication` 只要求 `adjudications` 或 `new_findings` 至少一个是数组，其他字段缺省为空。`collectDecisions` 逐条校验裁决：id 必须是 1 到 finding 数量之间的整数，status 只能是 `upheld/withdrawn/downgraded`，同一个 id 重复出现计 invalid；非 `upheld` 必须有 `plan_ref`，且 `quoteInPlan` 要求该引用归一空白后整句出现在 plan 里，或前 20 字（长度至少 6）命中 plan，否则该裁决无效、对应 finding 按维持处理。`normalizeNewFindings` 对第二遍新增 finding 做与第一遍同构的过滤和 severity 归一，并标记 `adjudication:'new'`；随后这些新增项也走 `verifyFindings`。

输出与去向：`applyAdjudication` 把有效裁决应用到第一遍 findings，输出 `findings/verdict/pass/withdrawn/newFindings/summary/stats`。文件头注释明确三条设计：撤销/降级必须引用真实 plan 原句、等级只能降不能升、未裁决一律维持、pass 由第一遍锁定；可见的 `collectDecisions` 已实现前三项中的引用核对和无效维持，`applyAdjudication` 后段在本次读取中只到第 243 行，完整合并细节无法确认。边界：第二遍调用失败或无法解析时，`runAdjudicationPass` 返回 `failed/unparseable`，主流程保留第一遍结论，并在 meta 里记 note；`aborted` 继续上抛（`lib/plan-review.js#buildAdjudicationMessages@50`（`lib/plan-review.js:50-80`）、`lib/plan-review.js#parseAdjudication@172`（`lib/plan-review.js:172-182`）、`lib/plan-review.js#collectDecisions@217`（`lib/plan-review.js:217-235`）、`lib/plan-review.js#quoteInPlan@208`（`lib/plan-review.js:208-214`））。该文件只读取到前 243 行，以上关于后段只按文件头注释和可见入口说明。

### 步骤 7：编号、存档、留痕与工具返回

- **代码定位**：`lib/resolve.js#saveReviewRecord@61`（`lib/resolve.js:61-84`）

输入与触发：`review()` 拿到 `finalResult`，只有 `ok:true` 时才生成审查编号并编号 findings；无论成功失败，最后都会调用 `recordReview` 写历史（除非 `historyEnabled===false` 时传空路径）。

具体机制：`newReviewId` 用 UTC 日期 `rYYYYMMDD-` 加 3 字节随机 hex，得到人可读的 `review_id`；`assignFindingIds` 给保留 findings 编 `F1...`，给 `withdrawn_findings` 编 `W1...`，返回新对象不改原数组。`saveReviewRecord` 建 `reviewsDir`，把结果压成记录：只存 finding 摘要和引文，不存送审源码全文；字段包括 review_id、ts、goal、verdict、pass、model、author_model、review_passes、first_pass、plan_adjudication、findings、withdrawn_findings，然后写 `reviews/<review_id>.json`。`recordReview` 写 `history.jsonl`，统计 severity 计数、finding 数、未核验数、补证调用数、两遍信息、耗时等，写入失败静默。

输出与去向：返回带 `review_id` 和编号 findings 的结果给工具层；`TOOL.execute` 用 `toLosslessJson` 去掉 undefined、NaN/Infinity、循环引用等，保证宿主会话日志能无损序列化；工具渲染先用 `renderReview` 输出人读视图，再附完整 JSON。边界：存档失败不阻断审查；history 写失败静默；失败审查不会挂 `review_id`，但仍会留一条历史（`lib/resolve.js#newReviewId@25`（`lib/resolve.js:25-28`）、`lib/resolve.js#assignFindingIds@31`（`lib/resolve.js:31-40`）、`lib/history.js#recordReview@20`（`lib/history.js:20-54`）、`lib/json-util.js#toLosslessJson@40`（`lib/json-util.js:40-57`））。

### 步骤 8：审查后的采纳声明与裁决循环闭环

- **代码定位**：`lib/resolve.js#resolveReview@182`（`lib/resolve.js:182-213`）

输入与触发：执行方根据 `review_id` 调用 `ai_review_resolve`，传入逐条 `items` 的 id/action/reason/change；或者会话模型调用 `ai_adjudicate` 进入多轮裁决。`resolveReview` 先用 `safeId` 校验 `review_id` 只允许 `r` + 8 位日期 + hex，防路径穿越；读不到存档就返回错误。

具体机制：`evaluateResolution` 用 Map 建 finding 和 withdrawn finding 索引，逐条校验 id 是否存在、action 是否在 `fixed/partially_fixed/not_fixed/disputed` 中；`not_fixed/disputed/partially_fixed` 的 reason 少于 6 字标 flag，critical/high 未修改或异议进 `needs_human`，`fixed` 没写 change 也标 flag；未知 id 和非法 action 分别进 `unknown_ids/invalid_ids`，未声明且非撤销项计入 missing 并进 `needs_human`。结果追加到 `resolutions.jsonl`，明确写 `source:'author_claim'`、`human_reviewed:false`。`recordReviewView` 支持指定 id 或按文件修改时间取最近一次，`listReviewSummaries` 按时间倒序给面板列表，`deleteReviewRecord` 删除存档并重写 resolutions 去掉对应行。

裁决循环在 `_adjudicate` 中维护 run 状态：新建时生成 `adj<日期>-<hex6>`，先把状态落盘再调 `review()`，落盘失败直接 `persist_error` 且不调用模型；续跑时按 run_id 串行化，可更新 plan/must_have/focus/author_model/max_attempts，只传 run_id 不传 files 是只读查询，不烧模型；`decision:"accept"` 只允许在 `escalated` 后且与 files 互斥，记录标 `agent_relayed_unverified`。每次 review 失败计 `judge_error` 不占重做额度；通过判定要求 verdict 非 `request_changes`、pass 不为 false、无 critical/high，且有 must_have 时 pass 必须显式 true，否则未到上限返回 `redo_required` 和 `buildRedoBrief`，到上限返回 `escalated` 和选项（`lib/judge.js#_adjudicate@139`（`lib/judge.js:139-471`）、`lib/judge.js#buildRedoBrief@93`（`lib/judge.js:93-121`））。边界：终态运行拒绝新尝试；状态文件损坏按 fail-closed 返回不存在；升级后提高 max_attempts 可回到 active 继续多轮。

## 5. 我没把握 / 在猜的地方

1. 我不确定 `lib/plan-review.js#applyAdjudication@241` 后半段到底如何合并撤销项、降级项和第二遍新增 finding。代码线索是文件只读取到前 243 行（总 319 行），可见的 `collectDecisions` 和 `quoteInPlan` 已实现 plan_ref 核对，文件头注释说“等级只能降不能升、未裁决维持、pass 由第一遍锁定”。如果我猜错，会影响两遍审查最终 findings 的顺序、撤销项是否进入 `withdrawn_findings`，以及 verdict 是否可能被第二遍放宽。

2. 我不确定 `lib/workspace.js` 的 `executeLookupRequests` 具体怎样做 realpath 边界校验、grep 文件数和每轮字符上限。代码线索是该文件只读取到前 33 行，能看到 `IGNORED_DIRS`、`MAX_LINES_PER_READ`、`MAX_GREP_FILES` 等常量和文件头“realpathSync 校验边界”的说明，但函数实现未读全。如果我猜错，会影响裁判只读补证是否可能越界、补证返回格式是否与 `verify.js` 的索引假设一致。

3. 我不确定 `lib/trust.js#createRequestGate` 在宿主 `connection` 服务缺失、`admit` 抛错、老宿主只返回裸状态码时分别返回什么状态。代码线索是文件只读取到前 31 行，文件头明确说“没有宿主鉴权 = 拒绝，不是放行”，并列出 403/503 分支，但核心函数体未读全。如果我猜错，会影响面板 `/ai-review/api/*` 是否真 fail-closed，以及审查记录会不会被无身份请求读到。

4. 我不确定 `lib/models.js` 中 `getModelFamily`、`isSameSource`、`resolveJudgeModel` 的完整实现。代码线索是该文件只读取到前 27 行，能看到 `FAMILY_RULES` 的家族正则和 `normalizeModelId` 开头，`review()` 在 603 行调用 `resolveJudgeModel` 并在 fallback 池过滤时使用 `isSameSource`。如果我猜错，会影响作者模型与裁判模型的同源拦截、fallback 池是否被正确过滤，以及 `author_family` 元数据。

5. 我不确定 `lib/render.js` 的 `renderReview`、`renderRecordCard`、`renderResolution` 后半段具体排版和字段顺序。代码线索是该文件只读取到前 43 行，能看到 `SEV_LABEL`、`VERDICT_LABEL`、`ADJ_LABEL`、`findingLine` 开头，完整卡片拼接未读全。如果我猜错，只会影响人读视图和面板展示，不影响 `review()` 返回的 JSON 结论与存档。

## 6. 补充参考（数据流、配置与使用边界）

配置由 `mergeConfig` 合并：`DEFAULTS` 提供 `baseUrl`（默认 `http://127.0.0.1:${DSH_OPENAI_GATEWAY_PORT||8326}/v1`）、`apiKeyFile`、`reviewerModel`、`reviewerFallbacks`、`reviewTimeoutMs`、`reviewTotalTimeoutMs`、`inlineMaxChars`、`evidenceWindow`、`evidenceTotalCap`、`maxEvidenceCalls`、`maxLookupRounds`、`planBlindReview`、`requirePlan`、`requireTradeoff`、`historyFile`、`reviewsDir`、`resolutionsFile`、`adjudicationsDir`、`adjudicateMaxAttempts` 等；本机 `~/.dsh/ai-review/settings.json` 只覆盖已声明键。默认 `reviewerModel` 为空，此时必须显式传 `model`，否则 fail-closed，不静默借用其他模型。

数据流：一次成功审查写 `reviews/<review_id>.json` 和 `history.jsonl`；执行方声明写 `resolutions.jsonl`；裁决循环状态写 `adjudications/<run_id>.json`。面板 API 由 `client.js` 调 `/ai-review/api/records`、`/api/record`、`/api/records/delete`，服务端先过 `GATE.check`，再走 `listReviewSummaries`/`recordReviewView`/`deleteReviewRecord`。离线验证用 `node test/run.mjs`（注入 mock chat，不碰网络）；在线冒烟在 `test/smoke.mjs`，需要真实网关和 `~/.dsh/openai-gateway/api-key`。

---
> **核验口径说明**：文中未标 `[未核验]` / `[不可见]` 的引用，仅表示本地脚本核对过该行号/符号在已读快照中真实存在；这**不代表 AI 对该代码目的或逻辑的理解正确**。请重点阅读第 1 节（AI 自述的目的）、第 2 节（AI 推演的实际运行）与第 5 节（AI 自述的存疑点）来判断它到底懂没懂。
