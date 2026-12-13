from difflib import SequenceMatcher
import json
import os
import re
import unicodedata
import uuid
from datetime import datetime, timezone
from enum import Enum
from typing import Any, Dict, List, Literal, Optional, Tuple

from dotenv import load_dotenv
from fastapi import Depends, FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from openai import OpenAI
from pydantic import BaseModel, Field
from sqlalchemy import (
    Column,
    DateTime,
    ForeignKey,
    Integer,
    String,
    Text,
    create_engine,
)
from sqlalchemy.orm import Session, declarative_base, relationship, sessionmaker

load_dotenv()

# ==========================================
# 1. 配置与数据库初始化 (SQLite + SQLAlchemy)
# ==========================================
DATABASE_URL = "sqlite:///./crm_agent.db"
engine = create_engine(DATABASE_URL, connect_args={"check_same_thread": False})
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
Base = declarative_base()

LLM_API_KEY = os.getenv("LLM_API_KEY")
LLM_BASE_URL = os.getenv("LLM_BASE_URL")
LLM_MODEL_NAME = os.getenv("LLM_MODEL_NAME")

client = OpenAI(api_key=LLM_API_KEY, base_url=LLM_BASE_URL) if LLM_API_KEY else None


def utcnow():
    return datetime.now(timezone.utc)


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


# ==========================================
# 2. 数据库 ORM 模型 (正式表 / 提案缓冲表 / 审计表)
# ==========================================
class DealStage(str, Enum):
    LEAD = "LEAD"                  # 线索接触
    QUALIFIED = "QUALIFIED"        # 需求确认
    PROPOSAL = "PROPOSAL"          # 方案报价
    NEGOTIATION = "NEGOTIATION"    # 商务谈判
    CLOSED_WON = "CLOSED_WON"      # 赢单
    CLOSED_LOST = "CLOSED_LOST"    # 输单


class ProposalStatus(str, Enum):
    PENDING = "PENDING"
    PARTIALLY_APPROVED = "PARTIALLY_APPROVED"
    APPROVED = "APPROVED"
    REJECTED = "REJECTED"


class CRMAccount(Base):
    """正式 CRM 客户主表（AI 严禁直接写入，必须通过确认流程）"""
    __tablename__ = "crm_accounts"

    id = Column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    company_name = Column(String, nullable=False, unique=True)
    deal_stage = Column(String, default=DealStage.LEAD.value)
    budget = Column(String, nullable=True)
    decision_maker = Column(String, nullable=True)
    pain_points = Column(String, nullable=True)
    next_step = Column(String, nullable=True)
    updated_at = Column(DateTime, default=utcnow, onupdate=utcnow)

    proposals = relationship("CRMProposal", back_populates="account")


class CRMProposal(Base):
    """AI 变更提案表（Human-in-the-Loop 核心缓冲层）"""
    __tablename__ = "crm_proposals"

    id = Column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    account_id = Column(String, ForeignKey("crm_accounts.id"), nullable=False)
    transcript_text = Column(Text, nullable=False)
    meeting_summary = Column(Text, nullable=True)
    proposed_changes_json = Column(Text, nullable=False)
    status = Column(String, default=ProposalStatus.PENDING.value)
    created_at = Column(DateTime, default=utcnow)

    account = relationship("CRMAccount", back_populates="proposals")
    audit_logs = relationship("CRMAuditLog", back_populates="proposal")


class CRMAuditLog(Base):
    """CRM 变更审计日志表（记录 AI 建议 vs 人工最终确认的完整轨迹）"""
    __tablename__ = "crm_audit_logs"

    id = Column(Integer, primary_key=True, autoincrement=True)
    proposal_id = Column(String, ForeignKey("crm_proposals.id"), nullable=False)
    account_id = Column(String, nullable=False)
    field_name = Column(String, nullable=False)
    old_value = Column(String, nullable=True)
    ai_suggested_value = Column(String, nullable=False)
    final_confirmed_value = Column(String, nullable=True)
    source_type = Column(String, nullable=False)  # EXPLICIT / INFERRED
    action = Column(String, nullable=False)       # ACCEPTED_AS_IS / MODIFIED_BY_USER / REJECTED
    confirmed_at = Column(DateTime, default=utcnow)

    proposal = relationship("CRMProposal", back_populates="audit_logs")


