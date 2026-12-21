# 01 命令触发：为什么 `/review` 会让模型调用 `ai_adjudicate`

> 本章只回答一件事：**用户敲了一条命令，为什么最后是模型发起了工具调用？**
> 顺带回答：模型在这一刻能看见什么、计划书的要求是怎么落地的。
>
> 行号基准：2026-12-21 当前工作区（index.js 610 行）。对不上时先按函数名/导出名定位。

---

## 1.1 一句话结论

命令本身**不触发工具**，也不执行审查。它只做一件事：往会话里注入一条 user 指令。
模型在下一轮同时看到「工具清单」和「这条指令」，才决定发起 `ai_adjudicate`（裁决循环）调用；
裁决循环内部每一次尝试再走完整的 `review()` 链路。

因果链：

```
用户输入 /review → 宿主识别命令 → 插件 handler 解析参数 → agent.steer(一条 user 消息)
      → 下一轮模型上下文里多了这条指令 → 模型发起 ai_adjudicate tool call
      → execute → adjudicate() → 每次尝试 review()
          ├─ 不合格且还有次数 → redo_required（带同一 run_id 重交）
          ├─ 到上限仍不合格 → escalated（停下等用户决定）
          └─ 通过 → passed（模型再调 ai_review_resolve 声明采纳）
```

---

## 1.2 两条触发路径，先分清

