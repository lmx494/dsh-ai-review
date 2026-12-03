# dsh-ai-review 价值评估报告（v2，已按 M3.1flash 裁判意见修订）

任务（m00001/m00066）：检查本项目有没有用、GitHub 上有没有完全类似的项目、项目有没有实际意义。
执行模型：raccoon/sn-qwen4-max。裁判模型：minimax/MiniMax-M3.1-Flash（即用户所指 M3.1flash）。
审查记录：verdict=request_changes，confidence 0.9~0.96，两轮共 9 条独立 findings（2 high + 3 medium + 其余 low/medium），全部经引文落地核验。本 v2 已逐条回应，修订处标【裁判修正】。

## 一、这个项目有没有用 —— 有，链路已端到端验证；"日常使用"证据有限【裁判修正】

**功能定位**：DSH 本地插件，注册 `ai_review` 工具——把 agent 刚写完的交付物（任意文件/内联文本，不强绑 git/PR）交给**异源模型**做独立审查，返回结构化判定（verdict + 分级 findings + 逐条原文核验）。

**代码事实**（全部已读源码核实；版本基线：工作区当前文件，无 git commit SHA 可引，目录非 git 仓库）：
- 总量约 1700 行（index.js 166 + lib/review.js 517 + lib/models.js 143 + lib/files.js 157 + lib/verify.js 334 + lib/workspace.js 210 + lib/history.js 69 + lib/llm.js 75），另有 444 行离线测试。
- 实测 `node test/run.mjs`：**38 passed, 0 failed**（2026-12-02 本机运行）。
- 本会话系统提示中已注册 `ai_review` 工具，且 ~/.dsh/AGENTS.md 第七节定义了 `/review` 调用约定——本报告通过该插件流程产出，属于**单次端到端验证**。留痕核查（~/.dsh/ai-review/history.jsonl）：共 7 条记录、全部来自本次评估会话（2026-12-02），无跨日期/跨任务使用记录。原稿"已投入日常使用"断言证据不足，撤回。【裁判修正：high】

**核心机制**（每项都有实现与测试覆盖）：
1. **模型家族级同源隔离**（lib/models.js:11-25）：13 条家族正则（claude/openai/gemini/deepseek/qwen/llama/mistral/grok/glm/kimi/minimax…），防止"claude-sonnet 写、claude-opus 审"的同源盲区；含 Cognition SWE→kimi 基座归类这类细节。
2. **确定性引文落地核验**（lib/verify.js:128-181）：零 LLM 成本，逐条反查 finding 的 file/line/evidence 是否命中真实送审内容；行号容差 ±2；引文拆段全命中才算 verified；编造尾巴、行号越界、空引文都标 false 并给出原因。**边界**：只验证引文能否定位，不验证 finding 语义正确性——真实但无关的引文可通过，正确 finding 也可能因拆段/行号规则被误杀；误杀/漏检率未评估。【裁判修正：medium】
3. **受控只读补证**（lib/workspace.js）：裁判可发起最多 N 轮 read_lines/grep/list_files，realpathSync 边界校验拦截目录穿越与软链逃逸（测试覆盖 `../` 越界一例）。**边界**：未论证 TOCTOU/软链竞态防护，"防逃逸"限于已测场景，非完整威胁模型保证。【裁判修正：low】
4. **双模型 Panel**（lib/verify.js:221-334）：两个异源模型并发独立审查，findings 按文件+行距≤5 或 msg Jaccard≥0.38 聚类，标注 consensus/single_model，verdict 取最严。
5. **证据预算护栏**（lib/review.js:406-435）：总字符 40k、摘录调用 20 次上限，超预算文件如实标记"未送审"而非假装看过。
6. **JSONL 留痕**（lib/history.js）：记录指标不存源码，可统计**引文未命中率**（verified=false 比例）；语义误报率需人工真值标注才可统计，原稿"统计误报率反哺 rubric"表述过强。【裁判修正：medium】

## 二、GitHub 上有没有"完全类似"的项目 —— 本次有限检索未发现全组合相同者；单项机制均有先例，赛道拥挤

检索方式披露【裁判修正：medium】：web_search 5 组关键词（multi-model cross review / PR-Agent / llm-review panel / claude-reviewer-for-codex / hallucination citation verification），2026-12-02，取前 10 来源；未 clone 任何竞品验证代码，能力描述均来自发布页（未验证）。"未发现"限定于本次检索范围，不等于全网不存在。

