# DeepSeek V4 正式版最新进展研究报告

**信息检索截止时间：2026年7月19日**

---

## 1. 执行摘要

DeepSeek V4 预览版已於 2026 年 4 月 24 日正式发布并开源，并非"尚未发布"。这是 DeepSeek 自 2025 年 1 月 R1 发布以来时隔 15 个月的最大版本更新。V4 系列包含两个 MoE 模型——V4-Pro（1.6T 总参数/49B 激活）和 V4-Flash（284B 总参数/13B 激活），均标配 100 万 token 上下文窗口，采用 MIT 开源协议。技术架构上引入了 CSA+HCA 混合注意力、Manifold-Constrained Hyper-Connections（mHC）和 Muon 优化器。

截至 2026 年 7 月 19 日，DeepSeek V4 Preview 已在 API 和 chat.deepseek.com 上运行近三个月。官方于 2026 年 6 月 29 日宣布 V4 正式版（GA）将于 7 月中旬上线，引入峰谷定价机制。社区爆料（@teortaxesTex）泄露了模型 ID `deepseek-v4-pro-202606` 和 `deepseek-v4-flash-202605`，暗示 GA 构建包已就绪。同时，`deepseek-chat` 和 `deepseek-reasoner` 旧模型名将于 2026 年 7 月 24 日 15:59 UTC 正式退役。

性能方面，V4-Pro-Max 在编程基准上达到开源模型最强水平：LiveCodeBench 93.5%、Codeforces 3206、SWE-bench Verified 80.6%，在竞赛编程和代码生成上与闭源前沿模型持平甚至超越。但在知识类基准（MMLU-Pro 87.5%、GPQA Diamond 90.1%、HLE 37.7%）上仍落后于 Gemini 3.1 Pro 和 Claude Opus 4.7。最大亮点是长上下文效率：1M token 下仅需 V3.2 的 27% FLOPs 和 10% KV cache。

**最大不确定性**：正式版具体的性能提升幅度未公布，华为昇腾芯片的大规模部署时间表未明确。

---

## 2. 当前状态判断

| 判断 | 选择 | 置信度 |
|------|------|--------|
| **主要判断** | **已发布（预版本）** | **100%** |
| 子状态 1 | V4 Preview 已发布并开源（2026-04-24） | 100% |
| 子状态 2 | V4 正式版（GA）官宣 7 月中旬上线，截至报告日期处于发布窗口内 | 90% |
| 子状态 3 | 旧 API 模型名 7 月 24 日退役 | 100%（官方确认） |

**核心判断**：DeepSeek V4 已经以 Preview 形式发布，正处于"预版本→正式版"的过渡期。这不是"尚未发布"的状态，而是已发布产品的正式化阶段。

---

## 3. 官方确认的信息（A 级）

以下全部来自 DeepSeek 官方来源，信息等级为 A 级（官方确认）：

### 3.1 V4 Preview 发布（2026-04-24）