| 路径 | 入口 | 谁决定 | 代码 |
| --- | --- | --- | --- |
| A 模型自主 | `ctx.tools.register(...)` 注册 4 个工具 | 模型自己判断 | [index.js L386-L405](../../index.js#L386-L405) |
| B 用户命令 | `commands.register({ name: 'review' })` | 用户输入 `/review` | [index.js L497-L535](../../index.js#L497-L535) |

四个工具：`ai_review`（单次审查，[L138-L175](../../index.js#L138-L175)）、`ai_review_resolve`（采纳声明，[L186-L220](../../index.js#L186-L220)）、`ai_adjudicate`（裁决循环，[L235-L278](../../index.js#L235-L278)）、`ai_review_record`（记录卡片，[L355-L375](../../index.js#L355-L375)）。

- **A 路径没有代码强制**。注册工具等于把一份"说明书"放进模型的工具清单，调不调看描述措辞（[TOOL_DESCRIPTION L116-L127](../../index.js#L116-L127)、[ADJUDICATE_DESCRIPTION L224-L233](../../index.js#L224-L233)）。
- **B 路径才有"确定性触发"**。但它的手段仍然是"说话"，不是"调用"。

---

## 1.3 B 路径逐步走一遍

1. **注册命令** — [L501-L531](../../index.js#L501-L531)
   命令名 `review`（L502）、描述（L503）、输入提示（L504）、`handler({ agent, rawInput })`（L505）。
   宿主只负责认出 `/review` 并把后面原文塞进 `rawInput`；**参数语法是插件自己的事**。

2. **解析参数** — [L506](../../index.js#L506)
   `parseReviewInput(rawInput, await getCatalogIds(cfg))`（解析器在 [L565-L610](../../index.js#L565-L610)，`getCatalogIds` 见 [L35](../../index.js#L35)）。
   先拉网关目录，是为了让"含空格的模型名"能切对。分支优先级：
   引号包裹 → `auto/-/default` → 目录最长前缀贪心（`splitModelPrefix`）→ 回退首空格切分；
   另有两条防呆：`provider/model` 后紧跟中文（漏空格）、单个 `provider/model` 词（漏任务）都会直接报错而不是当任务送审（[L595-L605](../../index.js#L595-L605)）。

3. **生成 `model` 文案** — [L509-L514](../../index.js#L509-L514)
   按"裸名 / 完整 provider/model / 留空"生成三种互斥说法。
   目的不是给人看，是防止模型被自相矛盾的指令带跑（历史 bug 的修复）。

4. **注入指令** — [L515-L528](../../index.js#L515-L528)
   ```js
   const createUserMessage = await loadCreateUserMessage()
   agent.steer(createUserMessage({
     content: [{ type: 'text', text: [
       '（插件指令）请立即调用 ai_adjudicate 工具（裁决循环），审查本会话中以下任务的交付物：…',
       // goal/files/plan/model 怎么填；redo_required / passed / escalated 三分支怎么处理
     ].join('\n') }],
     source: { kind: 'user' },
   }))
   ```
   `createUserMessage` 懒加载宿主包，宿主缺失时用 `randomUUID` 兜底（[L543-L555](../../index.js#L543-L555)）。
   `source: { kind: 'user' }` 不是随意的：宿主 v4 只接受 producer-owned 的 source（[注释 L525-L527](../../index.js#L525-L527)）。
   指令里明确要求：`passed` 后按 findings 调 `ai_review_resolve`；`escalated` 后立即停下等用户拍板，禁止自行传 `decision:"accept"`。

5. **立即回执** — [L529](../../index.js#L529)
   返回 `{ kind: 'success', text: '已提交审查请求…' }`。**这不是审查结果**，只是命令给用户的反馈。

6. **模型发起 tool call**
   下一轮上下文里有了这条 user 消息，工具清单里又有 `ai_adjudicate`，模型据此填参并调用。
   `execute`（[L266-L272](../../index.js#L266-L272)）调 `adjudicate()`（[lib/judge.js L475](../../lib/judge.js#L475)）：
   每次尝试走 `review()`（[lib/judge.js L339](../../lib/judge.js#L339)），按结果返回
   `passed`（[L423](../../lib/judge.js#L423)）/ `redo_required`（[L443](../../lib/judge.js#L443)）/ `escalated`（[L460](../../lib/judge.js#L460)）。
   运行状态落盘 `~/.dsh/ai-review/adjudications/`，只传 `run_id` 可只读查询；`decision:"accept"` 只在 escalated 后有效（[L204-L214](../../lib/judge.js#L204-L214)）。

---

## 1.4 模型在这一刻能看见什么

| 能看见 | 来源 |
| --- | --- |
| 4 个工具名、描述、每个参数说明 | [TOOL L138-L161](../../index.js#L138-L161)、[RESOLVE_TOOL L186-L210](../../index.js#L186-L210)、[ADJUDICATE_TOOL L235-L261](../../index.js#L235-L261)、[RECORD_TOOL L355-L363](../../index.js#L355-L363) |
| `ai_review` 的 `required: ['goal','files']`、`additionalProperties: false` | [L142](../../index.js#L142)、[L160](../../index.js#L160)；由宿主先校验一遍 |
| `ai_adjudicate` 的参数说明（新建必填 `goal`，续跑用 `run_id` + 完整新 `files`） | [L241-L260](../../index.js#L241-L260) |
| 注入的 user 消息全文（含 `model` 文案与循环规则） | [L516-L528](../../index.js#L516-L528) |
| 会话里已有的交付物（路径或内联文本） | 宿主上下文 |

**看不见**：插件源码、`render` 的输出（那是结果不是输入）、配置项的值（只体现在描述文案里）、本教材。

> 易误解：`presentCall` 只影响工具卡的 UI 展示，**不影响模型输入**（[L174](../../index.js#L174)、[L273-L277](../../index.js#L273-L277)）。

---

## 1.5 计划书要求：软硬两层

| 层 | 位置 | 作用 |
| --- | --- | --- |
| 软（提示词） | [L120](../../index.js#L120)、[L150](../../index.js#L150) | 告诉模型"必须写明取舍，没有就写取舍：无（原因）" |
| 硬（代码） | [lib/review.js L569-L574](../../lib/review.js#L569-L574) | `checkPlanDeclaration` 不合格直接抛错，审查不开始 |

三个容易记混的开关：

- `requirePlan` 默认 **false**（[L69](../../index.js#L69)）：不强迫传 plan；
- `requireTradeoff` 默认 **true**（[L70](../../index.js#L70)）：**一旦传了 plan**，就必须带取舍；
- `planBlindReview` 默认 **true**（[L68](../../index.js#L68)）：有 plan 时两遍审查，第一遍盲审、第二遍按 plan 裁决（[lib/review.js L576](../../lib/review.js#L576)）；`plan` 必须单独传，不能写进被审文件，否则第一遍盲审失效（[L121](../../index.js#L121)）。

---

## 1.6 可改旋钮

| 想改什么 | 改哪 | 改完怎么验 |
| --- | --- | --- |
| 命令描述 / 输入提示 | [L503-L504](../../index.js#L503-L504) | 输入 `/review` 看提示文案 |
| 注入给模型的指令措辞 | [L517-L524](../../index.js#L517-L524) | 实测一次，看模型是否照填 goal/files/plan 并遵守循环规则 |
| AI 自主调用的触发条件 | [TOOL_DESCRIPTION L116-L127](../../index.js#L116-L127)、[ADJUDICATE_DESCRIPTION L224-L233](../../index.js#L224-L233) | 不加命令直接说"帮我审一下"，看是否调用 |
| 参数说明（不改参数名） | [L143-L158](../../index.js#L143-L158)、[L241-L260](../../index.js#L241-L260) | 看模型填参是否更准 |
| 是否强制 plan / 取舍 / 两遍审查 | `settings.json` 的 `requirePlan`、`requireTradeoff`、`planBlindReview` | 漏传/漏写取舍，应报错 |
| 裁决尝试次数 | `settings.json` 的 `adjudicateMaxAttempts`（默认 2，钳 1-5） | 连续两次不合格应返回 `escalated` |

---

## 1.7 不要动

- 工具名 `ai_review` / `ai_review_resolve` / `ai_adjudicate` / `ai_review_record`、参数名、`required`：改了要同步 `execute` 校验、描述文案和测试。
- `source: { kind: 'user' }`：换掉会被宿主拒收。
- [execute 的入参校验 L167-L168](../../index.js#L167-L168)：这是第二层防护，第一层是宿主的 Schema。
- `parseReviewInput` 的错误分支：已有测试锁定（漏空格、只写模型名、只写 auto）。

---

## 1.8 验收

```bash
node test/run.mjs          # 全量离线测试，当前 137 项
```

实测三条：

1. `/review auto 审查我刚改的删除接口` → 应产生 `ai_adjudicate` 调用（内部走 `review()`），`files` 指向真实产物。
2. `/review auto` → 应返回"缺少任务描述"，不发请求。
3. 传了 plan 但没写取舍 → `review()` 应抛错，审查不开始。

---

## 1.9 自测（先自己讲，再展开）

<details>
<summary>Q1：为什么注册工具还不够，还要注册命令？</summary>

注册工具只让模型"知道有这个能力"，调不调是概率问题；命令提供一个**确定性入口**：用户输入后必定注入指令，模型下一步必定看到"请立即调用 ai_adjudicate"。前者靠文案，后者靠对话注入。

</details>

<details>
<summary>Q2：命令 handler 为什么不直接调用 adjudicate()？</summary>

直接调用会绕过模型的三件事：把 `files` 从会话里挑出来、把 `plan` 整理成施工说明、审查后按 findings 修复并声明采纳。handler 只负责"把意图翻译成指令"，执行留给模型；插件只负责裁判、计数和落盘。

</details>

<details>
<summary>Q3：既然 `requirePlan` 默认 false，为什么还会因为 plan 报错？</summary>

两个开关管两件事：`requirePlan` 管"有没有传"，`requireTradeoff` 管"传了有没有写取舍"。默认不逼你传，但只要传了就必须合格。

</details>

<details>
<summary>Q4：为什么 `/review` 注入的是 `ai_adjudicate` 而不是 `ai_review`？</summary>

单次 `ai_review` 只给意见，是否重做、何时停由模型自己说了算，容易"只口头说已改"就收尾。`ai_adjudicate` 是插件侧状态机：首检不合格返回 `redo_required` 强制带同一 `run_id` 重交，到上限返回 `escalated` 停下等用户决定；每次尝试内部仍走完整 `review()`，所以审查质量链路没有变短。

</details>

---

## 下一章

02 送证：files/plan/diff 怎么进提示词（待写）
