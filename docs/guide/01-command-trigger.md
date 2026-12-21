# 01 命令触发：为什么 `/review` 会让模型调用 `ai_review`

> 本章只回答一件事：**用户敲了一条命令，为什么最后是模型发起了工具调用？**
> 顺带回答：模型在这一刻能看见什么、计划书的要求是怎么落地的。

---

## 1.1 一句话结论

命令本身**不触发工具**，也不执行审查。它只做一件事：往会话里注入一条 user 指令。
模型在下一轮同时看到「工具清单」和「这条指令」，才决定发起 `ai_review` 调用。

因果链：

```
用户输入 /review → 宿主识别命令 → 插件 handler → agent.steer(一条 user 消息)
      → 下一轮模型上下文里多了这条指令 → 模型发起 ai_review tool call → execute → review()
```

---

## 1.2 两条触发路径，先分清

| 路径 | 入口 | 谁决定 | 代码 |
| --- | --- | --- | --- |
| A 模型自主 | `ctx.tools.register(TOOL)` | 模型自己判断 | [index.js L323-L337](../../index.js#L323-L337) |
| B 用户命令 | `commands.register({ name: 'review' })` | 用户输入 `/review` | [index.js L367-L403](../../index.js#L367-L403) |

- **A 路径没有代码强制**。注册工具等于把一份"说明书"放进模型的工具清单，调不调看描述措辞（[TOOL_DESCRIPTION L112-L122](../../index.js#L112-L122)）。
- **B 路径才有"确定性触发"**。但它的手段仍然是"说话"，不是"调用"。

---

## 1.3 B 路径逐步走一遍

1. **注册命令** — [L370-L374](../../index.js#L370-L374)
   命令名 `review`、描述、输入提示、`handler({ agent, rawInput })`。
   宿主只负责认出 `/review` 并把后面原文塞进 `rawInput`；**参数语法是插件自己的事**。

2. **解析参数** — [L375](../../index.js#L375)
   `parseReviewInput(rawInput, await getCatalogIds(cfg))`。
   先拉网关目录，是为了让"含空格的模型名"能切对（[parseReviewInput L433-L477](../../index.js#L433-L477)）。
   三个分支：引号包裹 → `auto/-/default` → 目录最长前缀贪心 → 回退首空格切分。

3. **生成 `model` 文案** — [L377-L383](../../index.js#L377-L383)
   按"裸名 / 完整 provider/model / 留空"生成三种互斥说法。
   目的不是给人看，是防止模型被自相矛盾的指令带跑（历史 bug 的修复）。

4. **注入指令** — [L384-L396](../../index.js#L384-L396)
   ```js
   agent.steer(createUserMessage({
     content: [{ type: 'text', text: '（插件指令）请立即调用 ai_review 工具…' }],
     source: { kind: 'user' },
   }))
   ```
   `createUserMessage` 懒加载宿主包，宿主缺失时用 `randomUUID` 兜底（[L409-L423](../../index.js#L409-L423)）。
   `source: { kind: 'user' }` 不是随意的：宿主 v4 只接受 producer-owned 的 source（[注释 L393-L395](../../index.js#L393-L395)）。

5. **立即回执** — [L397](../../index.js#L397)
   返回 `{ kind: 'success', text: '已提交审查请求…' }`。**这不是审查结果**，只是命令给用户的反馈。

6. **模型发起 tool call**
   下一轮上下文里有了这条 user 消息，工具清单里又有 `ai_review`，模型据此填参并调用；`execute` 才开始干活。

---

## 1.4 模型在这一刻能看见什么

| 能看见 | 来源 |
| --- | --- |
| 工具名、描述、每个参数说明 | [TOOL L133-L170](../../index.js#L133-L170) |
| `required: ['goal','files']`、`additionalProperties: false` | 同上；由宿主先校验一遍 |
| 注入的 user 消息全文（含 `model` 文案） | [L386-L392](../../index.js#L386-L392) |
| 会话里已有的交付物（路径或内联文本） | 宿主上下文 |

**看不见**：插件源码、`render` 的输出（那是结果不是输入）、配置项的值（只体现在描述文案里）、本教材。

> 易误解：`presentCall` 只影响工具卡的 UI 展示，**不影响模型输入**（[L169](../../index.js#L169)）。

---

## 1.5 计划书要求：软硬两层

| 层 | 位置 | 作用 |
| --- | --- | --- |
| 软（提示词） | [L116](../../index.js#L116)、[L145](../../index.js#L145) | 告诉模型"必须写明取舍，没有就写取舍：无（原因）" |
| 硬（代码） | [lib/review.js L561-L571](../../lib/review.js#L561-L571) | `checkPlanDeclaration` 不合格直接抛错，审查不开始 |

三个容易记混的开关：

- `requirePlan` 默认 **false**（[L68](../../index.js#L68)）：不强迫传 plan；
- `requireTradeoff` 默认 **true**（[L69](../../index.js#L69)）：**一旦传了 plan**，就必须带取舍；
- `plan` 必须单独传，不能写进被审文件，否则第一遍盲审失效（[L117](../../index.js#L117)）。

---

## 1.6 可改旋钮

| 想改什么 | 改哪 | 改完怎么验 |
| --- | --- | --- |
| 命令描述 / 输入提示 | [L372-L373](../../index.js#L372-L373) | 输入 `/review` 看提示文案 |
| 注入给模型的指令措辞 | [L386-L392](../../index.js#L386-L392) | 实测一次，看模型是否照填 goal/files/plan |
| AI 自主调用的触发条件 | [TOOL_DESCRIPTION L112-L122](../../index.js#L112-L122) | 不加命令直接说"帮我审一下"，看是否调用 |
| 参数说明（不改参数名） | [L139-L153](../../index.js#L139-L153) | 看模型填参是否更准 |
| 是否强制 plan / 取舍 | `settings.json` 的 `requirePlan`、`requireTradeoff` | 漏传/漏写取舍，应报错 |

---

## 1.7 不要动

- 工具名 `ai_review`、参数名（`goal/files/plan/model/...`）、`required`：改了要同步 `execute` 校验、描述文案和测试。
- `source: { kind: 'user' }`：换掉会被宿主拒收。
- [execute 的入参校验 L161-L168](../../index.js#L161-L168)：这是第二层防护，第一层是宿主的 Schema。
- `parseReviewInput` 的错误分支：已有测试锁定（漏空格、只写模型名、只写 auto）。

---

## 1.8 验收

```bash
node test/run.mjs          # 全量离线测试，当前 116 项
```

实测三条：

1. `/review auto 审查我刚改的删除接口` → 应产生 `ai_review` 调用，`files` 指向真实产物。
2. `/review auto` → 应返回"缺少任务描述"，不发请求。
3. 传了 plan 但没写取舍 → `review()` 应抛错，审查不开始。

---

## 1.9 自测（先自己讲，再展开）

<details>
<summary>Q1：为什么注册工具还不够，还要注册命令？</summary>

注册工具只让模型"知道有这个能力"，调不调是概率问题；命令提供一个**确定性入口**：用户输入后必定注入指令，模型下一步必定看到"请立即调用"。前者靠文案，后者靠对话注入。

</details>

<details>
<summary>Q2：命令 handler 为什么不直接调用 review()？</summary>

直接调用会绕过模型的三件事：把 `files` 从会话里挑出来、把 `plan` 整理成施工说明、审查后按 findings 修复并声明采纳。handler 只负责"把意图翻译成指令"，执行留给模型。

</details>

<details>
<summary>Q3：既然 `requirePlan` 默认 false，为什么还会因为 plan 报错？</summary>

两个开关管两件事：`requirePlan` 管"有没有传"，`requireTradeoff` 管"传了有没有写取舍"。默认不逼你传，但只要传了就必须合格。

</details>

---

## 下一章

02 送证：files/plan/diff 怎么进提示词（待写）
