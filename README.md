# dsh-ai-review

DSH 本地插件：`ai_review` 工具——**把交付物交给异源模型做独立验收与第二意见审查**。

核心洞察：不同模型盲点不同。执行者写完代码/文档/方案后，召唤一个独立上下文的异源模型按统一协议挑错——靠的是 rubric + 带行号完整证据 + 确定性原文核验 + 结构化输出契约。

## 它做什么

- `ai_review({goal, files, plan?, diff?, focus?, must_have?, mode?, model?, author_model?, root_dir?, lookup?, panel?})`
  → `{ok, verdict, confidence, pass, summary, findings[], meta}`（失败时 `{ok: false, error, meta}`）
- `files` 支持文件路径 / `{path,label}` / 内联文本 / `{text,label}`；所有材料自动附加行号，长文件行对齐分块摘录（超总预算提前跳过摘录请求并诚实标记）
- `diff` 支持 unified diff 文本、diff 文件路径或 `working` / `staged` / `HEAD`
- `plan` 施工说明（强烈推荐）：目标/方案/自查承诺/取舍。**必须写明取舍**（为什么这么做、放弃了什么、已知限制）；确实没有就写"取舍：无（原因）"，空着或不写会直接报错（`requireTradeoff: false` 可关，`mode=plan` 不检查）。提供后走**两遍审查**：第一遍裁判看不到 plan，只按交付物盲审；第二遍再拿 plan 裁决第一遍结论——已声明的取舍可撤销或降级对应 finding（必须引用 plan 原句，代码核对原句真实存在），未兑现的自查承诺作为新问题提出。plan 不能豁免 must_have，`pass` 由第一遍锁定。被撤销的项放在 `withdrawn_findings`，不会消失。配置 `planBlindReview: false` 可回到一遍审查，`requirePlan: true` 可强制要求提供 plan
- **模型家族级隔离**：传 `author_model`（或由宿主自动透传）后，按模型家族去重（拦截如 `claude-sonnet-4` vs `anthropic/claude-opus-4` 同源审查）并自动切换到异源备选池；支持 `modeModels` 按场景路由
- **受控只读补证**：当传入 `root_dir`（或配置 `rootDir`）或 files 处于同一 `.git` 仓库内时，裁判可在白名单目录内执行最多 `maxLookupRounds` 轮只读查询（`read_lines` / `grep` / `list_files`），严禁越界与写入
- **确定性反幻觉核验**：返回前零成本反查每条 `finding` 的 `file` / `line` / `evidence` 是否命中真实送审或补证内容，标注 `verified: true|false` 与 `verify_note`
- **可选双模型 Panel**：传 `panel: true`（或配置 `securityPanel: true`）并发调用两个不同家族模型交叉审查，按共识度标注 `consensus` / `single_model`
- **轻量留痕**：默认将审查指标摘要追加写入 `~/.dsh/ai-review/history.jsonl`（不存源码全文）；每次成功审查另存 `~/.dsh/ai-review/reviews/<review_id>.json`（finding 摘要与引文，≤120 字），供采纳声明按 id 查找
- **过程视图**：工具结果先输出人读版（第一遍盲审结论 → 第二遍按 plan 裁决 → 保留/撤销的问题及理由），再附完整 JSON
- **采纳声明** `ai_review_resolve({review_id, items})`：执行方按 finding id（F1、F2…，被撤销项 W1…）声明 `fixed / partially_fixed / not_fixed / disputed`。不调模型；不改不写的必须给理由；未修改、有异议的条目标为"需要人工复核"，记录标 `source: 'author_claim'`、`human_reviewed: false`
- 只给意见，不执行：永不修改被审对象

## 安装

本地插件，放到 `~/.dsh/local-plugins/dsh-ai-review/` 并在 DSH 插件配置中启用（`cordis.patch.yml` 已备好）。

## 配置

`cordis.patch.yml` 改通用默认；本机差异写 `~/.dsh/ai-review/settings.json`（优先级更高，不进 git）：

```json
{
  "baseUrl": "http://127.0.0.1:8326/v1",
  "apiKeyFile": "~/.dsh/openai-gateway/api-key",
  "reviewerModel": "qodercn/q37fmodel",
  "reviewerFallbacks": ["其他家族模型名"],
  "modeModels": {
    "security": "更严格的模型名"
  },
  "panelModels": ["第二异源模型名"],
  "securityPanel": false,
  "reviewTotalTimeoutMs": 600000,
  "maxLookupRounds": 2,
  "planBlindReview": true,
  "requirePlan": false,
  "historyEnabled": true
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
  author_model: "你的模型名",
  panel: true
})
```

## 使用约定

输入框写 `/review <裁判模型> <任务>`：执行模型完成任务后把产出送指定裁判模型独立审查。该斜杠指令依赖 `~/.dsh/AGENTS.md` 第七节的提示词约定触发 agent 调用 `ai_review`，并非插件代码层注册的独立命令。

## 设计文档

[DESIGN.md](./DESIGN.md)——数据流、输出契约、证据预算、模型家族隔离、只读补证护栏与反幻觉核验机制。

## 测试

```bash
npm test   # 64 项离线测试，注入 mock chat，不碰网络
```