| 项目 | 与本项目重叠的机制 | 差异 |
|---|---|---|
| [ai-jury](https://pypi.org/project/ai-jury/1.27.0/) | 跨厂商多模型审同一 diff、交叉质证、核验 findings、聚合单一 verdict | 驱动 CLI agent + API + 本地模型，面向 PR/diff/issue；无 DSH 原生插件 |
| [adversarial-review](https://pypi.org/project/adversarial-review/0.2.1/) | **作者家族排除** + 多模型 panel + 确定性验证 + 脚本算 PASS/FAIL | SKILL.md 形态跑在 Claude Code/Codex CLI；重确定性检查（SAST/mutation/DAST） |
| [antemortem](https://pypi.org/project/antemortem/0.12.4/) | **逐条 file:line 引文机器核验**、fabrication rate 可作 CI 门禁 | 只做核验层，不做审查编排 |
| [BriefCheck](https://github.com/yulongwu-x/briefcheck) | 抓 AI review 幻觉行号/引文，Claude Code Stop hook 强制自纠 | 同上，纯核验器 |
| [llm-panel](https://pypi.org/project/llm-panel/0.1.8/) | N 个互不可见的独立裁判 + 匿名 rebuttal 轮 + miss rate 基准 | 功能表面比本项目 Panel 多对抗复议与召回基准（实现成熟度未验证） |
| [llama-review](https://github.com/artttj/llama-review) | 多模型分域审查、结果合并去重排序 | 按领域分工而非同证据交叉 |
| [claude-reviewer-for-codex](https://glama.ai/mcp/servers/adsorce/claude-reviewer-for-codex) | 异源第二模型、disposable snapshot 内自由翻代码、结构化 findings | **MCP server 形态**（可经 MCP 桥接入支持 MCP 的宿主）；快照可跑测试；DESIGN.md 明确引用过它 |
| [PR-Agent](https://www.qodo.ai/blog/qodo-is-handing-pr-agent-over-to-the-community/) | prompt 注入围栏措辞（DESIGN.md 自认借鉴）、PR 审查 | 绑定 git 平台 PR 流程 |
| [codex-review skill](https://raw.githubusercontent.com/tonydzi/second-brain-starter-kit/refs/heads/master/skills/codex-review/SKILL.md) | "Claude 查 Codex"跨厂商互审约定 | 薄 broker，无核验/预算/留痕 |

**结论（分层表述）**【裁判修正：medium】：
- **核心能力层**（跨模型独立审查+引文核验+证据补全+结果聚合）：ai-jury、adversarial-review 高度重叠，**单看机制没有一项是独创**。
- **宿主集成层**：所列项目中未发现 DSH 原生插件形态；但 claude-reviewer-for-codex 是 MCP server，若 DSH 支持 MCP 连接则可桥接使用（DSH 的 MCP 支持情况未验证），故"外部项目无法进入 DSH"的原断言撤回，改为"所列项目未提供 DSH 原生插件，集成成本最低的是本插件"。
- "完全类似"若按全功能并集+DSH 形态定义则近似按定义成立（裁判指出的判据问题），故本报告不以"全网唯一"为结论，只陈述上述两层事实。

## 三、有没有实际意义 —— 对 DSH 自用有工程价值；效益主张缺乏真值数据支撑【裁判修正】

**支持有意义的证据（强度如实标注）**：
1. DESIGN.md §1 的核心洞察有个案实证：memory-domains 插件由强模型写完后，较弱模型挑出真 bug——价值来自独立上下文+好 rubric+完整证据+结构化契约。**这是单一个案，不是统计证明**；llm-panel/ai-jury 等项目的存在说明多方在做同类事情（需求信号），但不能替代本插件自身的检出率/误报率/基线对照数据——这些数据目前不存在。【裁判修正：high】
2. DSH 生态内集成缺口：DSH 无内置异源审查工具（未验证官方路线图）；本插件以原生工具注册，任何会话/agent 可直接调用，集成成本低于桥接外部 MCP/CLI。
3. 引文核验+预算护栏+"未送审如实标记"的诚实性设计有实现与测试支撑；38 项测试全绿说明**离线逻辑正确性**达标，不等于实际审查效果优于同类（无对照实验）。【裁判修正：medium】
4. 链路可用性：本次评估完成"执行→送审→裁判挑错→修订"闭环，且裁判确实挑出了本报告初稿的 3 处实质夸大（生产使用/赛道验证/集成断言）——这本身是"异源审查能挑出作者盲点"的一个新个案证据。

**削弱意义的因素**：
1. 赛道拥挤：ai-jury 有交叉质证、llm-panel 有 rebuttal+召回基准、adversarial-review 有确定性检查矩阵——本项目 Panel 只是"并发+聚类取最严"，**功能表面已被超越**（实现与实际效果对比未验证，原稿"机制上已被超越"降格为此表述）。【裁判修正：medium】
2. 家族正则表是维护负担：新模型名层出不穷，漏归类退化为字符串判重（当前表对 2026 下半年新模型覆盖率未验证）。
3. confidence 自报不可校准（DESIGN.md 自认）；pass 只由 must_have 决定——协议质量下限取决于使用者。
4. 若 DSH 官方内置同类工具，或用户迁移到 Claude Code/Codex 生态，集成价值即消失。
5. **工具层缺陷（本次实测发现）**：minimax 路由两次成功审查（history.jsonl 有 ok:true 记录）但工具返回 "value is not lossless JSON" 序列化错误，结果只能从留痕/直连网关复现取回——插件输出渲染层对非 ASCII/特殊字符存在兼容性问题，影响可用性（test/judge-direct.mjs 为复现脚本）。

**净判断**：作为 DSH 用户的自用工具，**有工程价值**——约 1700 行把一套结构完整的审查协议搬进 DSH，离线测试全绿，诚实性设计（如实标记未送审/未核验）高于典型 demo 水平；本次闭环还实证了它能挑出作者自己的夸大断言。但**实际效益（检出率/误报率/省时）无数据支撑**，"高于同类平均"仅指测试覆盖与诚实性设计这两个可核查维度，不含审查效果。作为对外开源项目求影响力，意义有限——无独创机制，赛道已有功能更丰富的竞品。建议定位保持"个人/团队 DSH 工作流组件"，不必追求通用化。

## 附：核验方式
- 源码：全部 8 个 JS 文件 + README/DESIGN/package.json/test 已逐一读取（工作区当前版本，无 commit SHA）。
- 测试：`node test/run.mjs` → 38 passed, 0 failed（本机实测）。
- 竞品：web_search 2026-12-02，5 组关键词前 10 来源；未 clone 验证代码（发布页描述，未验证）。
- 裁判：minimax/MiniMax-M3.1-Flash 两轮独立审查（history.jsonl 13:58/14:00 UTC 记录），原始输出存 test/judge-content.txt、test/judge-raw.json；9 条 findings 全部经引文核验（第二轮 unverified=0）。