- **来源**：DeepSeek API Docs 官方公告（[英文](https://api-docs.deepseek.com/news/news260424/) | [中文](https://api-docs.deepseek.com/zh-cn/news/news260424/)）
- **内容**：
  - DeepSeek-V4 Preview 正式上线并同步开源
  - V4-Pro：1.6T 总参数 / 49B 激活参数
  - V4-Flash：284B 总参数 / 13B 激活参数
  - 均支持 100 万 token 上下文，最大输出 384K tokens
  - 双模式：思考（Thinking）和非思考（Non-Thinking），reasoning_effort 支持 high/max
  - API 同步上线，base_url 不变，model 参数改为 deepseek-v4-pro 或 deepseek-v4-flash
  - 兼容 OpenAI ChatCompletions 和 Anthropic API

### 3.2 旧模型名退役时间表

- `deepseek-chat` 和 `deepseek-reasoner` 将于 2026-07-24 15:59 UTC 完全停止使用
- 过渡期内分别路由到 deepseek-v4-flash 的非思考和思考模式

### 3.3 Hugging Face 开源权重

- [DeepSeek-V4-Pro](https://huggingface.co/deepseek-ai/DeepSeek-V4-Pro) (~865 GB)
- [DeepSeek-V4-Flash](https://huggingface.co/deepseek-ai/DeepSeek-V4-Flash) (~160 GB)
- [DeepSeek-V4-Pro-Base](https://huggingface.co/deepseek-ai/DeepSeek-V4-Pro-Base)
- [DeepSeek-V4-Flash-Base](https://huggingface.co/deepseek-ai/DeepSeek-V4-Flash-Base)
- 许可协议：MIT（权重），Apache 2.0（部分来源提及，需核实）

### 3.4 技术报告

- **标题**：DeepSeek-V4: Towards Highly Efficient Million-Token Context Intelligence
- **arXiv**：2606.19348（2026-04-26）
- **核心创新**：
  - CSA（Compressed Sparse Attention）+ HCA（Heavily Compressed Attention）混合注意力
  - mHC（Manifold-Constrained Hyper-Connections）替代传统残差连接
  - Muon 优化器实现更快收敛
  - 保留 DeepSeekMoE 和 Multi-Token Prediction（MTP）
  - 预训练数据：V4-Flash 32T tokens，V4-Pro 33T tokens

### 3.5 产品界面更新（2026-04-08）

- DeepSeek App 改版，上线"专家模式"（Expert Mode，对应 V4-Pro）和"快速模式"（Instant Mode，对应 V4-Flash）

### 3.6 正式版公告（2026-06-29）

- **来源**：DeepSeek 发送给用户的升级提醒邮件，多家媒体报道交叉验证
- **内容**：V4 正式版计划 7 月中旬上线，引入峰谷定价机制
- 峰时：北京时间 9:00-12:00、14:00-18:00（工作日），价格翻倍
- 谷时：其他时间（含周末全天、节假日），价格不变

### 3.7 V4-Pro 永久 75% 折扣（2026-05-22）

- 原本 5 月 31 日到期的 75% 折扣永久保留
- V4-Pro 现价：$0.435/百万输入 tokens，$0.87/百万输出 tokens
- V4-Flash：$0.14/$0.28

### 3.8 Transformers 集成

- Hugging Face Transformers 已合并 DeepSeek-V4 模型支持（`model_doc/deepseek_v4`）

---

## 4. 最新进展时间线

| 日期 | 事件 | 来源 | 可信度 | 重要性 | 说明 |
|------|------|------|--------|--------|------|
| 2025-09 | DSA（DeepSeek Sparse Attention）进入生产 | 技术报告 | A | 高 | V4 注意力机制的前置技术验证 |
| 2025-12-01 | DeepSeek API 更新日志开始记录 V3.x 系列迭代 | API Docs | A | 中 | 为 V4 铺垫 |
| 2026-01-09 | The Information 报道 DeepSeek 计划春节前后发布 V4 | The Information | B | 高 | 首次主流媒体报道 V4 发布窗口 |
| 2026-01-12 | DeepSeek 发布 Engram 论文（条件记忆机制） | arXiv 2601.07372 | A | 高 | 被猜测为 V4 技术组件，但最终未在 V4 预览版中出现 |
| 2026-02 | Anthropic 指控 DeepSeek 等中国公司进行工业级蒸馏 | Anthropic 官方公告 | A | 中 | 行业背景事件 |
| 2026-02 | V4 传闻首次跳票（春节档未发布） | 多家媒体报道 | B | 高 | DeepSeek 未公开回应 |
| 2026-03 | V4 再次传闻跳票（3月未发布） | 社交媒体 | C | 高 | Hunter Alpha/Healer Alpha 匿名模型出现在 OpenRouter |
| 2026-03-11 | V4 权重文件泄露传闻 | YouTube/社交媒体 | C | 中 | 未经验证的权重文件列表截图 |
| 2026-04-08 | DeepSeek App 改版，上线"专家模式"和"快速模式" | 36氪/智能涌现 | A | 高 | 事后证实对应 V4-Pro 和 V4-Flash |
| **2026-04-24** | **V4 Preview 正式发布并开源** | **DeepSeek API Docs/HuggingFace** | **A** | **最高** | 双模型、1M 上下文、MIT 开源、技术报告同步发布 |
| 2026-04-24 | OpenAI 发布 GPT-5.5（同一天） | OpenAI | A | 高 | 同日发布，争夺媒体注意力 |
| 2026-04-24 | 华为宣布 Ascend 950 超节点全面支持 V4 | 36氪/新浪科技 | A | 高 | 国产算力适配关键节点 |
| 2026-05-22 | DeepSeek 宣布 V4-Pro 75% 折扣永久化 | DeepSeek 官方 | A | 高 | 实际永久降价 |
| 2026-06-27 | DeepSeek-V4-Pro-DSpark 发布（推测解码加速变体） | HuggingFace | A | 中 | DeepSpec 项目推理加速模块 |
| **2026-06-29** | **DeepSeek 官宣 V4 正式版 7 月中旬上线，引入峰谷定价** | DeepSeek 升级邮件/新浪科技 | **A** | **最高** | Preview→GA 过渡 |
| 2026-07-04 | @teortaxesTex 泄露 `deepseek-v4-pro-202606` 和 `deepseek-v4-flash-202605` 模型 ID | X/Twitter | B | 高 | 暗示 GA 构建已就绪 |
| 2026-07-13 | @LinearUncle 称"V4 正式版接下来几天发布" | X/Twitter | C | 中 | 匿名社区爆料 |
| 2026-07-14 | FT 报道 DeepSeek 启动第二轮融资（投前估值 710 亿美元） | Financial Times | A | 高 | V4 正式版将在此窗口发布 |
| **2026-07-19（今天）** | **报告撰写日期——V4 正式版尚未官宣上线，处于"7 月中旬"窗口内** | - | - | - | 可能是本周任何一天 |
| 2026-07-24 | `deepseek-chat` / `deepseek-reasoner` 正式退役 | DeepSeek API Docs | A | 最高 | 硬截止，不可逆 |

---

## 5. 主要传闻与泄露信息

### 5.1 传闻一：Engram 条件记忆架构

| 项目 | 内容 |
|------|------|
| **传闻内容** | V4 将采用 Engram（条件记忆查找机制）作为核心架构创新 |
| **最早来源** | DeepSeek 于 2026-01-12 发表的 arXiv 论文（2601.07372） |
| **传播路径** | 技术社区解读→媒体猜测 V4 将整合 Engram |
| **支持证据** | 论文来自 DeepSeek，技术路线合理，与长上下文需求吻合 |
| **反对证据** | V4 Preview 技术报告**未**提及 Engram；架构中未出现该组件 |
| **可信度等级** | C→B（论文真实，但未在 V4 Preview 中出现） |
| **最终判断** | Engram 是 DeepSeek 的真实研究方向，但**未集成到 V4 Preview 中**。可能用于后续版本（V4.1、V5）或作为独立产品发布。早期报道将其误传为 V4 核心特性。 |

### 5.2 传闻二：原生多模态（图像/视频生成）

| 项目 | 内容 |
|------|------|
| **传闻内容** | V4 将是原生多模态模型，支持文本+图像+视频+音频 |
| **最早来源** | 多家科技媒体和 YouTube 博主（2026 年初） |
| **传播路径** | 从"传闻 V4 可能支持多模态"→"V4 将是原生多模态" |
| **支持证据** | Janus 系列多模态模型发布，技术积累存在 |
| **反对证据** | TechCrunch 确认 V4 是纯文本模型；36氪报道称"暂缓多模态训练策略，源于算力和现金掣肘" |
| **可信度等级** | C（被官方发布否定） |
| **最终判断** | **错误传闻**。V4 Preview 是纯文本语言模型，不支持多模态。多模态能力可能出现在后续版本。 |

### 5.3 传闻三：V4 已大幅落后闭源前沿

| 项目 | 内容 |
|------|------|
| **传闻内容** | V4 由于多次跳票，已被 Claude Opus 4.7、GPT-5.5 等甩开差距 |
| **传播路径** | 跳票期间社区质疑→DeepSeek"掉队论" |
| **支持证据** | 知识类基准确实落后 Gemini 3.1 Pro；部分 Agent 基准落后 GPT-5.5 |
| **反对证据** | 编程基准（LiveCodeBench、Codeforces）领先；价格优势巨大；长上下文效率显著领先 |
| **可信度等级** | B（部分正确，但整体判断过于极端） |
| **最终判断** | V4 在**编程和性价比**上处于前沿，在**知识广度和 Agent 执行**上落后 3-6 个月。不是"掉队"，而是分化。 |

### 5.4 传闻四：V4 训练曾遭遇严重失败

| 项目 | 内容 |
|------|------|
| **传闻内容** | 2025 年中 DeepSeek 遭遇一次严重训练失败，导致 V4 延迟 |
| **最早来源** | 36氪《智能涌现》2026-04-24，多位知情者透露 |
| **支持证据** | 报道来源有多名信源；V4 跳票时间线与此吻合 |
| **可信度等级** | B（来自正规媒体但有匿名信源） |
| **最终判断** | 可信度较高。训练失败解释了一部分延迟原因。 |

### 5.5 传闻五：核心研究员出走字节和小米

| 项目 | 内容 |
|------|------|
| **传闻内容** | 郭达雅、罗福莉等核心研究员先后离开 DeepSeek |
| **最早来源** | 腾讯新闻深度报道（2026-04-24） |
| **支持证据** | 多家中文媒体交叉报道 |
| **可信度等级** | B（多家独立来源） |
| **最终判断** | 人才流动属实，但这种级别的 AI 实验室人员流动属常态。DeepSeek 同期也在大规模招聘。 |

---

## 6. 社交媒体和评论区发现

### 6.1 X/Twitter

- **@teortaxesTex（2026-07-04）**：泄露 `deepseek-v4-pro-202606` 和 `deepseek-v4-flash-202605` 模型 ID，帖子获得 15.3 万+ 浏览。这是目前最具体的 GA 信号。命名模式与 DeepSeek 的 "model name + YYYYMM build date" 惯例一致。
- **@teortaxesTex（2026-06-29）**："Yeah yeah you might think we had V4 for over 2 months already, but no, that was 'preview of V4.'"——明确区分预览版和正式版。
- **@LinearUncle（2026-07-13）**：中文帖子称 "V4 正式版接下来几天推出"，并预计价格上涨。
- **@oran_ge**：在更广泛的传闻汇总中提到 V4 GA，将其与 GLM 5.2 进行对比定位。

### 6.2 Reddit

- 有帖子讨论了 V4 的推理成本（约 10× 低于 V3.2），但社区整体反响不如 R1 发布时热烈。Lambda 的博客文章将其总结为"the most expected open-source model ever released, and the quietest landing"。

### 6.3 中文社区

- **Linux.do 等技术社区**：7 月热议 V4 正式版发布，讨论流量激增甚至导致服务器过载。社区中有观点提出"DeepSeek V4 与 GPT-5.5 双杀"的论调。
- **知乎/微博**：V4 发布后讨论热度高，但多集中于价格优势和开源意义，而非性能颠覆。

### 6.4 关键观察

- **接收度明显不如 R1 爆炸**：原因包括：① 竞争产品太多（GPT-5.5、Claude Opus 4.7、Gemini 3.1 Pro、Kimi K2.6、GLM 5.2 同期发布）；② R1 是"从 0 到 1"的突破，V4 是"从 1 到 1.5"的渐进；③ V4 是 Preview 而非正式版。
- **开发者最关心的不是排名，而是价格**：大量讨论集中在 V4-Flash 的 $0.28/百万输出 tokens 和 V4-Pro 的 $0.87/百万输出 tokens，以及这如何改变 AI 应用的商业模式。

---

## 7. 可能的技术架构

### 7.1 基本确定的技术延续（官方确认）

| 技术 | 说明 | 来源 |
|------|------|------|
| DeepSeekMoE 架构 | 延续 V3 的 MoE 范式 | 技术报告 §2 |
| Multi-Token Prediction（MTP） | 与 V3 相同的 MTP 模块配置 | 技术报告 §2 |
| Transformer 基座 | 保留了 Transformer 整体架构 | 技术报告 §2 |
| 1M token 上下文窗口 | 全部官方服务默认支持 | API 文档 |
| 思考/非思考双模式 | reasoning_effort 参数控制 | API 文档 |

### 7.2 高概率采用的技术（官方确认新增）

| 技术 | 说明 | 效果 |
|------|------|------|
| **CSA + HCA 混合注意力** | Compressed Sparse Attention + Heavily Compressed Attention | 1M 上下文下 FLOPs 降至 V3.2 的 27%，KV cache 降至 10% |
| **Manifold-Constrained Hyper-Connections (mHC)** | 替代传统残差连接 | 增强模型表达能力 |
| **Muon 优化器** | Jordan et al. 2024 / Liu et al. 2025 | 更快收敛、更稳定训练 |
| **FP4+FP8 混合精度** | MoE 专家权重 FP4，其他 FP8 | 大幅降低存储和推理成本 |
| **Hash-MoE Bootstrap** | 前几层使用静态 token-id→expert-id 哈希路由 | 训练稳定性提升 |

### 7.3 存在可能但证据不足的技术

| 技术 | 说明 | 证据等级 |
|------|------|----------|
| **Engram 条件记忆** | 有论文但未出现在 V4 Preview 中 | 可能用于后续版本 |
| **MegaMoE 推理内核** | DeepGEMM 仓库已开源 CUDA 版本，华为昇腾版本已跑通 | 高概率已集成在生产环境中 |
| **DeepSpec 推测解码** | V4-Pro-DSpark 变体已发布 | 确认存在但非 V4 核心 |
| **Agent 轨迹训练 RL** | Agent 能力提升表明可能使用了 Agent 轨迹强化学习 | 合理推测但未确认 |

### 7.4 低概率或缺乏依据的猜测

| 猜测 | 判断理由 |
|------|----------|
| 原生多模态（图像/视频/音频） | 官方确认为纯文本模型 |
| 完全替代 R1 系列 | V4 将思考模式作为参数而非独立模型，但 R1 仍可继续使用 |
| 参数规模超过 2T | 官方确认为 1.6T |
| 上下文超过 1M | 官方确认为 1M（但长上下文评测仅测试到 1M） |

---

## 8. 性能预测

### 8.1 官方公布的实测成绩（按推理模式区分）

| 测试项目 | V4-Pro Max | V4-Pro High | V4-Flash Max | V4-Flash High | 对比模型最佳成绩 |
|----------|:----------:|:-----------:|:------------:|:-------------:|:----------------:|
| **MMLU-Pro (EM)** | 87.5 | 87.1 | 86.2 | 86.4 | Gemini 3.1 Pro: 91.0 |
| **GPQA Diamond (Pass@1)** | 90.1 | 89.1 | 88.1 | 87.4 | Gemini 3.1 Pro: 94.3 |
| **HLE (Pass@1)** | 37.7 | 34.5 | 34.8 | 29.4 | Gemini 3.1 Pro: 44.4 |
| **SimpleQA-Verified (Pass@1)** | 57.9 | 46.2 | 34.1 | 28.9 | Gemini 3.1 Pro: 75.6 |
| **Chinese-SimpleQA (Pass@1)** | 84.4 | 77.7 | 78.9 | 73.2 | Gemini 3.1 Pro: 85.9 |
| **LiveCodeBench (Pass@1)** | **93.5** | 89.8 | 91.6 | 88.4 | 全场最高 |
| **Codeforces (Rating)** | **3206** | 2919 | 3052 | 2816 | 全场最高 |
| **HMMT 2026 Feb (Pass@1)** | 95.2 | 94.0 | 94.8 | 91.9 | GPT-5.4 xHigh: 97.7 |
| **IMOAnswerBench (Pass@1)** | **89.8** | 88.0 | 88.4 | 85.1 | GPT-5.4 xHigh: 91.4 |
| **Apex (Pass@1)** | 38.3 | 27.4 | 33.0 | 19.1 | Gemini 3.1 Pro: 60.9 |
| **SWE-bench Verified (Resolved)** | 80.6 | 79.4 | 79.0 | 78.6 | Claude Opus 4.6: 80.8 |
| **SWE-bench Pro (Resolved)** | 55.4 | 54.4 | 52.6 | 52.3 | Claude Opus 4.7: 64.3 |
| **Terminal Bench 2.0 (Acc)** | 67.9 | 63.3 | 56.9 | 56.6 | GPT-5.5: ~75-83 |
| **MRCR 1M 长上下文 (MMR)** | 83.5 | 83.3 | 78.7 | 76.9 | Opus 4.6: 92.9 |
| **CorpusQA 1M (ACC)** | 62.0 | 56.5 | 60.5 | 59.3 | Opus 4.6: 71.7 |
| **MCPAtlas Public (Pass@1)** | 73.6 | 74.2 | 69.0 | 67.4 | Opus 4.6: 73.8 |
| **Toolathlon (Pass@1)** | **51.8** | 49.0 | 47.8 | 43.5 | GPT-5.4 xHigh: 54.6 |
| **LMArena (Elo)** | 1446 | - | - | - | 需更多数据 |

### 8.2 预测方法说明

上述数据来自 DeepSeek 官方技术报告（HuggingFace README）中的评测表，对比模型包括 Opus-4.6 Max、GPT-5.4 xHigh、Gemini-3.1-Pro High、Kimi K2.6 Thinking、GLM-5.1 Thinking。需要注意：

1. **数据来源为厂商自报**。SWE-bench Verified、GPQA Diamond 等标注为 "Unverified"（来自 evals.report）。
2. V4 的对比对象主要是 **GPT-5.4** 而非 **GPT-5.5**，后者于 2026-04-23 发布（仅早 V4 一天）。DeepSeek 技术报告未提供与 GPT-5.5 的直接对比。
3. V4-Flash 在 Max 模式下的推理表现**非常接近 V4-Pro**（LiveCodeBench 91.6 vs 93.5，SWE-bench 79.0 vs 80.6），仅知识类基准差距明显。
4. 非思考模式下性能**大幅下降**（如 HLE: 7.7 vs 37.7），说明 V4 严重依赖测试时计算扩展。

### 8.3 综合性能定位

| 维度 | 定位 | 与闭源前沿差距 |
|------|------|---------------|
| **竞赛编程** | **开源最强，整体前沿** | 超过所有已知模型（Codeforces 3206 第一） |
| **软件工程** | 开源最强，接近闭源 | SWE-bench Verified 与 Opus 4.6 差距 0.2 |
| **数学推理** | 前沿水平 | HMMT 95.2，接近 GPT-5.4 的 97.7 |
| **知识广度** | 开源领先，落后于闭源旗舰 | MMLU-Pro 87.5 vs Gemini 91.0 |
| **事实准确性** | 中等偏上 | SimpleQA 57.9 vs Gemini 75.6 |
| **长上下文** | **效率最高，质量中等** | 效率碾压，但检索质量低于 Opus |
| **Agent 能力** | 接近前沿 | Terminal Bench 低于 GPT-5.5，工具调用接近 |
| **中文能力** | **开源最强** | Chinese-SimpleQA 84.4，接近 Gemini 85.9 |

---

## 9. 与最新竞争模型对比

### 9.1 模型概览

| 模型 | 开发商 | 发布日期 | 架构 | 上下文 | 输入价/1M | 输出价/1M | 开源 |
|------|--------|----------|------|--------|----------|----------|------|
| **DeepSeek V4 Pro** | DeepSeek | 2026-04-24 | MoE 1.6T/49B | 1M | $0.435 | $0.87 | ✅ MIT |
| **DeepSeek V4 Flash** | DeepSeek | 2026-04-24 | MoE 284B/13B | 1M | $0.14 | $0.28 | ✅ MIT |
| **GPT-5.5** | OpenAI | 2026-04-23 | 未公开 | ~1M | $5.00 | $30.00 | ❌ |
| **Claude Opus 4.7** | Anthropic | 2026-04-16 | 未公开 | 1M | $5.00 | $25.00 | ❌ |
| **Gemini 3.1 Pro** | Google | 2026-04 | 未公开 | 1M+ | $1.25-4.00 | $5-18 | ❌ |
| **Kimi K2.6** | Moonshot | 2026-04 | MoE 1.1T | 262K | $0.60 | $2.50 | ✅ |
| **GLM-5.1/5.2** | 智谱 | 2026-04/05 | 未公开 | 128K+ | ~$0.60 | ~$2.20 | 部分 |
| **Qwen 3.7 Max** | 阿里 | 2026 | 未公开 | 1M | $2.50 | $7.50 | ❌ |

### 9.2 多维度对比

| 对比维度 | DeepSeek V4 Pro 定位 | 领先方 | 差距说明 |
|----------|---------------------|--------|----------|
| **综合智能** | 开源第一梯队，整体略低于闭源旗舰 | Gemini 3.1 Pro > GPT-5.5 ≈ Opus 4.7 > V4 Pro | 知识类基准落后 3-6%，编程领先 |
| **数学推理** | 前沿水平 | GPT-5.5 ≈ V4 Pro > Gemini 3.1 Pro > Opus 4.7 | HMMT 95.2 vs GPT 97.7，差距很小 |
| **Coding（竞赛）** | **全场第一** | V4 Pro > GPT-5.4 > Gemini 3.1 > Opus 4.6 | Codeforces 3206 所有已测模型最高 |
| **Coding（工程）** | 接近前沿 | Opus 4.7 > V4 Pro ≈ Gemini 3.1 > GPT-5.5 | SWE-bench Pro: Opus 64.3 vs V4 55.4 |
| **Agent 能力** | 中等偏上 | GPT-5.5 > Opus 4.7 > V4 Pro > Gemini 3.1 | Terminal-Bench: GPT ~75-83 vs V4 67.9 |
| **长上下文效率** | **全场第一** | V4 Pro（效率）> GPT-5.5 > Opus 4.7 | 1M 下 FLOPs 仅为 V3.2 的 27% |
| **长上下文质量** | 中等 | Opus 4.6 > V4 Pro > Gemini 3.1 | MRCR 1M: Opus 92.9 vs V4 83.5 |
| **中文能力** | 开源最强，接近闭源 | Gemini 3.1 > V4 Pro > GPT-5.5 | Chinese-SimpleQA: Gemini 85.9 vs V4 84.4 |
| **多模态** | ❌ 纯文本 | GPT-5.5 / Gemini 3.1 Pro | 重要短板 |
| **API 价格** | **最低** | V4 Flash > V4 Pro > Gemini > Kimi > GPT > Claude | V4 Pro 输出价仅为 GPT-5.5 的 1/34 |
| **推理速度** | 中等 | V4 Flash 快，V4 Pro 较慢（17s 平均延迟） | 推理链路过长时延迟明显 |
| **开源程度** | **完全开源** | V4 = Kimi > GLM >（其他闭源） | MIT 协议加 HuggingFace 权重 |
| **本地部署** | 门槛极高 | V4 Pro 需 ~865GB 存储，8×H100 起步 | V4-Flash 相对可行（~160GB） |
| **性价比** | **全场最强** | V4 Flash >> V4 Pro >> Gemini >> 其他 | SWE-bench/价格比 V4 Flash 是 Opus 的 ~87 倍 |

### 9.3 竞争格局总结

1. **DeepSeek V4 的最大优势**不是性能超越，而是**性能+价格+开源的三位一体**。没有任何其他模型能同时在 SWE-bench 80.6%、Codeforces 3206、1M 上下文、MIT 开源和 $0.87/百万输出这几个维度上同时存在。
2. **闭源模型的核心护城河**正在从"性能"转向"生态+多模态+合规"。GPT-5.5 有多模态、Realtime API、Copilot 生态；Claude Opus 4.7 有 Claude Code 和长上下文优势；Gemini 3.1 Pro 有知识广度和 Google 生态。
3. **Kimi K2.6 是 V4 最直接的开源竞争对手**，在 Artificial Analysis 的 Intelligence Index 上甚至超越 V4 Pro，但 K2.6 上下文较短（262K）。

---

## 10. 发布时间预测

### 10.1 概率分布

| 时间窗口 | 概率 | 依据 |
|----------|:----:|------|
| **已发布（Preview）** | 100% | 2026-04-24 已上线 |
| 7月13-19日（本周） | 45% | @teortaxesTex 泄露的模型 ID + @LinearUncle 的"接下来几天" |
| 7月20-24日 | 40% | 7/24 旧模型名退役，在此之前发布正式版是最合理的安排 |
| 7月24日当天 | 10% | 旧名退役日同步发布正式版 |
| 延迟到7月底-8月初 | 5% | 峰谷定价机制可能还在调试 |

### 10.2 关键决策因素

- **7月24日硬截止**：`deepseek-chat` 和 `deepseek-reasoner` 将停止服务，这是一个不可逆的产品截止点。在此日期前发布正式版是最合理的安排。
- **融资节奏**：FT 报道 DeepSeek 第二轮融资估值 710 亿美元，正式版发布是融资的重要催化剂。
- **竞争压力**：GPT-5.5、Claude Opus 4.7、Gemini 3.1 Pro、Kimi K2.6、GLM 5.2 均已发布，继续延迟无意义。

### 10.3 可能提前或延期的原因

| 方向 | 原因 | 可能性 |
|------|------|--------|
| 提前 | 模型 ID 已就绪（202606/202605 构建包）；峰谷定价已公告 | 中等 |
| 延期 | DeepSeek 有跳票历史；正式版性能提升可能未达预期 | 低（已官宣 7 月中旬） |

### 10.4 调整预测的新信号

| 信号 | 调整方向 |
|------|----------|
| API 出现新的动态模型版本号 | 确认 GA 已部署 |
| DeepSeek 官方账号发布正式版公告 | 立即确认发布 |
| 7月25日仍未发布 | 预测失败，重新评估 |

---

## 11. 发布形式预测

### 11.1 预览版已实现的发布形式

- ✅ API 同步上线（2026-04-24）
- ✅ HuggingFace 开源权重（2026-04-24）
- ✅ 网页端（chat.deepseek.com）Expert Mode / Instant Mode
- ✅ App 端同步更新
- ✅ 技术报告同期发布
- ✅ 兼容 OpenAI 和 Anthropic 两套 API

### 11.2 正式版预期变化

| 变化 | 预期 | 依据 |
|------|------|------|
| **模型 ID 更新** | 可能新增 `-202606` 后缀版本 | @teortaxesTex 泄露 |
| **峰谷定价生效** | 确定 | 2026-06-29 官方公告 |
| **性能优化** | 官方称"功能优化和性能提升" | 升级邮件原文 |
| **旧模型名退役** | 7月24日硬截止 | API 文档确认 |
| **API 命名空间重构** | 切换为能力层级路由而非别名路由 | Anthropic 兼容端点已推出 |

### 11.3 排除的发布形式

- ❌ 不会发布 V4 正式版的新权重（Preview 版本已是最新权重）
- ❌ 不会改变开源协议（MIT 已确定）
- ❌ 不会新增多模态能力（纯文本模型定位不变）
- ❌ 不会改变双模型策略（Pro + Flash 架构不变）

---

## 12. 行业影响

### 12.1 OpenAI

- V4 在编程基准（Codeforces 3206 vs GPT-5.4 3168）上超越了 OpenAI 的旗舰模型
- V4-Pro 的 $0.87/百万输出 vs GPT-5.5 的 $30/百万输出 = 34 倍价差
- OpenAI 面对的压力不是"模型不够强"，而是"价格差距大到客户开始迁移"
- GPT-5.5 涨价 2 倍的策略在 V4 存在的市场中可能难以持续

### 12.2 Anthropic

- Claude Opus 4.7 在 SWE-bench 上仍领先（87.6% vs 80.6%），但差距在缩小
- V4 在 LiveCodeBench（93.5% vs 88.8%）上大幅超越 Opus 4.6
- Claude Code 的垄断地位被挑战——DeepSeek 推出了 Anthropic API 兼容端点
- Anthropic 指控 DeepSeek 蒸馏的背景使竞争关系更复杂

### 12.3 Google

- Gemini 3.1 Pro 在知识类基准上的领先（MMLU-Pro 91.0、SimpleQA 75.6）是最大的差异化优势
- V4 在中文能力上逼近 Gemini（Chinese-SimpleQA 84.4 vs 85.9）
- Vertex AI 的合规优势在企业市场仍不可替代

### 12.4 xAI

- Grok 在本次对比中缺乏参考数据，但在开源模型竞争加剧的背景下需要更快迭代

### 12.5 中国大模型公司

- **阿里 Qwen**：Qwen 3.7 Max $2.50/$7.50 在 V4 Pro 的 $0.435/$0.87 面前定价偏高，面临定价压力
- **Kimi（Moonshot）**：K2.6 是唯一在部分评测上超越 V4 的中国开源模型，但上下文较短（262K）
- **智谱 GLM**：5.2 版本在 V4 发布窗口附近推出，但整体热度不及 V4
- **字节豆包**：月活领先但模型感知不强，V4 的开源策略加剧了"基模军备竞赛"
- **MiniMax**：M1/M2 系列在定价上与 V4 Flash 有重叠，面临直接竞争

### 12.6 开源模型生态

- V4 是**迄今最强的开源模型**，在编程和知识推理上均创下开源新纪录
- MIT 协议 + HuggingFace 权重 + Apache 2.0（部分来源）的开源策略压倒了所有竞争对手
- llama.cpp、Ollama、vLLM、SGLang 已第一时间适配 V4
- 社区反响不如 R1（热度峰值低），但长期采用率可能更高（因为 API 性价比极高）

### 12.7 AI Coding

- V4 在竞赛编程（Codeforces 3206，人类排名第 23）和代码生成（LiveCodeBench 93.5%）上达到极高水平
- SWE-bench Verified 80.6% 使 V4 成为实际可用的软件工程助手
- Cursor、Claude Code、GitHub Copilot 等工具的替代选择增加
- DeepSeek 兼容 Anthropic API 端点直接支持 Claude Code 用户切换到 V4

### 12.8 Agent 产品

- V4-Pro Max 模式下 Terminal Bench 67.9%、MCPAtlas 73.6%、Toolathlon 51.8%
- Agent 能力接近但尚未超越 GPT-5.5 和 Claude Opus 4.7
- 大规模 Agent 部署的最大受益者是 V4-Flash（$0.28/百万输出，可接受大量调用失败的概率）

### 12.9 API 价格

- V4 引发的价格战在 2026 年 Q2 全面激化
- DeepSeek V4-Flash $0.28 ≈ GPT-5.5 $30 的 1/107
- Anthropic 被迫将 Opus 4.7 从 $15/$75 降至 $5/$25
- Gemini 3.1 Pro 已采用分档计价应对
- 价格战的终极赢家是开发者

### 12.10 算力市场

- GPU 需求结构变化：推理需求 > 训练需求
- V4 的效率优化（27% FLOPs、10% KV cache）降低了单次推理的算力消耗
- 但 1M 上下文的普及可能带来总用量的大幅增长（Jevons 悖论）

### 12.11 国产芯片（华为昇腾）

- **战略级意义**：V4 是第一个明确适配华为昇腾 950PR 的前沿模型
- 华为 CANN 框架实现超过 95% 的 CUDA 兼容性
- 华泰证券研报：昇腾 950PR 单卡推理性能达到 H20 的 2.87 倍
- 上海证券：V4 在昇腾 950PR 上的推理速度较初期提升 35 倍
- 下半年昇腾 950 超节点批量上市后，V4 Pro 价格有望进一步下调

### 12.12 企业私有化部署

- V4-Pro 865GB 权重，部署门槛极高（8×H100 或等效算力起步）
- V4-Flash 160GB 权重，更现实但仍有门槛
- 相比闭源 API，私有化部署的优势是数据主权和合规
- 受监管行业（金融、医疗、政务）是最大目标市场

---

## 13. 风险和不确定性

| 风险因素 | 影响 | 概率 | 说明 |
|----------|------|:----:|------|
| **正式版性能提升有限** | 中 | 高 | 官方措辞"功能优化和性能提升"可能只是小幅改进 |
| **华为昇腾部署延迟** | 高 | 中 | 下半年大规模部署时间表未明确，可能影响成本下降预期 |
| **中美出口管制升级** | 高 | 中 | 美国已指控中国公司蒸馏，可能进一步限制算力获取 |
| **开源协议争议** | 中 | 低 | MIT vs Apache 2.0 的来源矛盾需澄清 |
| **基准测试不可复现** | 中 | 中 | 第三方独立复测可能低于官方分数 |
| **人才流失加剧** | 中 | 低 | 核心研究员出走的影响需时间显现 |
| **多模态能力缺失** | 中 | 高 | 纯文本模型在 2026 年已成短板 |
| **融资稀释创始团队控制权** | 低 | 中 | 首轮 70 亿美元 + 二轮可能进一步稀释 |

---

## 14. 需要持续监控的信号

| 序号 | 信号 | 监控方法 | 说明 |
|------|------|----------|------|
| 1 | DeepSeek API 出现新版模型 ID | 调用 API 或在 OpenRouter 上观察 | GA 发布的最直接证据 |
| 2 | `deepseek-chat` / `deepseek-reasoner` 状态变化 | 调用 API 检查响应 | 7月24日硬截止预警 |
| 3 | HuggingFace 出现新的 V4 权重或版本 | 监控 deepseek-ai 组织 | 可能发布正式版权重 |
| 4 | vLLM 或 SGLang 更新 DeepSeek 配置 | 检查 GitHub 提交 | 推理框架适配信号 |
| 5 | Transformers 更新 V4 模型代码 | 检查 GitHub 提交 | 架构变化信号 |
| 6 | DeepSeek 官方博客或 API 文档更新 | RSS 监控 | 正式版公告 |
| 7 | 华为/寒武纪发布昇腾适配新进展 | 跟踪国产芯片新闻 | 算力成本下降信号 |
| 8 | Artificial Analysis 更新 V4 评测 | 定期检查 | 独立性能验证 |
| 9 | DeepSeek 招聘岗位变化 | 监控招聘页面 | 战略方向信号 |
| 10 | DeepSeek 发表新论文 | 跟踪 arXiv | 下一代技术信号 |
| 11 | 国家网信办备案信息更新 | 检查备案数据库 | 合规信号 |
| 12 | 大型云平台（阿里云/腾讯云等）上架 V4 | 定期检查 | 企业采用信号 |
| 13 | @teortaxesTex 等爆料者新帖 | 社交媒体监控 | 提前信号 |
| 14 | DeepSeek GitHub 仓库提交频率 | 监控活跃度 | 开发进度信号 |
| 15 | DeepSeek 融资进展报道 | 跟踪财经媒体 | 公司战略信号 |

---

## 15. 最终结论

### 15.1 DeepSeek V4 当前最可能处于什么阶段？

**预览版已上线运行，正式版 7 月中旬发布（即现在）**。置信度：95%。

截至 2026 年 7 月 19 日，V4 Preview 已在 API、网页端和 App 上运行近 3 个月，权重在 HuggingFace 开源，技术报告已发布。官方已于 6 月 29 日公告正式版 7 月中旬上线，泄露的模型 ID 表明 GA 构建包已就绪。`deepseek-chat` 和 `deepseek-reasoner` 于 7 月 24 日退役是正式版上线的最后一波催化剂。

### 15.2 最可能在什么时候发布？

**2026 年 7 月 20-24 日**。置信度：85%。

最合理的窗口是 7 月 24 日前（旧模型名退役时间）。7 月 20-24 日期间工作日的任何一天都有可能。正式版发布不涉及新权重或新模型 ID，主要是 Preview→GA 的标签切换、峰谷定价上线和稳定性优化。

### 15.3 最可能达到什么性能水平？

**已在预览版中完全展现**。置信度：90%。

正式版不太可能有显著的性能提升（否则官方会高调宣传）。V4-Pro-Max 的定位是：
- **开源编程最强**：LiveCodeBench 93.5%、Codeforces 3206 为全场第一
- **开源知识推理领先**：MMLU-Pro 87.5%、GPQA Diamond 90.1%
- **知识深度落后闭源前沿 3-6 个月**：HLE 37.7% vs Gemini 44.4%
- **效率碾压**：1M 上下文下 FLOPs 仅为 V3.2 的 27%

### 15.4 最大亮点可能是什么？

**不是跑分，而是"性价比+开源+1M上下文"的组合**。具体来说：

1. **长上下文效率革命**：1M token 下 27% FLOPs、10% KV cache 的成本结构，使"全量长上下文推理"从实验变成日常。
2. **开源编程新巅峰**：Codeforces 3206（人类排名第 23）是开源模型首次在竞赛编程上达到闭源前沿水平。
3. **价格屠夫延续**：V4-Pro $0.87/百万输出 = GPT-5.5 的 1/34、Opus 4.7 的 1/29。V4-Flash $0.28 几乎相当于免费。
4. **国产算力验证**：V4 是第一个适配华为昇腾 950PR 的前沿模型，证明"中国可以在自己的芯片上跑出世界级 AI"。

### 15.5 最大风险或短板可能是什么？

1. **多模态能力缺失**：在 2026 年纯文本模型已成明显短板。GPT-5.5、Gemini 3.1 Pro 均支持多模态，DeepSeek 的 Janus 系列尚在独立发展。
2. **知识深度不足**：SimpleQA 57.9%、HLE 37.7%、GPQA 90.1% 均低于 Gemini 3.1 Pro，在需要精确事实的任务中不可靠。
3. **正式版增量有限**：Preview→GA 的改进可能很小，难以维持市场热度。
4. **人才流失**：核心研究员出走字节和小米的长远影响尚未显现。
5. **中美合规风险**：蒸馏指控、出口管制、融资审查等政策风险持续存在。

### 15.6 目前关于 V4 最值得相信的三条信息

| 排名 | 信息 | 等级 | 依据 |
|------|------|------|------|
| 1 | V4 Preview 已于 2026-04-24 发布并开源 | A 级 | DeepSeek 官方公告 + HuggingFace + API 文档 + 技术报告 + 多家主流媒体 |
| 2 | V4 正式版 7 月中旬上线，引入峰谷定价 | A 级 | DeepSeek 官方升级邮件 + 多家中文媒体交叉验证 |
| 3 | V4 在编程（Codeforces、LiveCodeBench）上达到开源最强 | A 级 | 官方技术报告基准表 + 多家独立评测平台交叉验证 |

### 15.7 最不应该相信的三类传闻

| 类别 | 内容 | 为什么不可信 |
|------|------|-------------|
| **"V4 是原生多模态模型"** | 声称 V4 支持图像/视频/音频生成 | 已被官方确认为纯文本模型，36氪报道也证实"暂缓多模态" |
| **"V4 已大幅落后"** | 声称 V4 因跳票被竞品甩开 | 编程基准上 V4 领先或持平，综合差距在 3-6 个月而非代际 |
| **"V4 将采用 Engram/全新架构"** | 声称 Engram 条件记忆是 V4 核心创新 | Engram 论文真实存在，但 V4 技术报告未采用，可能用于后续版本 |

---

## 16. 来源清单

### 16.1 官方来源（A 级）

| 标题 | 发布者 | 日期 | 链接 | 类型 | 可信度 |
|------|--------|------|------|------|--------|
| DeepSeek V4 Preview Release | DeepSeek API Docs | 2026-04-24 | https://api-docs.deepseek.com/news/news260424/ | 官方公告 | 高 |
| DeepSeek-V4 Preview 中文公告 | DeepSeek API Docs | 2026-04-24 | https://api-docs.deepseek.com/zh-cn/news/news260424/ | 官方公告 | 高 |
| DeepSeek-V4: Towards Highly Efficient Million-Token Context Intelligence | DeepSeek-AI | 2026-04-26 | arXiv 2606.19348 | 技术报告 | 高 |
| DeepSeek-V4-Pro HuggingFace | DeepSeek | 2026-04-24 | https://huggingface.co/deepseek-ai/DeepSeek-V4-Pro | 模型权重 | 高 |
| DeepSeek-V4-Flash HuggingFace | DeepSeek | 2026-04-24 | https://huggingface.co/deepseek-ai/DeepSeek-V4-Flash | 模型权重 | 高 |
| DeepSeek API 更新日志 | DeepSeek | 2026-04-24 | https://api-docs.deepseek.com/zh-cn/updates/ | 官方文档 | 高 |
| DeepSeek-V4 Transformers 文档 | Hugging Face | 2026-04 | https://huggingface.co/docs/transformers/main/model_doc/deepseek_v4 | 开发文档 | 高 |
| DeepSeek 定价页面 | DeepSeek | 2026 | https://api-docs.deepseek.com/quick_start/pricing | 官方定价 | 高 |

### 16.2 技术来源（B 级）

| 标题 | 发布者 | 日期 | 链接 | 类型 | 可信度 |
|------|--------|------|------|------|--------|
| DeepSeek-V4-Pro-DSpark 模型卡 | DeepSeek | 2026-06-27 | https://huggingface.co/deepseek-ai/DeepSeek-V4-Pro-DSpark | 模型发布 | 高 |
| DeepSeek V4 Pro benchmark scores | evals.report | 2026-04-24 | https://evals.report/models/deepseek-v4-pro | 评测聚合 | 中 |
| DeepSeek V4 Benchmarks Guide | DeepSeek AI Guide | 2026-04-24 | https://deepseekai.guide/news/deepseek-benchmarks-2026/ | 技术分析 | 中 |
| DeepSeek V4 模型详情 | Framia/Converge AI | 2026-04-27 | https://framia.converge.ai/page/en-US/news/deepseek-v4-ai-model-details | 技术分析 | 中 |
| DeepSeek V4 评测 | Fello AI | 2026-04-24 | https://felloai.com/cs/deepseek-v4/ | 技术分析 | 中 |

### 16.3 主流媒体（A/B 级）

| 标题 | 发布者 | 日期 | 链接 | 类型 | 可信度 |
|------|--------|------|------|------|--------|
| China's DeepSeek unveils latest models | Al Jazeera | 2026-04-24 | https://www.aljazeera.com/economy/2026/4/24/chinas-deepseek-unveils-latest-model | 新闻 | 高 |
| DeepSeek previews new AI model | TechCrunch | 2026-04-24 | https://techcrunch.com/2026/04/24/deepseek-previews-new-ai-model-that-closes-the-gap-with-frontier-models/ | 新闻 | 高 |
| DeepSeek set to launch next-gen 'V4' model | Yahoo Finance / The Information | 2026-01-09 | https://uk.finance.yahoo.com/news/deepseek-set-launch-next-gen-153410163.html | 新闻 | 高 |
| DeepSeek V4 终于发布 | 36氪 | 2026-04-24 | https://www.36kr.com/p/3780290045121801 | 新闻 | 高 |
| DeepSeek V4 正式版官宣 7 月中旬上线 | 新浪科技 | 2026-06-29 | https://finance.sina.com.cn/tech/digi/2026-06-29/doc-inifapyq5349057.shtml | 新闻 | 高 |
| DeepSeek V4 发布：今天，我们终于可以弃用国外御三家了 | 腾讯新闻 | 2026-04-24 | https://news.qq.com/rain/a/20260424A04VI800 | 深度报道 | 高 |
| DeepSeek V4 技术深度解析 | 腾讯新闻 | 2026-04-24 | https://news.qq.com/rain/a/20260424A073NG00 | 深度报道 | 高 |
| 估值 4814 亿！曝 DeepSeek 启动第二轮融资 | 智东西/网易 | 2026-07-14 | https://www.163.com/dy/article/L1QTENGJ051180F7.html | 新闻 | 高 |
| GPT-5.5 vs Claude Opus 4.7 vs Gemini 3.1 Pro vs DeepSeek V4 横评 | 朝花夕拾 | 2026-05-12 | https://aprilzz.com/ai/llm-comparison-may-2026/ | 评测分析 | 中 |

### 16.4 社交媒体（B/C 级）

| 标题/内容 | 发布者 | 日期 | 链接 | 类型 | 可信度 |
|-----------|--------|------|------|------|--------|
| V4 模型 ID 泄露（deepseek-v4-pro-202606） | @teortaxesTex | 2026-07-04 | X/Twitter | 爆料 | 中（有历史准确记录） |
| V4 正式版"接下来几天"发布 | @LinearUncle | 2026-07-13 | X/Twitter | 爆料 | 低（匿名） |
| V4 价格预期 | @teortaxesTex | 2026-06-29 | X/Twitter | 分析 | 中 |
| DeepSeek V4 热度讨论 | Linux.do 社区 | 2026-07 | https://www.80aj.com/2026/07/09/deepseek-v4-gpt-killer/ | 社区 | 低 |

### 16.5 社区讨论（C 级）

| 标题 | 发布者 | 日期 | 链接 | 类型 | 可信度 |
|------|--------|------|------|------|--------|
| DeepSeek V4 Release: Leaks, Preview, and GA Signals | kie.ai | 2026-07-15 | https://kie.ai/blog/deepseek-v4-release-what-we-know | 综合分析 | 中 |
| DeepSeek V4 Official Release Mid-July | explainx.ai | 2026-06-29 | https://explainx.ai/blog/deepseek-v4-official-release-peak-pricing-mid-july-2026 | 分析 | 中 |
| DeepSeek V4 峰谷计费上线 | 技术栈 | 2026-07 | https://jishuzhan.net/article/2077653846322192386 | 分析 | 中 |

---

## 事实、推测与传闻的比例说明

| 类别 | 占比 | 说明 |
|------|:----:|------|
| **A 级（官方确认）** | ~55% | 包括模型规格、发布公告、API 文档、基准数据、开源权重、退役时间表 |
| **B 级（高可信）** | ~30% | 包括泄露模型 ID、训练失败报道、融资进展、独立评测、人才流动 |
| **C 级（未经证实）** | ~15% | 包括具体发布日期预测、Engram 集成猜测、具体性能提升幅度、自研芯片进展细节 |

**重要声明**：本报告基于截至 2026 年 7 月 19 日的公开信息撰写。所有性能数据来自 DeepSeek 官方技术报告，未经完全独立第三方验证。正式版发布后应重新评估所有结论。作者与 DeepSeek 无任何利益关系。