Base.metadata.create_all(bind=engine)


# ==========================================
# 3. Pydantic Schema 定义 (LLM 结构化输出 & API 契约)
# ==========================================
CRMFieldName = Literal[
    "deal_stage", "budget", "decision_maker", "pain_points", "next_step"
]


class FieldChangeProposal(BaseModel):
    field_name: CRMFieldName = Field(description="需要更新的CRM字段名")
    old_value: Optional[str] = Field(default=None, description="当前CRM中的旧值")
    proposed_value: str = Field(description="AI建议更新的新值")
    source_type: Literal["EXPLICIT", "INFERRED"] = Field(
        description="EXPLICIT: 会议原文明确陈述的事实; INFERRED: 基于上下文语气、隐含信息做出的合理商业推断"
    )
    evidence_quote: str = Field(
        description="若为EXPLICIT，必须逐字摘录会议转写稿中的原句；若为INFERRED，摘录最相关的上下文原句"
    )
    reasoning: str = Field(
        description="解释为什么给出该建议值。若是INFERRED，必须说明推理逻辑及潜在不确定性"
    )
    confidence: float = Field(ge=0.0, le=1.0, description="置信度 0~1")
    verification_warning: Optional[str] = Field(
        default=None, description="后端校验系统生成的警告信息（如原文引用未精确匹配）"
    )
    # 支持多段独立高亮区间 [[start1, end1], [start2, end2]]
    highlight_spans: List[List[int]] = Field(
        default_factory=list, description="原文高亮起止字符偏移量区间列表"
    )


class LLMExtractionOutput(BaseModel):
    meeting_summary: str = Field(description="100字以内的本次会议核心纪要")
    changes: List[FieldChangeProposal] = Field(
        default_factory=list,
        description="仅列出会议中明确提及或可合理推断出【需要变更/补充】的字段。若无实质变更则返回空列表。",
    )


class GenerateProposalRequest(BaseModel):
    account_id: str
    transcript_text: str = Field(..., min_length=10, description="客户会议转写文本")


class UserFieldDecision(BaseModel):
    field_name: CRMFieldName
    approved: bool = Field(description="销售是否同意更新此字段")
    final_value: Optional[str] = Field(
        default=None, description="若approved为True，销售最终确认的值（允许在AI建议基础上手动修改）"
    )


class ConfirmProposalRequest(BaseModel):
    decisions: List[UserFieldDecision]


# ==========================================
# 4. 文本归一化与多级证据定位引擎
# ==========================================
def _normalize_with_index_map(text: str) -> Tuple[str, List[int]]:
    """
    基于 Unicode 类别的文本归一化：
    1. NFKC 标准化（统一全角/半角数字、英文字母，如 '１２０万' -> '120万'）
    2. 仅保留字母/汉字 (L*) 和数字 (N*)，过滤所有标点 (P*)、符号 (S*)、空白和控制符 (Z*, C*)
    3. 同步返回每个保留字符在原始 text 中的索引映射表，供前端精确高亮定位
    """
    norm_chars: List[str] = []
    index_map: List[int] = []

    for idx, ch in enumerate(text):
        normalized_ch = unicodedata.normalize("NFKC", ch).lower()
        for sub_ch in normalized_ch:
            cat = unicodedata.category(sub_ch)
            if cat.startswith(("L", "N")):
                norm_chars.append(sub_ch)
                index_map.append(idx)

    return "".join(norm_chars), index_map


