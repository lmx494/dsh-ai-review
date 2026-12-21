# dsh-ai-review 教材：盯着 AI 写代码的那本

> 这本教材不教你写这个插件，只解决三件事：**这里能改什么、改了会不会坏、改完怎么验。**
> 读者定位：项目主人，不逐行读代码，但要能在 AI 改错时发现、在 AI 写偏时纠正。

---

## 0 一页速览

| 项目 | 内容 |
| --- | --- |
| 是什么 | DSH 本地插件，注册 4 个工具 + 1 个 Web 面板 |
| 四个工具 | `ai_review`（异源模型审查）、`ai_adjudicate`（裁决循环）、`ai_review_resolve`（采纳声明）、`ai_review_record`（记录卡片） |
| 不是什么 | PR 机器人、自动修复器、代码调度器、自动提交器 |
| 铁律 | 只给意见，**永不修改被审文件** |
| 关键设计 | 质量来自协议，不来自模型：固定评分标准 + 带行号证据 + 确定性引文核验 + 结构化输出 |
| 唯一网络出口 | `lib/llm.js`（OpenAI 兼容单轮调用） |
| 离线可测 | `node test/run.mjs`，注入 mock chat，不联网 |

---

## 1 整体目的与边界

**目的**：AI 写完代码/文档/方案后，交给**另一个模型家族**做独立验收，降低"大面上能用、具体有问题"的概率。

**为什么有效**：不是审查者更聪明，而是它**独立上下文、没有共同盲区**。所以协议比模型重要——换模型不影响质量下限。

**边界（刻意不做）**：
- 不读 git/PR 上下文之外的东西，不强绑 Git；
- 不自动修复，不自动重跑；
- 采纳声明是**执行方自述**，未修复/有异议的条目一律进"人工复核"，不会被静默关闭。

---

## 2 主流程地图

```
触发 → 送证 → 选裁判 → 调模型 → 解析/核验 → 两遍裁决 → 存档/留痕 → 回传
                                                      ↓
                                            执行方修复 → 采纳声明 → 面板/统计
```

| 步骤 | 干什么 | 代码 |
| --- | --- | --- |
| 1 触发 | 命令注入指令（指向 `ai_adjudicate`），或模型自主调用 | [index.js](../../index.js#L497-L535)、[工具注册 L386-L405](../../index.js#L386-L405) |
| 2 送证 | 解析 files/plan/diff、标注行号、分块 | [lib/files.js](../../lib/files.js) |
| 3 选裁判 | 家族隔离、裸名解析、Panel | [lib/models.js](../../lib/models.js)、[lib/model-catalog.js](../../lib/model-catalog.js) |
| 4 调模型 | 唯一网络出口 | [lib/llm.js](../../lib/llm.js) |
| 5 解析/核验 | 提取 JSON、引文反查 | [lib/json-util.js](../../lib/json-util.js)、[lib/verify.js](../../lib/verify.js) |
| 6 两遍裁决 | 先盲审，再按 plan 裁决 | [lib/plan-review.js](../../lib/plan-review.js) |
| 7 存档/留痕 | 归档 + JSONL | [lib/resolve.js](../../lib/resolve.js)、[lib/history.js](../../lib/history.js) |
| 8 回传 | 两段输出（人读 + 机读） | [lib/render.js](../../lib/render.js)、[index.js](../../index.js#L162-L165) |
| 9 采纳声明 | 逐条声明处理结果 | [index.js](../../index.js#L186-L220) |
| 10 面板/统计 | 列表、详情、删除、采纳率 | [client.js](../../client.js)、[scripts/review-stats.mjs](../../scripts/review-stats.mjs) |

---

## 3 前置知识（只列这本教材用到的）

| 知识 | 为什么需要 | 够用就行的标准 |
| --- | --- | --- |
| Node ESM | 全项目 `import`/`export`，无构建 | 知道 ESM 与 CJS 的区别、`createRequire` 作用 |
| 宿主插件模型 | `apply(ctx, config)` 里注册工具/路由/命令 | 知道 `ctx.effect`、`ctx.inject`、`ctx.tools.register` 的语义 |
| OpenAI 兼容接口 | 裁判调用就是 `POST /chat/completions` | 知道 messages、temperature、choices[0].message.content |
| JSON Schema | 工具参数由宿主先校验一遍 | 知道 `required`、`additionalProperties: false` 的含义 |
| JSONL | 留痕与采纳声明都是追加写 | 知道"一行一条、只增不改" |
| unified diff | 可选传 diff 给裁判 | 知道 `@@ -a,b +c,d @@` 含义 |

---

## 4 章节地图（对齐 zread 页面）

| 章 | 本教材 | 对应 zread | 状态 |
| --- | --- | --- | --- |
| 1 | [命令触发：为什么 /review 会让模型调工具](./01-command-trigger.md) | 13-host-wiring-and-tool-registration | ✅ 已完成 |
| 2 | 送证：files/plan/diff 怎么进提示词 | 5-evidence-assembly-and-budget-guardrails | 待写 |
| 3 | 选裁判：为什么必须是另一个家族 | 6-judge-model-resolution-rules、9-model-family-isolation | 待写 |
| 4 | 判词解析与反幻觉核验 | 7-structured-output-contract-parsing、10-anti-hallucination-quote-verification | 待写 |
| 5 | 两遍审查：先盲审再看计划书 | 8-two-pass-blind-plan-adjudication | 待写 |
| 6 | 结果怎么回来：两段输出与渲染 | 7、14 | 待写 |
| 7 | 存档与采纳声明：自述如何不变成事实 | 17-adoption-declaration-lifecycle | 待写 |
| 8 | 面板与删除：fail-closed 的边界 | 14-web-panel、12-fail-closed-api-admission-gate | 待写 |

---

## 5 怎么用这本教材

1. **每章结构固定**：职责 → 代码位置 → 必须看懂的点 → 可改旋钮 → 不要动 → 验收 → 自测。
2. **锚点优先于行号**：先按函数名/导出名定位，行号只作参考；对不上就说明本章过期。
3. **先自测再对答案**：每章末尾的自测题先自己讲一遍，再展开答案，差异处才是没懂的地方。
4. **改完两步验**：先 `node test/run.mjs`，再让 `ai_review` 审自己的改动（元用法）。
5. **只记反直觉点**：逐函数说明不写进教材，那部分看代码更快。

---

## 6 状态与维护

- 行号基准：2026-12-21 当前工作区（index.js 610 行，`node test/run.mjs` 137 项）。
- 漂移判定：章节里引用的函数名/导出名在代码中找不到 → 本章标记过期，先修锚点再看内容。
- 新增章节顺序：按 AI 调用链，不按目录结构。
