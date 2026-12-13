# MeetingAgent —— 销售会议纪要 → CRM 智能提案系统

> **AI 全栈开发实现方案**
> 一个以 **Human-in-the-Loop（人机协同）** 与 **证据可溯源（Evidence Grounding）** 为核心设计理念的 B2B 销售运营 AI Agent 全栈应用。

---

## 一、 核心问题与工程解法

针对销售团队会后手动录入 CRM 耗时、但直接让大模型自动写入数据库又存在“幻觉污染风险”的业务痛点，本系统通过以下全栈架构精准落实题目约束：

1. **读写权限物理隔离（防直接写入）**：
   * AI Agent **不具备**直接操作正式业务表（`crm_accounts`）的权限。
   * 所有抽取结果必须先落入提案缓冲表（`crm_proposals`，状态为 `PENDING`），前端顶部实时展示正式库快照，直观证明生成提案阶段“正式数据零改动”。
   * 仅当销售在前端完成勾选/微调并点击确认后，后端才开启**数据库原子事务**更新正式表并同步写入审计日志。
2. **事实与推断严格分级（`EXPLICIT` vs `INFERRED`）**：
   * 利用 Pydantic 强类型结构化输出（Structured Outputs），强制模型为每个变更字段标注来源类型：
     * 🟢 **`EXPLICIT`（明确提及）**：对话中直接陈述的客观事实，必须附带原文原句引用（`evidence_quote`）。
     * 🟡 **`INFERRED`（AI 推断）**：基于商业语境合理推导的隐含结论，必须附带推理逻辑（`reasoning`）与风险提示。
   * **代码级防幻觉兜底**：后端内置确定性校验函数 `verify_and_sanitize_proposals`，对模型声称的 `EXPLICIT` 原文引用进行归一化子串匹配校验；若模型编造了转写稿中不存在的句子，系统自动将其**降级为 `INFERRED`** 并打上红色警告标签。
3. **低认知负荷的人机确认工作台（Human-in-the-Loop UI）**：
   * **安全默认策略**：`EXPLICIT` 项默认勾选，`INFERRED` 项默认不勾选，引导销售重点核实推断内容。
   * **左右联动溯源高亮**：点击或悬停右侧任意 Diff 卡片，左侧会议转写稿自动平滑滚动（`scrollIntoView`）并高亮定位对应原句。
   * **行内微调与数据飞轮**：支持销售在 Diff 卡片内直接修改建议值；系统通过 `crm_audit_logs` 记录 `ACCEPTED_AS_IS`（原样采纳）、`MODIFIED_BY_USER`（人工微调）与 `REJECTED`（拒绝），为后续 Prompt 优化或模型微调积累高质量反馈数据。

---

## 二、 系统架构与数据流图

```mermaid
graph TD
    subgraph Frontend [前端工作台 · Next.js + Tailwind]
        A[选择客户 / 加载预设会议转写稿] --> B[提交生成提案请求]
        E[左右分屏审核台<br/>左侧原文自动滚动高亮 · 右侧Diff卡片]
        E -->|勾选 / 行内编辑微调| F[点击确认并写入正式 CRM]
    end

    subgraph Backend [后端服务 · FastAPI + Pydantic]
        B --> C[读取当前 CRM 真实旧值 + 拼接上下文]
        C --> D[LLM Agent 结构化抽取与归因]
        D --> D1[防幻觉校验层<br/>1. 强制同步真实旧值<br/>2. 原文引用正则子串校验<br/>3. 枚举合法性检查]
        F --> G[数据库原子事务 Commit]
    end

    subgraph Database [数据持久层 · SQLite / SQLAlchemy]
        DB1[(crm_accounts<br/>正式客户主表)]
        DB2[(crm_proposals<br/>提案缓冲表 PENDING)]
        DB3[(crm_audit_logs<br/>审计与微调轨迹表)]
    end

    C -.只读查询.-> DB1
    D1 -->|写入待审核提案| DB2
    DB2 --> E
    G -->|更新正式字段| DB1
    G -->|更新提案状态| DB2
    G -->|记录人工决策轨迹| DB3

# 使用流程
1.在backend/.env文件中配置：
LLM_API_KEY=填入API Key
LLM_BASE_URL=填入模型的访问BASE_URL
LLM_MODEL_NAME=填入所用模型名称
2.在backend/目录下执行命令开启后端服务：
python main.py
3.在frontend/目录下执行命令开启前端展示页面：
npm run dev
