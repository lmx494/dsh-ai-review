# /review 本次耗时归因（2026-12-02，数据源：~/.dsh/ai-review/history.jsonl + 源码）

总墙钟 ≈ 24.5 min（21:36:49 任务开始 → 22:01 左右报告 v2 落盘；用户感知 22 min）。
其中**插件内 LLM 等待 ≈ 17.4 min（71%）**，其余为执行模型读码/检索/写报告与修订。

## 逐次调用时间线（history.jsonl 7 条，UTC+8）

| # | 时刻 | 裁判路由 | 结果 | 耗时 | 卡点 |
|---|---|---|---|---|---|
| 1 | 21:43:48 | `M3.1flash`（裸名） | HTTP 400 | 0.1s | 网关要求 provider/model 格式；工具未做别名解析 |
| 2 | 21:48:57 | our-free-model/minimaxai/minimax-m3.1-flash | timeout | **300s** | 免费路由挂起；见下"超时失效" |
| 3 | 21:49:06 | cline/cline-pass/minimax-m3.1-flash | HTTP 403 | 3.6s | 未订阅该 plan |
| 4 | 21:56:11 | our-free-model/minimaxai/minimax-m3.1-flash（重试同路由） | timeout | **421s** | 同上，第二次白等 7 min |
| 5 | 21:56:37 | our-free-model/opencode/minimax-m3.1-flash | HTTP 502 | 0.2s | egress 不支持 |
| 6 | 21:58:39 | minimax/MiniMax-M3.1-Flash | **ok** | 114s | 后端成功，但工具层 "value is not lossless JSON" 序列化失败，结果取不回 |
| 7 | 22:00:23 | minimax/MiniMax-M3.1-Flash（同参数重试） | **ok** | 100s | 同样序列化失败；循环守卫拦截第 3 次重复 |

失败/无效等待合计：300+421+114+100 ≈ **935s（15.6 min）**——两次成功审查的结果都没能经工具返回，等于白跑。
真正拿到裁判输出靠 22:00 后直连网关复现（test/judge-direct.mjs，HTTP 200，~2 min）。

## 三个根因（源码定位）

### 1. 超时形同虚设：180s 配置实际等了 300s/421s
- lib/llm.js:43 `setTimeout(() => ctrl.abort(new Fail('timeout', ...)), timeoutMs)` 只 abort fetch 信号；
- 但 lib/llm.js:26 `await res.text()` 读响应体阶段，undici 的 body 读取对 abort 的响应存在延迟/不中断场景（网关挂起时连接保持），实测 dur_ms=300018/421102 远超 reviewTimeoutMs=180000（index.js:48）。
- 后果：每次坏路由白等 5–7 min 而非 3 min。**这是最大单项耗时来源（721s）。**
- 待验证细节：300s/421s 恰似上游网关自身的超时值，说明 abort 未能切断 body 流，最终由对端断开才返回。

### 2. 无运行时故障转移：reviewerFallbacks 只用于同源冲突，不用于超时/403/502
- lib/models.js:93-104：fallbacks 仅在"默认裁判与作者同源"时选备选；
- lib/review.js:357-365：runSingleJudge catch 到 Fail(timeout/auth/http) 直接返回 ok:false，**不换下一个候选路由重试**；
- 换路由全靠执行模型手动试错（5 次），每次失败还叠加根因 1 的超长等待。
- 对比：ai_dispatch 工具描述明确"首选不可用自动换下一个"，本插件没有等价机制。

### 3. 成功结果被工具层序列化丢弃（最冤枉的 214s）
- index.js:138 `render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]`；
- minimax 返回含特殊字符（findings 中文引文/emoji 类），宿主对 tool output 做 lossless JSON 校验失败 → 两次 ok:true 的审查（114s+100s）结果无法送达会话；
- history.jsonl 有完整指标但无 findings 正文（lib/history.js:21-39 设计如此），只能直连网关重跑第三次才拿到原文。

## 次要因素
- 执行模型前期通读 8 个源码文件+竞品检索+写报告 ≈ 7 min（21:36→21:43 首次送审前），属任务本身工作量，非卡点。
- 裁判裸名 "M3.1flash" 不被解析（根因见#1 行），浪费一次往返+查 /v1/models 的时间。

## 修复建议（按收益排序）
1. llm.js 超时改为硬截止：`AbortSignal.timeout(timeoutMs)` 组合 outerSignal，且对 res.text() 包一层 Promise.race 计时器，确保 body 阶段也能按时中断（收益：坏路由等待从 5–7 min 降到 ≤3 min）。
2. review.js 增加运行时 fallback：Fail(reason∈{timeout,rate,http,auth,empty}) 时按 reviewerFallbacks/panelModels 池自动换异源候选重试 1–2 次（收益：本次 5 次手动试错可缩为 1 次调用）。
3. index.js render 前对 value 做 JSON 安全化（或宿主侧查明 lossless 校验具体拒绝的字符），至少失败时把 findings 摘要降级为纯文本返回而非整体报错（收益：避免成功审查白跑）。
4. 模型别名解析：配置层支持 "M3.1flash"→provider/model 映射，或 400 时提示可用路由列表。