def _fuzzy_find_segment(
    norm_transcript: str, norm_seg: str, start_offset: int, threshold: float = 0.85
) -> Optional[Tuple[int, int]]:
    """
    第二级模糊兜底匹配：
    当精确子串查找失败（例如 LLM 自动过滤了 ASR 转写稿中的“嗯、那个”等口头禅），
    在剩余文本上做滑动窗口编辑距离匹配，返回 (norm_start, norm_end)。
    """
    seg_len = len(norm_seg)
    trans_len = len(norm_transcript)
    if seg_len < 4 or start_offset >= trans_len:
        return None

    best_ratio = 0.0
    best_span: Optional[Tuple[int, int]] = None

    # 允许窗口在 [seg_len - 2, seg_len + 6] 范围内浮动（兼容口语冗余词）
    min_win = max(4, seg_len - 2)
    max_win = min(trans_len - start_offset, seg_len + 6)

    for i in range(start_offset, trans_len - min_win + 1):
        # 快速首尾字符剪枝，提升滑动窗口速度
        if norm_transcript[i] != norm_seg[0] and (
            i + 1 >= trans_len or norm_transcript[i + 1] != norm_seg[0]
        ):
            continue
        for win_len in range(min_win, max_win + 1):
            if i + win_len > trans_len:
                break
            candidate = norm_transcript[i : i + win_len]
            ratio = SequenceMatcher(None, norm_seg, candidate).ratio()
            if ratio > best_ratio:
                best_ratio = ratio
                best_span = (i, i + win_len)

    if best_ratio >= threshold and best_span is not None:
        return best_span
    return None


def _find_quote_spans(
    transcript_text: str, evidence_quote: str
) -> List[List[int]]:
    """
    在原始转写稿中查找引用片段，返回多段独立高亮区间 [[start1, end1], [start2, end2], ...]。
    支持：
    1. 忽略中英文标点、全角半角、换行空格差异的精确匹配
    2. 支持 LLM 使用 '...' 或 '……' 拼接的跨句引用（各段独立返回坐标，避免把中间无关句子连成一片高亮）
    3. 支持 ASR 口语冗余词过滤后的局部编辑距离模糊兜底
    """
    if not evidence_quote or not evidence_quote.strip():
        return []

    norm_transcript, index_map = _normalize_with_index_map(transcript_text)
    if not norm_transcript:
        return []

    segments = [seg for seg in re.split(r"\.{3,}|…+", evidence_quote) if seg.strip()]
    if not segments:
        return []

    search_offset = 0
    spans: List[List[int]] = []

    for seg in segments:
        norm_seg, _ = _normalize_with_index_map(seg)
        if not norm_seg:
            continue

        # 第一级：归一化精确子串匹配
        pos = norm_transcript.find(norm_seg, search_offset)
        if pos != -1:
            norm_start = pos
            norm_end = pos + len(norm_seg)
        else:
            # 第二级：滑动窗口模糊匹配兜底（容忍口语词删减）
            fuzzy_res = _fuzzy_find_segment(norm_transcript, norm_seg, search_offset)
            if fuzzy_res is None:
                return []  # 只要有一段完全找不到，判定为未匹配成功
            norm_start, norm_end = fuzzy_res

        orig_start = index_map[norm_start]
        orig_end = index_map[norm_end - 1] + 1
        spans.append([orig_start, orig_end])
        search_offset = norm_end

    return spans


