# dsh-ai-review

[中文文档](#中文文档)

> This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.

> 本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

**Install this and every deliverable you ship gets a second opinion from a different model family** — the `ai_review` tool hands your code/docs/plans to an independent judge that finds real bugs you missed, before your users do.

A DSH local plugin: the `ai_review` tool — **hand your deliverables to a different model family for independent acceptance review and a second opinion**.

Core insight: different models have different blind spots. After the author finishes code/docs/a plan, an independent reviewer model with a fresh context picks it apart under a unified protocol — powered by a rubric, line-numbered evidence, deterministic quote verification, and a structured output contract.

## Install

**Option 1: npm (recommended)**

Published on npm, so it installs with one command:

```cmd
dsh plugin --profile web add dsh-ai-review
```

You can also install straight from GitHub:

```cmd
dsh plugin --profile web add github:lmx494/dsh-ai-review
```

**Option 2: local development**

Place the plugin in `~/.dsh/local-plugins/dsh-ai-review/` and enable it in the DSH plugin config (`cordis.patch.yml` is included), or link it into the profile's `package.json`.

## Two-minute start

1. Install it (command above) and restart DSH.
2. Point it at an OpenAI-compatible endpoint — the built-in gateway (`http://127.0.0.1:8326/v1`) is the default, any other works too. Put the key in `~/.dsh/ai-review/settings.json`:

```json
{
  "baseUrl": "http://127.0.0.1:8326/v1",
  "apiKeyFile": "~/.dsh/openai-gateway/api-key",
  "reviewerModel": "<a model from a different family than the one writing the code>"
}
```

3. One command runs the whole unit — execute the task, then self-review before delivering:

```
/review <judge-model> 给 src/pid.c 写一份 PID 模块
```

`/review` is a **one-shot execute-and-review workflow**: the handler steers the session model to (1) write a construction plan (must declare `取舍：` / trade-offs), (2) actually complete the task and produce real files/text, (3) only **after** the deliverable exists, call `ai_adjudicate` with that plan and the new files, then fix per findings and deliver. The model is explicitly forbidden from submitting old or empty deliverables before the task is done. The handler itself never writes code and never calls the judge directly; the review happens in the same model turn before you receive the final answer.

The judge model is resolved against the gateway's model catalog (longest-prefix match). If its name contains spaces, wrap it in quotes so it isn't split into separate arguments, e.g. `/review "Qwen 3.8 Max" 审查这份代码`. You get a structured verdict — and the code you just wrote is never touched by the reviewer.

4. After fixing what matters, declare what you did:

```
ai_review_resolve({review_id, items: [{id: "F1", action: "fixed", change: "added the null check"}, {id: "F2", action: "not_fixed", reason: "intentional: the caller guarantees non-null"}]})
```

Items you did not fix are flagged for human review. `ai_review_record` shows the whole record at any time.

Nothing else to configure. `reviewerModel` is the only field you really need.

## What it does

- `ai_review({goal, files, plan?, diff?, focus?, must_have?, model?, author_model?, root_dir?, lookup?})`
  → `{ok, verdict, confidence, pass, summary, findings[], meta}` (on failure `{ok: false, error, meta}`)
- `files` accepts paths / `{path,label}` / inline text / `{text,label}`; all material is line-numbered, long files are chunked into windows with aligned line boundaries (files exceeding the total budget are skipped honestly, not silently)
- `diff` accepts unified diff text, a diff file path, or `working` / `staged` / `HEAD`
- `plan` (strongly recommended): goals / approach / correction record / trade-offs. **Trade-offs must be declared** (why this way, what was given up, known limits); if there are none write "trade-off: none (reason)" — omitting it is a hard error (`requireTradeoff: false` disables; when reviewing a plan document itself, put it in `files` and omit `plan`). **Correction record**: only fixes made after self-review, one per line as "problem → where fixed (file:line) → what changed"; omit it if nothing was found (`record_checks` reports fulfilled / unfulfilled / missing_location, and unfulfilled items become high findings). When provided, review runs **twice**: pass 1 reviews blind without the plan; pass 2 adjudicates pass-1 findings against the plan — declared trade-offs may withdraw or downgrade findings (must quote the plan verbatim, and the quote is checked against real content). The plan cannot exempt `must_have`; `pass` is locked by pass 1. Withdrawn items land in `withdrawn_findings` — never silently dropped. `planBlindReview: false` reverts to single-pass, `requirePlan: true` makes the plan mandatory
- **Model-family isolation**: with `author_model` (or host auto-injection), same-source reviews are blocked at family granularity (e.g. `claude-sonnet-4` vs `anthropic/claude-opus-4`) and the judge auto-switches to a different-family fallback pool
- **Controlled read-only evidence lookup**: with `root_dir` (or config `rootDir`), or when files live in the same `.git` repo, the judge may run up to `maxLookupRounds` rounds of read-only queries (`read_lines` / `grep` / `list_files`) inside the whitelist — no escapes, no writes
- **Deterministic anti-hallucination check**: before returning, every `finding`'s `file` / `line` / `evidence` is cross-checked against the actual submitted/lookup content at zero LLM cost, annotated `verified: true|false` with `verify_note`
- **Lightweight history**: review metric summaries append to `~/.dsh/ai-review/history.jsonl` (no source code); each successful review also saves `~/.dsh/ai-review/reviews/<review_id>.json` (finding summaries and quotes, ≤120 chars) for adoption lookups by id
- **Readable process view**: tool output leads with a record view assembled from stored fields (pass-1 blind verdict → pass-2 adjudication → kept/withdrawn items with reasons), followed by the full JSON. No model prose is inserted into the view
- **Record panel** (DSH web client): a "审查记录" button above the composer and in the sidebar opens a list of past reviews — verdict, finding counts, adoption state and items needing human review — with a detail page rendered from the stored record (same `renderRecordCard` output). List entries can be deleted (click once to arm a confirmation state, click again to confirm — deletions are irreversible). Served by `/ai-review/api/records`, `/ai-review/api/record` and `POST /ai-review/api/records/delete`; all three go through the host's own admission check (`connection.admit`), so an unauthenticated browser request gets 401 and a cross-origin one 403 — same as the host's own `/api` routes. Records can quote reviewed document content, so the check is fail-closed and there is no weaker fallback fence: a host with no `connection` service gets 403, a host check that throws or returns no verdict gets 503, and an older host that only exposes `requestRejection` (pass/fail, no identity) gets 503 as well. Requires DSH ≥ 0.2.3
- **Record card** `ai_review_record({review_id?})`: read-only. Assembles the stored review and adoption declaration into one compact card — pass-1 findings, pass-2 adjudication, retained/withdrawn items, who fixed what, what still needs human review. Pure code, no model call, no network
- **Adoption declaration** `ai_review_resolve({review_id, items})`: the author declares `fixed / partially_fixed / not_fixed / disputed` per finding id (F1, F2…; withdrawn items W1…). No model call; `not_fixed`/`disputed` items are flagged "needs human review" and recorded as `source: 'author_claim'`, `human_reviewed: false`
- **Adjudication loop** `ai_adjudicate({goal, files, plan?, must_have?, max_attempts?})`: first attempt fails → `redo_required` with a redo brief (the agent fixes the deliverable and resubmits with the same `run_id`); failing again at the attempt cap (default 2) → `escalated`, which stops the loop and presents the verdict/findings/options to the user for their own decision — the agent must not self-accept (`decision:"accept"` only after the user explicitly agrees; recorded as `agent_relayed_unverified`). Passing is fail-closed (with `must_have`, the judge's explicit `pass:true` is required; critical/high findings never pass). Each attempt runs the full `ai_review` chain with its own `review_id`; run state persists under `~/.dsh/ai-review/adjudications/` and is queryable by `run_id` alone. The session model (model selector) always executes — it writes/edits real files with its host tools and submits paths in `files`; the plugin never generates deliverables itself. To switch executor, switch the session model and resume with the same `run_id`
- Advisory only: never modifies the reviewed object

## Configuration

`cordis.patch.yml` holds generic defaults; per-machine overrides go to `~/.dsh/ai-review/settings.json` (higher priority, not committed):

```json
{
  "baseUrl": "http://127.0.0.1:8326/v1",
  "apiKeyFile": "~/.dsh/openai-gateway/api-key",
  "reviewerModel": "kimi/kimi-k3",
  "reviewerFallbacks": ["other-family-model"],
  "reviewTotalTimeoutMs": 600000,
  "maxLookupRounds": 2,
  "planBlindReview": true,
  "requirePlan": false,
  "historyEnabled": true,
  "adjudicateMaxAttempts": 2
}
```

`baseUrl`/`apiKey` can point to **any OpenAI-compatible endpoint** — the built-in DSH gateway is only the default; paid APIs and self-hosted gateways work too.

`reviewerFallbacks` doubles as the **failover pool**: on the default route (no explicit `model`), timeout/network/HTTP failures auto-retry the next different-family model, with the chain recorded in `meta.note`; an explicit `model` is never switched — the judge is the caller's choice. `reviewTotalTimeoutMs` caps the whole review (evidence excerpting + lookups + judge rounds); per-call timeouts alone can't bound their sum.

## Example

```js
ai_review({
  goal: "Write a PID control module for STM32",
  files: ["src/pid.c", "src/pid.h"],
  diff: "working",
  plan: "Position-form PID; self-checked: anti-windup added, output clamped ±1000; trade-off: no derivative-on-measurement, judged unnecessary here",
  focus: "concurrency, edge cases, fixed-point overflow",
  must_have: "integral term has anti-windup; output clamped to ±1000",
  author_model: "your-model-name"
})
```

## Usage convention

Type `/review <judge-model> <task>` in the input box: it is one work unit — the execution model writes the plan (including the `取舍：` declaration), completes the task with real deliverables, then calls `ai_adjudicate` with those deliverables and fixes per findings before replying; the review happens before you see the answer. The plugin registers this slash command itself (`ctx.inject(['commands'], ...)` → `commands.register({name: 'review'})`); the handler steers the current agent with the review request instead of running a review directly. Use `auto` to fall back to the `reviewerModel` configured in `~/.dsh/ai-review/settings.json` — there is no built-in third-party default; if unconfigured the command returns an error. An explicit `provider/model` locks the provider; a bare model name is resolved against the gateway catalog with same-model provider failover. The steer drives the `ai_adjudicate` loop: a first failure comes back as `redo_required` (fix and resubmit under the same `run_id`), a failure at the attempt cap comes back as `escalated` — the agent stops, presents the findings and options to you, and waits for your decision instead of deciding on its own.

## Ecosystem

This repository is the **reviewer part** of the DSH plugin ecosystem. On its own it gives you `/review`, the `ai_review` / `ai_adjudicate` / `ai_review_resolve` / `ai_review_record` tools and the review record panel. When [workflow-engine](https://github.com/lmx494/workflow_engine) (the lubricant layer) is installed, it exposes `workflowBus` and this plugin additionally registers a `reviewer` slot adapter: `/sr`, `/srh`, `/wsr` and `/wsrh` then call `review()` deterministically at the review stage, using the judge model you passed to the command (runtime option `reviewModel`, never hard-coded). Other independently-usable parts on the same bus: [dsh-memory-domains](https://github.com/lmx494/dsh-memory-domains) (retrieval), [whitebox-workflow](https://github.com/lmx494/white_box-work) (planning), [dsh-ai-history](https://github.com/lmx494/ai-history) (run history). Install only what you need — together they form one verifiable pipeline.

## Design doc

[DESIGN.md](./DESIGN.md) — data flow, output contract, evidence budgets, model-family isolation, read-only lookup guardrails, and anti-hallucination verification.

## Review stats

```bash
node scripts/review-stats.mjs            # human-readable
node scripts/review-stats.mjs --json     # machine-readable
```

Reads `~/.dsh/ai-review/history.jsonl` and `resolutions.jsonl` and reports how many reviews ran, how many findings the judge raised, how many survived plan adjudication, and the **adoption rate** — `fixed` findings over findings the author actually declared on. `partially_fixed` does not count toward the numerator; withdrawn-by-plan findings are not in the denominator. Read-only: it never touches your review records.

## Tests

```bash
npm test   # 142 offline tests with injected mock chat, no network
```

---

# 中文文档

**装上它，你交付的每一份代码/文档/方案都会先被另一个模型家族的裁判挑一遍错**——真 bug 在用户发现之前先被发现。

DSH 本地插件：`ai_review` 工具——**把交付物交给异源模型做独立验收与第二意见审查**。

核心洞察：不同模型盲点不同。执行者写完代码/文档/方案后，召唤一个独立上下文的异源模型按统一协议挑错——靠的是 rubric + 带行号完整证据 + 确定性原文核验 + 结构化输出契约。

## 安装

**方式一：npm（推荐）**

已发布到 npm，一条命令装好：

```cmd
dsh plugin --profile web add dsh-ai-review
```

也可以直接从 GitHub 装：

```cmd
dsh plugin --profile web add github:lmx494/dsh-ai-review
```

**方式二：本地开发**

放到 `~/.dsh/local-plugins/dsh-ai-review/` 并在 DSH 插件配置中启用（`cordis.patch.yml` 已备好），或 link 进 profile 的 `package.json`。

## 两分钟上手

1. 装上（上面的命令），重启 DSH。
2. 指向一个 OpenAI 兼容端点——DSH 内置网关（`http://127.0.0.1:8326/v1`）是默认值，换成别的也行。密钥写进 `~/.dsh/ai-review/settings.json`：

```json
{
  "baseUrl": "http://127.0.0.1:8326/v1",
  "apiKeyFile": "~/.dsh/openai-gateway/api-key",
  "reviewerModel": "<选一个和写代码的模型不同家族的模型>"
}
```

3. 一条命令跑完整个工作单元：执行任务，并在交付前自审：

```
/review <裁判模型> 给 src/pid.c 写一份 PID 模块
```

`/review` 是**一条命令完成「写施工说明 → 完成任务 → 送审 → 按 findings 修正 → 交付」**：handler 用 steer 要求当前会话模型先写施工说明（必须含"取舍："）、真正完成任务并产出文件或文本，**任务完成后**才调用 `ai_adjudicate` 提交新交付物与施工说明；明确禁止在任务未完成时拿旧内容或空交付物交审。handler 自己既不写代码也不直接调裁判；审查与修正发生在你看到最终答案之前。

裁判模型按网关的模型目录做最长前缀匹配。模型名里带空格时用引号包起来，避免被拆成多个参数，如 `/review "Qwen 3.8 Max" 审查这份代码`。你拿到的是结构化结论——**你刚写的代码不会被裁判改动**。

4. 改完之后声明处理结果：

```
ai_review_resolve({review_id, items: [{id: "F1", action: "fixed", change: "补了空指针检查"}, {id: "F2", action: "not_fixed", reason: "有意为之：调用方保证非空"}]})
```

没改的条目标为待人工复核。随时用 `ai_review_record` 看完整记录。

不用再配别的，`reviewerModel` 是唯一真正需要的字段。

## 它做什么

- `ai_review({goal, files, plan?, diff?, focus?, must_have?, model?, author_model?, root_dir?, lookup?})`
  → `{ok, verdict, confidence, pass, summary, findings[], meta}`（失败时 `{ok: false, error, meta}`）
- `files` 支持文件路径 / `{path,label}` / 内联文本 / `{text,label}`；所有材料自动附加行号，长文件行对齐分块摘录（超总预算提前跳过摘录请求并诚实标记）
- `diff` 支持 unified diff 文本、diff 文件路径或 `working` / `staged` / `HEAD`
- `plan` 施工说明（强烈推荐）：目标/方案/修正记录/取舍。**必须写明取舍**（为什么这么做、放弃了什么、已知限制）；确实没有就写"取舍：无（原因）"，空着或不写会直接报错（`requireTradeoff: false` 可关；审计划本身时把计划文档放 `files`、不传 `plan` 即可）。**修正记录**：只写自审后发现问题并已修改的条目，逐行"问题 → 改在哪（文件:行）→ 改了什么"；没发现问题不写（`record_checks` 返回 fulfilled / unfulfilled / missing_location，未兑现的按 high 级新问题提出）。提供后走**两遍审查**：第一遍裁判看不到 plan，只按交付物盲审；第二遍再拿 plan 裁决第一遍结论——已声明的取舍可撤销或降级对应 finding（必须引用 plan 原句，代码核对原句真实存在）。plan 不能豁免 must_have，`pass` 由第一遍锁定。被撤销的项放在 `withdrawn_findings`，不会消失。配置 `planBlindReview: false` 可回到一遍审查，`requirePlan: true` 可强制要求提供 plan
- **模型家族级隔离**：传 `author_model`（或由宿主自动透传）后，按模型家族去重（拦截如 `claude-sonnet-4` vs `anthropic/claude-opus-4` 同源审查）并自动切换到异源备选池
- **受控只读补证**：当传入 `root_dir`（或配置 `rootDir`）或 files 处于同一 `.git` 仓库内时，裁判可在白名单目录内执行最多 `maxLookupRounds` 轮只读查询（`read_lines` / `grep` / `list_files`），严禁越界与写入
- **确定性反幻觉核验**：返回前零成本反查每条 `finding` 的 `file` / `line` / `evidence` 是否命中真实送审或补证内容，标注 `verified: true|false` 与 `verify_note`
- **轻量留痕**：默认将审查指标摘要追加写入 `~/.dsh/ai-review/history.jsonl`（不存源码全文）；每次成功审查另存 `~/.dsh/ai-review/reviews/<review_id>.json`（finding 摘要与引文，≤120 字），供采纳声明按 id 查找
- **过程视图**：工具结果先输出由记录字段拼成的视图（第一遍盲审结论 → 第二遍按 plan 裁决 → 保留/撤销的问题及理由），再附完整 JSON；视图中不插入模型自然语言
- **记录面板**（DSH 网页客户端）：输入框上方和侧边栏各有一个"审查记录"按钮，点开是历史审查列表——结论、问题数、采纳状态、待人工复核项，点进去看由 `renderRecordCard` 拼好的详情。列表项可以删除：点一次进入待确认态，再点才真正删除（不可恢复，防误触）。数据来自 `/ai-review/api/records`、`/ai-review/api/record` 与 `POST /ai-review/api/records/delete`，三者都只走宿主自己的会话鉴权（`connection.admit`）：未登录 401、跨域 403；宿主没有 `connection` 服务 403，宿主判定出错或给不出身份 503——鉴权不可用时一律拒绝，没有更弱的兜底围栏（需要 DSH ≥ 0.2.3）
- **记录卡片** `ai_review_record({review_id?})`：只读。把存档与采纳声明拼成一张紧凑卡片——第一遍 findings、第二遍裁决、保留/撤销的条目、谁改了什么、哪些仍待人工复核。纯代码拼接，不调模型、不联网
- **采纳声明** `ai_review_resolve({review_id, items})`：执行方按 finding id（F1、F2…，被撤销项 W1…）声明 `fixed / partially_fixed / not_fixed / disputed`。不调模型；不改不写的必须给理由；未修改、有异议的条目标为"需要人工复核"，记录标 `source: 'author_claim'`、`human_reviewed: false`
- **裁决循环** `ai_adjudicate({goal, files, plan?, must_have?, max_attempts?})`：第一次不合格 → `redo_required` 并附打回要求（执行方按要求修正、带同一 `run_id` 重新提交）；到尝试上限仍不合格（默认 2 次）→ `escalated`，停下把结论/findings/选项呈现给用户自己决定——agent 不得自行 accept（只有用户明确同意后才可传 `decision:"accept"`，记录标 `agent_relayed_unverified`）。通过判定 fail-closed（有 `must_have` 时必须裁判显式 `pass:true`，critical/high 永不通过）。每轮走完整 `ai_review` 链路、各有独立 `review_id`；运行状态存 `~/.dsh/ai-review/adjudications/`，只传 `run_id` 即可只读查询。执行者始终是会话里的模型（选择器里的模型）：它用宿主文件工具写/改真实文件并以路径放进 `files`，插件只裁判不代跑生成；想换执行者就切会话模型、带同一 `run_id` 续跑即可
- 只给意见，不执行：永不修改被审对象

## 配置

`cordis.patch.yml` 改通用默认；本机差异写 `~/.dsh/ai-review/settings.json`（优先级更高，不进 git）：

```json
{
  "baseUrl": "http://127.0.0.1:8326/v1",
  "apiKeyFile": "~/.dsh/openai-gateway/api-key",
  "reviewerModel": "kimi/kimi-k3",
  "reviewerFallbacks": ["其他家族模型名"],
  "reviewTotalTimeoutMs": 600000,
  "maxLookupRounds": 2,
  "planBlindReview": true,
  "requirePlan": false,
  "historyEnabled": true,
  "adjudicateMaxAttempts": 2
}
```

`baseUrl`/`apiKey` 可指向**任何 OpenAI 兼容端点**——DSH 内置网关只是默认值，付费 API/自建网关同样可用。

`reviewerFallbacks` 同时是**故障转移池**：走默认路由（未显式传 `model`）时，裁判调用遇 timeout/network/HTTP 等失败会自动换下一异源模型重试，`meta.note` 记录转移链；显式指定 `model` 时不换——裁判人选是调用方的决定。`reviewTotalTimeoutMs` 是整个 review（证据摘录+补证+多轮裁判）的总时限，单次调用超时管不住多次调用叠加。

## 使用示例

```js
ai_review({
  goal: "给 STM32 写一个 PID 控制模块",
  files: ["src/pid.c", "src/pid.h"],
  diff: "working",
  plan: "采用位置式 PID；已自查：积分抗饱和已加、输出限幅 ±1000；取舍：未做微分先行，认为本场景不需要",
  focus: "并发安全、边界条件、定点溢出",
  must_have: "积分项有抗饱和处理；输出限幅在 ±1000",
  author_model: "你的模型名"
})
```

## 使用约定

在输入框写 `/review <裁判模型> <任务>`：这是一个整体工作单元——执行模型先写施工说明（含"取舍："），完成任务并产出真实交付物，然后立刻调用 `ai_adjudicate` 送审，按 findings 修正后交付，审查发生在你看到答案之前。`/review` 本身不写代码也不直调裁判，而是用 steer 驱动同一会话模型完成整条链路。该斜杠命令由插件自己注册（`ctx.inject(['commands'], ...)` → `commands.register({name: 'review'})`），handler 用 steer 把审查请求交给当前 agent，不直接发起审查；裁判模型写 `auto` 则使用 `~/.dsh/ai-review/settings.json` 配置的 `reviewerModel`——插件没有内置第三方默认模型，未配置时命令直接报错；显式写 `provider/model` 可锁定供应商，裸模型名按网关目录解析并在同名 provider 间故障转移。steer 驱动的是 `ai_adjudicate` 裁决循环：第一次不合格返回 `redo_required`（按打回要求修正后带同一 `run_id` 重新提交），到尝试上限仍不合格返回 `escalated`——agent 停下把 findings 与选项呈现给你、等你决定，不再自行收尾。

## 生态协作

本仓库是 DSH 插件生态里的 **reviewer 零件**。单独安装时，它提供 `/review` 命令、`ai_review` / `ai_adjudicate` / `ai_review_resolve` / `ai_review_record` 工具与审查记录面板；装上 [workflow-engine](https://github.com/lmx494/workflow_engine)（润滑层）后，宿主暴露 `workflowBus`，本插件额外注册 `reviewer` 槽位适配器，`/sr`、`/srh`、`/wsr`、`/wsrh` 就会在审查阶段确定性地调用 `review()`，裁判模型取命令里指定的那个（运行参数 `reviewModel`，不会写死默认值）。同一条总线上的独立零件还有：[dsh-memory-domains](https://github.com/lmx494/dsh-memory-domains)（记忆检索）、[whitebox-workflow](https://github.com/lmx494/white_box-work)（白盒规划）、[dsh-ai-history](https://github.com/lmx494/ai-history)（历史实录）。按需单独安装，装齐后组合成一条可验证的流水线。

## 设计文档

[DESIGN.md](./DESIGN.md)——数据流、输出契约、证据预算、模型家族隔离、只读补证护栏与反幻觉核验机制。

## 审查统计

```bash
node scripts/review-stats.mjs            # 人读格式
node scripts/review-stats.mjs --json     # 机读格式
```

读 `~/.dsh/ai-review/history.jsonl` 与 `resolutions.jsonl`，报审查次数、裁判提出的问题数、plan 裁决后的保留数，以及**采纳率**——已修 ÷ 执行方实际声明处理的条目。部分修不计入分子，被 plan 撤销的条目不进分母。只读，不动你的审查记录。

## 测试

```bash
npm test   # 142 项离线测试，注入 mock chat，不碰网络
```