# ==========================================
# 5. AI Agent 核心引擎 (Prompt + 幻觉引用校验)
# ==========================================
SYSTEM_PROMPT = """你是一个严谨的企业级 B2B 销售运营 AI 助手。
你的任务是对比【当前 CRM 客户档案】与【最新客户会议转写稿】，生成待销售人员人工审核的 CRM 字段变更提案。

【可更新字段说明】
1. deal_stage: 商机阶段，严格限定为以下枚举之一：
   - LEAD (初步接触/线索)
   - QUALIFIED (需求已确认/技术评估)
   - PROPOSAL (已发送方案/报价阶段)
   - NEGOTIATION (商务条款/价格谈判阶段)
   - CLOSED_WON (明确确认签约/赢单)
   - CLOSED_LOST (明确拒绝/项目取消/输单)
2. budget: 预算金额、预算范围或审批情况。
3. decision_maker: 关键决策人、最终拍板人及其职位/角色。
4. pain_points: 客户当前面临的核心业务痛点或对现有方案的不满。
5. next_step: 双方约定的下一步具体行动计划及时间节点。

【核心约束 - 必须严格遵守】
1. 绝不脑补、宁缺毋滥：如果会议转写稿中没有提及某个字段的任何有效信息（例如纯寒暄、无关闲聊），绝对不要生成该字段的变更提案，直接返回空 changes 列表。如果提取结果与【当前 CRM 客户档案】中的旧值语义一致，也不要生成提案。
2. 注重上下文最终共识：注意识别“先提出数字/承诺，后又推翻/冻结”的语义反转，以及区分历史花费、友商报价与客户最终确认预算，只提取最终有效共识。
3. 严格区分事实与推断 (source_type)：
   - EXPLICIT (明确提及)：对话中直接、清晰陈述的客观事实（例如：“我们今年预算是80万”、“下周三把正式合同发给张总”）。此时 evidence_quote 必须是会议转写稿中一字不差的原文句子。
   - INFERRED (AI 推断)：对话未直接点明，但通过商业语境合理推导出的结论（例如：客户说“你们报价比友商高了25%，这周我得拿去给VP过一下”，可推断 deal_stage 进入 NEGOTIATION，且存在价格敏感特征）。
4. 商业谦逊原则：凡是标记为 INFERRED 的字段，必须在 reasoning 中向销售说明“这是基于某某原话做出的推断，建议核实”。

请严格输出合法的 JSON 格式，数据结构如下：
{
  "meeting_summary": "一句话总结会议进展",
  "changes": [
    {
      "field_name": "budget",
      "old_value": "当前旧值或null",
      "proposed_value": "建议新值",
      "source_type": "EXPLICIT",
      "evidence_quote": "原文原句",
      "reasoning": "提取依据或推理过程",
      "confidence": 0.95
    }
  ]
}
"""


def verify_and_sanitize_proposals(
    raw_changes: List[FieldChangeProposal],
    transcript_text: str,
    current_account: CRMAccount,
) -> List[FieldChangeProposal]:
    """
    后端确定性防幻觉校验层：
    1. 强制同步数据库中真实的 old_value，防止 LLM 填错旧值。
    2. 校验 deal_stage 枚举合法性。
    3. 使用多级证据定位引擎提取 highlight_spans；若 EXPLICIT 引用无法在原文匹配，自动降级为 INFERRED。
    """
    verified_changes: List[FieldChangeProposal] = []

    for item in raw_changes:
        real_old_val = getattr(current_account, item.field_name, None)
        item.old_value = real_old_val

        norm_old, _ = _normalize_with_index_map(real_old_val or "")
        norm_new, _ = _normalize_with_index_map(item.proposed_value)
        if norm_old and norm_old == norm_new:
            continue

        if item.field_name == "deal_stage":
            valid_stages = {s.value for s in DealStage}
            if item.proposed_value not in valid_stages:
                item.verification_warning = (
                    f"AI输出阶段({item.proposed_value})非标准枚举，请手动选择"
                )

        spans = _find_quote_spans(transcript_text, item.evidence_quote)
        if spans:
            item.highlight_spans = spans
        elif item.source_type == "EXPLICIT":
            item.source_type = "INFERRED"
            item.confidence = min(item.confidence, 0.65)
            item.verification_warning = (
                "⚠️ 原文引用未在转写稿中精确匹配，系统已自动降级为【AI推断】，请人工核对原文。"
            )

        verified_changes.append(item)

    return verified_changes


def run_crm_extraction_agent(
    account: CRMAccount, transcript_text: str
) -> LLMExtractionOutput:
    """调用大模型执行结构化抽取与归因"""
    if not client:
        raise HTTPException(
            status_code=500,
            detail="未配置 LLM_API_KEY，请在 backend/.env 文件中设置后重启服务。",
        )

    current_crm_snapshot = {
        "company_name": account.company_name,
        "deal_stage": account.deal_stage,
        "budget": account.budget,
        "decision_maker": account.decision_maker,
        "pain_points": account.pain_points,
        "next_step": account.next_step,
    }

    user_prompt = f"""【当前 CRM 客户档案】
{json.dumps(current_crm_snapshot, ensure_ascii=False, indent=2)}

【最新客户会议转写稿】
{transcript_text}
"""

    try:
        response = client.chat.completions.create(
            model=LLM_MODEL_NAME,
            messages=[
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": user_prompt},
            ],
            response_format={"type": "json_object"},
            temperature=0.1,
        )
        raw_content = response.choices[0].message.content
        parsed_json = json.loads(raw_content)
        extraction = LLMExtractionOutput(**parsed_json)

        extraction.changes = verify_and_sanitize_proposals(
            extraction.changes, transcript_text, account
        )
        return extraction
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"AI 抽取服务异常: {str(e)}")


# ==========================================
# 6. FastAPI 应用与 RESTful 接口定义
# ==========================================
app = FastAPI(
    title="AI 销售会议纪要 → CRM 智能提案系统",
    description="支持多段证据溯源、事实/推断分级、Human-in-the-Loop 人工确认与审计日志",
    version="1.1.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/api/accounts", summary="获取所有 CRM 客户档案")
def list_accounts(db: Session = Depends(get_db)):
    accounts = db.query(CRMAccount).all()
    return [
        {
            "id": a.id,
            "company_name": a.company_name,
            "deal_stage": a.deal_stage,
            "budget": a.budget,
            "decision_maker": a.decision_maker,
            "pain_points": a.pain_points,
            "next_step": a.next_step,
            "updated_at": a.updated_at,
        }
        for a in accounts
    ]


@app.post("/api/proposals/generate", summary="步骤1：解析会议转写稿，生成待确认提案（不修改正式CRM）")
def generate_proposal(req: GenerateProposalRequest, db: Session = Depends(get_db)):
    account = db.query(CRMAccount).filter(CRMAccount.id == req.account_id).first()
    if not account:
        raise HTTPException(status_code=404, detail="客户不存在")

    extraction = run_crm_extraction_agent(account, req.transcript_text)

    proposal = CRMProposal(
        account_id=account.id,
        transcript_text=req.transcript_text,
        meeting_summary=extraction.meeting_summary,
        proposed_changes_json=json.dumps(
            [c.model_dump() for c in extraction.changes], ensure_ascii=False
        ),
        status=ProposalStatus.PENDING.value,
    )
    db.add(proposal)
    db.commit()
    db.refresh(proposal)

    return {
        "proposal_id": proposal.id,
        "account_id": account.id,
        "status": proposal.status,
        "meeting_summary": proposal.meeting_summary,
        "changes": [c.model_dump() for c in extraction.changes],
    }


@app.post("/api/proposals/{proposal_id}/confirm", summary="步骤2：人工审核确认/微调后，事务写入正式CRM")
def confirm_proposal(
    proposal_id: str, req: ConfirmProposalRequest, db: Session = Depends(get_db)
):
    proposal = db.query(CRMProposal).filter(CRMProposal.id == proposal_id).first()
    if not proposal:
        raise HTTPException(status_code=404, detail="变更提案不存在")
    if proposal.status != ProposalStatus.PENDING.value:
        raise HTTPException(status_code=400, detail=f"该提案已处理，当前状态: {proposal.status}")

    account = db.query(CRMAccount).filter(CRMAccount.id == proposal.account_id).first()
    ai_changes_list = json.loads(proposal.proposed_changes_json)
    ai_changes_map: Dict[str, Dict[str, Any]] = {
        c["field_name"]: c for c in ai_changes_list
    }

    approved_count = 0
    rejected_count = 0

    try:
        for decision in req.decisions:
            ai_item = ai_changes_map.get(decision.field_name)
            if not ai_item:
                continue

            old_val = getattr(account, decision.field_name, None)
            ai_val = ai_item["proposed_value"]
            source_type = ai_item["source_type"]

            if decision.approved:
                final_val = (
                    decision.final_value.strip()
                    if decision.final_value is not None and decision.final_value.strip() != ""
                    else ai_val
                )
                setattr(account, decision.field_name, final_val)

                action_type = (
                    "ACCEPTED_AS_IS" if final_val == ai_val else "MODIFIED_BY_USER"
                )
                approved_count += 1
            else:
                final_val = None
                action_type = "REJECTED"
                rejected_count += 1

            audit = CRMAuditLog(
                proposal_id=proposal.id,
                account_id=account.id,
                field_name=decision.field_name,
                old_value=old_val,
                ai_suggested_value=ai_val,
                final_confirmed_value=final_val,
                source_type=source_type,
                action=action_type,
            )
            db.add(audit)

        if approved_count == 0 and rejected_count > 0:
            proposal.status = ProposalStatus.REJECTED.value
        elif rejected_count == 0 and approved_count > 0:
            proposal.status = ProposalStatus.APPROVED.value
        else:
            proposal.status = ProposalStatus.PARTIALLY_APPROVED.value

        db.commit()
        db.refresh(account)
    except Exception as e:
        db.rollback()
        raise HTTPException(status_code=500, detail=f"CRM 写入事务失败: {str(e)}")

    return {
        "message": "CRM 变更已确认并同步",
        "proposal_status": proposal.status,
        "updated_account": {
            "id": account.id,
            "company_name": account.company_name,
            "deal_stage": account.deal_stage,
            "budget": account.budget,
            "decision_maker": account.decision_maker,
            "pain_points": account.pain_points,
            "next_step": account.next_step,
            "updated_at": account.updated_at,
        },
    }


@app.get("/api/audit-logs", summary="查看系统审计日志")
def get_audit_logs(account_id: Optional[str] = None, db: Session = Depends(get_db)):
    query = db.query(CRMAuditLog)
    if account_id:
        query = query.filter(CRMAuditLog.account_id == account_id)
    logs = query.order_by(CRMAuditLog.confirmed_at.desc()).limit(50).all()
    return [
        {
            "id": l.id,
            "proposal_id": l.proposal_id,
            "account_id": l.account_id,
            "field_name": l.field_name,
            "old_value": l.old_value,
            "ai_suggested_value": l.ai_suggested_value,
            "final_confirmed_value": l.final_confirmed_value,
            "source_type": l.source_type,
            "action": l.action,
            "confirmed_at": l.confirmed_at,
        }
        for l in logs
    ]


@app.get("/api/demo-presets", summary="获取内置测试数据集（5种基础与对抗场景）")
def get_demo_presets(db: Session = Depends(get_db)):
    accounts = {a.company_name: a.id for a in db.query(CRMAccount).all()}
    return [
        {
            "case_name": "场景1：标准推进（明确事实）",
            "account_id": accounts.get("星辰智能制造有限公司"),
            "transcript": (
                "销售：王经理您好，上次发给您的智能质检方案团队评估得怎么样了？\n"
                "客户（王经理）：技术部已经评审通过了。不过这个项目涉及产线改造，最终拍板需要我们分管生产的李副总签字。\n"
                "销售：明白，那李副总这边大概什么时间方便沟通？另外预算这块今年批下来了吗？\n"
                "客户（王经理）：集团上周刚批了专项经费，总预算在120万左右，要求今年Q4必须上线。下周二下午2点我约了李副总，你带技术专家过来给他做个30分钟演示吧。"
            ),
        },
        {
            "case_name": "场景2：委婉谈判（需AI推断）",
            "account_id": accounts.get("云海跨境电商集团"),
            "transcript": (
                "销售：张总，咱们上个月聊的客服AI系统，看您这边一直没进一步消息，是不是遇到什么卡点了？\n"
                "客户（张总）：唉，说实话你们产品功能确实不错，但你们报的80万一年比友商贵了差不多30%。我们老板最近在严控降本增效，觉得投入产出比有点悬。而且我们现在用的旧系统虽然经常卡顿、大促时人工坐席根本忙不过来，但毕竟还能凑合用。\n"
                "销售：理解您的顾虑，针对大促并发和成本问题，我们其实有按调用量阶梯计费的弹性套餐，能帮您把首年成本压低20%。\n"
                "客户（张总）：哦？还有这种模式？那你这两天把阶梯报价单发我邮箱，我周五拿去跟财务和老板再碰一下。"
            ),
        },
        {
            "case_name": "场景3：纯闲聊（防幻觉）",
            "account_id": accounts.get("华创生物医药科技"),
            "transcript": (
                "销售：刘总监，国庆假期玩得开心吗？看您朋友圈去新疆自驾了。\n"
                "客户（刘总监）：哈哈太美了，就是路上堵车厉害。这周刚回来，一堆日常事务还没理顺呢，下周还要去上海参加行业展会，等忙完这阵子咱们再找时间约饭聊。"
            ),
        },
        {
            "case_name": "场景4：语义反转（先承诺后冻结）",
            "account_id": accounts.get("星辰智能制造有限公司"),
            "transcript": (
                "销售：王经理，咱们上周聊的二期扩建预算，您看今年能一起签了吗？\n"
                "客户（王经理）：本来我们部门报了200万的二期预算，下周一就能走合同流程。不过昨天集团开了紧急董事会，下半年所有非核心产线的扩建预算全部冻结了，二期项目今年肯定做不了了，等明年开春再看吧。\n"
                "销售：明白，那咱们先把一期已签约的部分保质保量交付好。\n"
                "客户（王经理）：对，一期按原计划推进，二期彻底搁置，不用再给我发二期报价了。"
            ),
        },
        {
            "case_name": "场景5：多数字干扰（预算消歧）",
            "account_id": accounts.get("云海跨境电商集团"),
            "transcript": (
                "销售：今天感谢张总和采购部的陈经理一起参会。\n"
                "采购陈经理：我先说下采购红线，去年我们买旧系统只花了30万，今年友商A给我们的报价是45万，你们之前报50万超出了我们的心理预期。\n"
                "客户（张总）：陈经理说的是纯软件授权费。不过今年老板单独批了一笔IT数字化转型基金，加上定制开发费用，整体盘子我们最多能批到65万，前提是必须包含ERP接口打通。陈经理，你下周三前把接口清单整理发给他们评估一下。\n"
                "采购陈经理：行，我下周三发。"
            ),
        },
    ]


# ==========================================
# 7. 启动时自动写入预置客户数据 (Seed Data)
# ==========================================
def seed_initial_data():
    db = SessionLocal()
    try:
        if db.query(CRMAccount).count() == 0:
            demo_accounts = [
                CRMAccount(
                    company_name="星辰智能制造有限公司",
                    deal_stage=DealStage.QUALIFIED.value,
                    budget="待定（初步沟通约80-100万）",
                    decision_maker="王经理（IT部负责人）",
                    pain_points="人工质检漏检率高，夜班招工难",
                    next_step="等待客户内部技术评估结果",
                ),
                CRMAccount(
                    company_name="云海跨境电商集团",
                    deal_stage=DealStage.PROPOSAL.value,
                    budget="约50万/年",
                    decision_maker="张总（客服中心总监）",
                    pain_points="多语言客服响应慢",
                    next_step="已发送标准版报价单，跟进反馈",
                ),
                CRMAccount(
                    company_name="华创生物医药科技",
                    deal_stage=DealStage.LEAD.value,
                    budget="未知",
                    decision_maker="刘总监（信息部）",
                    pain_points="内部实验文档检索效率低",
                    next_step="节后约见初步交流",
                ),
            ]
            db.add_all(demo_accounts)
            db.commit()
    finally:
        db.close()


seed_initial_data()

if __name__ == "__main__":
    import uvicorn

    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=True)