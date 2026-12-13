"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronRight,
  Edit3,
  FileText,
  History,
  Loader2,
  Quote,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";

const API_BASE = "http://localhost:8000/api";

type CRMFieldName =
  | "deal_stage"
  | "budget"
  | "decision_maker"
  | "pain_points"
  | "next_step";

interface CRMAccount {
  id: string;
  company_name: string;
  deal_stage: string;
  budget: string | null;
  decision_maker: string | null;
  pain_points: string | null;
  next_step: string | null;
  updated_at: string;
}

interface FieldChangeProposal {
  field_name: CRMFieldName;
  old_value: string | null;
  proposed_value: string;
  source_type: "EXPLICIT" | "INFERRED";
  evidence_quote: string;
  reasoning: string;
  confidence: number;
  verification_warning?: string | null;
  highlight_spans?: number[][];
}

interface ProposalResponse {
  proposal_id: string;
  account_id: string;
  status: string;
  meeting_summary: string;
  changes: FieldChangeProposal[];
}

interface DemoPreset {
  case_name: string;
  account_id: string;
  transcript: string;
}

interface AuditLogItem {
  id: number;
  proposal_id: string;
  account_id: string;
  field_name: string;
  old_value: string | null;
  ai_suggested_value: string;
  final_confirmed_value: string | null;
  source_type: string;
  action: "ACCEPTED_AS_IS" | "MODIFIED_BY_USER" | "REJECTED";
  confirmed_at: string;
}

interface UserDecisionState {
  approved: boolean;
  editedValue: string;
}

const FIELD_LABELS: Record<CRMFieldName, string> = {
  deal_stage: "商机阶段 (Deal Stage)",
  budget: "预算规模 (Budget)",
  decision_maker: "关键决策人 (Decision Maker)",
  pain_points: "核心业务痛点 (Pain Points)",
  next_step: "下一步行动计划 (Next Step)",
};

const DEAL_STAGES = [
  { value: "LEAD", label: "LEAD - 线索接触" },
  { value: "QUALIFIED", label: "QUALIFIED - 需求确认" },
  { value: "PROPOSAL", label: "PROPOSAL - 方案报价" },
  { value: "NEGOTIATION", label: "NEGOTIATION - 商务谈判" },
  { value: "CLOSED_WON", label: "CLOSED_WON - 赢单" },
  { value: "CLOSED_LOST", label: "CLOSED_LOST - 输单" },
];

export default function CRMProposalWorkbench() {
  const [accounts, setAccounts] = useState<CRMAccount[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState<string>("");
  const [presets, setPresets] = useState<DemoPreset[]>([]);

  const [transcript, setTranscript] = useState<string>("");
  const [proposal, setProposal] = useState<ProposalResponse | null>(null);
  const [decisions, setDecisions] = useState<
    Record<string, UserDecisionState>
  >({});

  const [activeField, setActiveField] = useState<CRMFieldName | null>(null);
  const highlightRef = useRef<HTMLElement | null>(null);

  const [isGenerating, setIsGenerating] = useState(false);
  const [isConfirming, setIsConfirming] = useState(false);
  const [toastMsg, setToastMsg] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);

  const [showAuditModal, setShowAuditModal] = useState(false);
  const [auditLogs, setAuditLogs] = useState<AuditLogItem[]>([]);

  const selectedAccount = useMemo(
    () => accounts.find((a) => a.id === selectedAccountId) || null,
    [accounts, selectedAccountId]
  );

  const fetchInitialData = async () => {
    try {
      const [accRes, presetRes] = await Promise.all([
        fetch(`${API_BASE}/accounts`),
        fetch(`${API_BASE}/demo-presets`),
      ]);
      const accData: CRMAccount[] = await accRes.json();
      const presetData: DemoPreset[] = await presetRes.json();

      setAccounts(accData);
      setPresets(presetData);

      if (accData.length > 0 && !selectedAccountId) {
        setSelectedAccountId(accData[0].id);
        const matchedPreset = presetData.find(
          (p) => p.account_id === accData[0].id
        );
        if (matchedPreset) setTranscript(matchedPreset.transcript);
      }
    } catch {
      showToast("error", "无法连接后端服务，请确认 FastAPI 已在 8000 端口启动");
    }
  };

  useEffect(() => {
    fetchInitialData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const showToast = (type: "success" | "error", text: string) => {
    setToastMsg({ type, text });
    setTimeout(() => setToastMsg(null), 4000);
  };

  const handleSelectPreset = (preset: DemoPreset) => {
    setSelectedAccountId(preset.account_id);
    setTranscript(preset.transcript);
    setProposal(null);
    setActiveField(null);
  };

  const handleAccountChange = (newId: string) => {
    setSelectedAccountId(newId);
    setProposal(null);
    setActiveField(null);
    const matchedPreset = presets.find((p) => p.account_id === newId);
    if (matchedPreset) {
      setTranscript(matchedPreset.transcript);
    } else {
      setTranscript("");
    }
  };

  const handleGenerateProposal = async () => {
    if (!selectedAccountId || transcript.trim().length < 10) {
      showToast("error", "请选择客户并输入至少 10 个字的会议转写稿");
      return;
    }

    setIsGenerating(true);
    setProposal(null);
    setActiveField(null);

    try {
      const res = await fetch(`${API_BASE}/proposals/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          account_id: selectedAccountId,
          transcript_text: transcript,
        }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.detail || "生成提案失败");
      }

      const data: ProposalResponse = await res.json();
      setProposal(data);

      const initialDecisions: Record<string, UserDecisionState> = {};
      data.changes.forEach((c) => {
        initialDecisions[c.field_name] = {
          approved: c.source_type === "EXPLICIT" && !c.verification_warning,
          editedValue: c.proposed_value,
        };
      });
      setDecisions(initialDecisions);

      if (data.changes.length > 0) {
        setActiveField(data.changes[0].field_name);
        showToast(
          "success",
          `分析完成！共生成 ${data.changes.length} 条变更建议（正式CRM尚未修改）`
        );
      } else {
        showToast("success", "会议中未发现需要更新的实质商机变更，CRM 保持原状");
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "请求失败";
      showToast("error", msg);
    } finally {
      setIsGenerating(false);
    }
  };

  const handleConfirmProposal = async () => {
    if (!proposal) return;
    setIsConfirming(true);

    try {
      const payload = {
        decisions: proposal.changes.map((c) => ({
          field_name: c.field_name,
          approved: decisions[c.field_name]?.approved ?? false,
          final_value: decisions[c.field_name]?.editedValue ?? c.proposed_value,
        })),
      };

      const res = await fetch(
        `${API_BASE}/proposals/${proposal.proposal_id}/confirm`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }
      );

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.detail || "确认同步失败");
      }

      const result = await res.json();
      setAccounts((prev) =>
        prev.map((acc) =>
          acc.id === result.updated_account.id ? result.updated_account : acc
        )
      );
      setProposal((prev) =>
        prev ? { ...prev, status: result.proposal_status } : null
      );
      showToast("success", "已成功将确认后的变更同步至正式 CRM 数据库！");
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "同步失败";
      showToast("error", msg);
    } finally {
      setIsConfirming(false);
    }
  };

  const handleOpenAuditLogs = async () => {
    try {
      const res = await fetch(
        `${API_BASE}/audit-logs?account_id=${selectedAccountId}`
      );
      const data = await res.json();
      setAuditLogs(data);
      setShowAuditModal(true);
    } catch {
      showToast("error", "获取审计日志失败");
    }
  };

  useEffect(() => {
    if (highlightRef.current) {
      highlightRef.current.scrollIntoView({
        behavior: "smooth",
        block: "center",
      });
    }
  }, [activeField]);

  // 基于后端下发的多段偏移量区间 highlight_spans 渲染高亮（支持跨句分段独立高亮）
  const renderHighlightedTranscript = () => {
    const activeChange = proposal?.changes.find(
      (c) => c.field_name === activeField
    );
    const spans = activeChange?.highlight_spans || [];

    const validSpans = spans
      .filter(
        (s) =>
          Array.isArray(s) &&
          s.length === 2 &&
          s[0] >= 0 &&
          s[1] <= transcript.length &&
          s[0] < s[1]
      )
      .sort((a, b) => a[0] - b[0]);

    if (validSpans.length === 0) {
      return (
        <div>
          {activeChange && (
            <div className="mb-3 rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800 border border-amber-200">
              提示：该推断结论基于上下文综合语义，原文中无连续字面匹配片段。
            </div>
          )}
          <div className="whitespace-pre-wrap text-sm leading-7 text-slate-700">
            {transcript}
          </div>
        </div>
      );
    }

    const markClassName = `rounded px-1 py-0.5 font-medium transition-all duration-300 ${
      activeChange?.source_type === "EXPLICIT"
        ? "bg-emerald-200/90 text-emerald-950 ring-2 ring-emerald-400"
        : "bg-amber-200/90 text-amber-950 ring-2 ring-amber-400"
    }`;

    const elements: React.ReactNode[] = [];
    let cursor = 0;

    validSpans.forEach(([start, end], idx) => {
      if (start > cursor) {
        elements.push(
          <span key={`txt-${idx}`}>{transcript.slice(cursor, start)}</span>
        );
      }
      elements.push(
        <mark
          key={`hl-${idx}`}
          ref={idx === 0 ? highlightRef : null}
          className={markClassName}
        >
          {transcript.slice(start, end)}
        </mark>
      );
      cursor = end;
    });

    if (cursor < transcript.length) {
      elements.push(
        <span key="txt-tail">{transcript.slice(cursor)}</span>
      );
    }

    return (
      <div className="whitespace-pre-wrap text-sm leading-7 text-slate-700">
        {elements}
      </div>
    );
  };

  const selectionStats = useMemo(() => {
    if (!proposal) return { total: 0, approved: 0, inferredApproved: 0 };
    let approved = 0;
    let inferredApproved = 0;
    proposal.changes.forEach((c) => {
      if (decisions[c.field_name]?.approved) {
        approved += 1;
        if (c.source_type === "INFERRED") inferredApproved += 1;
      }
    });
    return { total: proposal.changes.length, approved, inferredApproved };
  }, [proposal, decisions]);

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col">
      {toastMsg && (
        <div
          className={`fixed top-4 right-4 z-50 flex items-center gap-2 rounded-lg px-4 py-3 text-sm font-medium shadow-lg transition-all ${
            toastMsg.type === "success"
              ? "bg-emerald-600 text-white"
              : "bg-rose-600 text-white"
          }`}
        >
          {toastMsg.type === "success" ? (
            <CheckCircle2 className="h-4 w-4" />
          ) : (
            <AlertTriangle className="h-4 w-4" />
          )}
          {toastMsg.text}
        </div>
      )}

      {/* 顶部导航与演示场景栏 */}
      <header className="border-b border-slate-200 bg-white px-6 py-3.5 shadow-xs">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-600 text-white">
              <Sparkles className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-base font-bold text-slate-900">
                MeetingAgent · 会议纪要 → CRM 智能提案工作台
              </h1>
              <p className="text-xs text-slate-500">
                Human-in-the-Loop 架构：事实/推断分级 · 多段原文溯源 · 人工审核落库
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-slate-500">
              演示用例：
            </span>
            {presets.map((preset, index) => (
              <button
                key={index}
                onClick={() => handleSelectPreset(preset)}
                className={`rounded-md border px-2.5 py-1.5 text-xs font-medium transition ${
                  transcript === preset.transcript
                    ? "border-indigo-600 bg-indigo-50 text-indigo-700"
                    : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                }`}
              >
                {preset.case_name.split("：")[0]}
              </button>
            ))}

            <button
              onClick={handleOpenAuditLogs}
              className="ml-2 flex items-center gap-1.5 rounded-md border border-slate-300 bg-slate-100 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-200"
            >
              <History className="h-3.5 w-3.5" />
              审计日志
            </button>
          </div>
        </div>
      </header>

      {/* 当前正式 CRM 档案实时快照条 */}
      <div className="border-b border-slate-200 bg-slate-100/80 px-6 py-3">
        <div className="mx-auto max-w-7xl">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-3">
              <span className="inline-flex items-center gap-1 rounded bg-slate-800 px-2 py-0.5 text-xs font-semibold text-white">
                <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
                正式 CRM 数据库快照
              </span>
              <select
                value={selectedAccountId}
                onChange={(e) => handleAccountChange(e.target.value)}
                className="rounded-md border border-slate-300 bg-white px-3 py-1 text-sm font-semibold text-slate-800 focus:border-indigo-500 focus:outline-none"
              >
                {accounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.company_name}
                  </option>
                ))}
              </select>
            </div>
            {selectedAccount && (
              <span className="text-xs text-slate-500">
                最近正式落库时间：
                {new Date(selectedAccount.updated_at).toLocaleString()}
              </span>
            )}
          </div>

          {selectedAccount && (
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
              <div className="rounded-md border border-slate-200 bg-white px-3 py-2">
                <div className="text-[11px] text-slate-400">商机阶段</div>
                <div className="mt-0.5 text-xs font-bold text-indigo-700">
                  {selectedAccount.deal_stage}
                </div>
              </div>
              <div className="rounded-md border border-slate-200 bg-white px-3 py-2">
                <div className="text-[11px] text-slate-400">预算规模</div>
                <div className="mt-0.5 truncate text-xs font-medium text-slate-800">
                  {selectedAccount.budget || "—"}
                </div>
              </div>
              <div className="rounded-md border border-slate-200 bg-white px-3 py-2">
                <div className="text-[11px] text-slate-400">关键决策人</div>
                <div className="mt-0.5 truncate text-xs font-medium text-slate-800">
                  {selectedAccount.decision_maker || "—"}
                </div>
              </div>
              <div className="rounded-md border border-slate-200 bg-white px-3 py-2">
                <div className="text-[11px] text-slate-400">核心痛点</div>
                <div
                  title={selectedAccount.pain_points || ""}
                  className="mt-0.5 truncate text-xs font-medium text-slate-800"
                >
                  {selectedAccount.pain_points || "—"}
                </div>
              </div>
              <div className="rounded-md border border-slate-200 bg-white px-3 py-2">
                <div className="text-[11px] text-slate-400">下一步行动</div>
                <div
                  title={selectedAccount.next_step || ""}
                  className="mt-0.5 truncate text-xs font-medium text-slate-800"
                >
                  {selectedAccount.next_step || "—"}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* 主体：左右分屏工作区 */}
      <main className="mx-auto grid w-full max-w-7xl flex-1 grid-cols-1 gap-6 p-6 lg:grid-cols-12">
        {/* 左侧（5列）：会议转写稿输入 & 溯源高亮区 */}
        <section className="flex flex-col rounded-xl border border-slate-200 bg-white shadow-xs lg:col-span-5">
          <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
            <div className="flex items-center gap-2">
              <FileText className="h-4 w-4 text-indigo-600" />
              <h2 className="text-sm font-semibold text-slate-800">
                1. 客户会议转写稿
              </h2>
            </div>
            {proposal && (
              <button
                onClick={() => {
                  setProposal(null);
                  setActiveField(null);
                }}
                className="flex items-center gap-1 text-xs font-medium text-indigo-600 hover:text-indigo-800"
              >
                <Edit3 className="h-3.5 w-3.5" />
                重新编辑文本
              </button>
            )}
          </div>

          <div className="flex-1 p-4 overflow-y-auto max-h-[540px]">
            {!proposal ? (
              <textarea
                value={transcript}
                onChange={(e) => setTranscript(e.target.value)}
                placeholder="请粘贴销售与客户的会议录音转写稿..."
                className="h-full min-h-[380px] w-full resize-none rounded-lg border border-slate-200 bg-slate-50/50 p-3.5 text-sm leading-7 text-slate-800 focus:border-indigo-500 focus:bg-white focus:outline-none"
              />
            ) : (
              <div>
                <div className="mb-3 flex items-center justify-between rounded-lg bg-indigo-50/70 px-3 py-2 text-xs text-indigo-800">
                  <span>💡 点击右侧任意变更卡片，自动定位并高亮原文依据</span>
                </div>
                {renderHighlightedTranscript()}
              </div>
            )}
          </div>

          <div className="border-t border-slate-100 bg-slate-50/70 p-4 rounded-b-xl">
            <button
              onClick={handleGenerateProposal}
              disabled={isGenerating}
              className="flex w-full items-center justify-center gap-2 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white shadow-xs transition hover:bg-indigo-700 disabled:opacity-60"
            >
              {isGenerating ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  AI 正在分析对话并溯源归因...
                </>
              ) : (
                <>
                  <Sparkles className="h-4 w-4" />
                  生成待确认 CRM 变更提案
                </>
              )}
            </button>
          </div>
        </section>

        {/* 右侧（7列）：AI 变更提案 Diff 审核台 */}
        <section className="flex flex-col rounded-xl border border-slate-200 bg-white shadow-xs lg:col-span-7">
          <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 text-emerald-600" />
              <h2 className="text-sm font-semibold text-slate-800">
                2. 待确认 CRM 变更提案（人工审核与微调）
              </h2>
            </div>
            {proposal && (
              <span
                className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                  proposal.status === "PENDING"
                    ? "bg-amber-100 text-amber-800"
                    : "bg-emerald-100 text-emerald-800"
                }`}
              >
                状态：{proposal.status}
              </span>
            )}
          </div>

          <div className="flex-1 space-y-4 overflow-y-auto p-5 max-h-[540px]">
            {!proposal && !isGenerating && (
              <div className="flex h-full min-h-[360px] flex-col items-center justify-center text-center text-slate-400">
                <ShieldCheck className="mb-3 h-12 w-12 text-slate-300" />
                <p className="text-sm font-medium text-slate-600">
                  安全护栏已开启：AI 不会直接修改正式 CRM 数据
                </p>
                <p className="mt-1 max-w-md text-xs text-slate-400">
                  点击左侧「生成待确认 CRM 变更提案」，系统将自动区分【明确提及】与【AI推断】字段，供您逐条核对或微调后落库。
                </p>
              </div>
            )}

            {isGenerating && (
              <div className="flex h-full min-h-[360px] flex-col items-center justify-center text-slate-500">
                <RefreshCw className="mb-3 h-8 w-8 animate-spin text-indigo-600" />
                <p className="text-sm font-medium">
                  正在对比历史 CRM 记录并执行多级原文引证校验...
                </p>
              </div>
            )}

            {proposal && (
              <>
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5">
                  <div className="text-xs font-semibold text-slate-500">
                    本次会议核心纪要：
                  </div>
                  <p className="mt-1 text-sm text-slate-800">
                    {proposal.meeting_summary}
                  </p>
                </div>

                {proposal.changes.length === 0 ? (
                  <div className="rounded-lg border border-emerald-200 bg-emerald-50/60 p-6 text-center">
                    <CheckCircle2 className="mx-auto mb-2 h-8 w-8 text-emerald-600" />
                    <h3 className="text-sm font-semibold text-emerald-900">
                      未检测到需要变更的 CRM 字段
                    </h3>
                    <p className="mt-1 text-xs text-emerald-700">
                      本次对话无实质商机进展（或与现有 CRM 记录一致），系统已自动抑制无效更新，防止幻觉污染数据。
                    </p>
                  </div>
                ) : (
                  proposal.changes.map((change) => {
                    const isSelected =
                      decisions[change.field_name]?.approved ?? false;
                    const editedVal =
                      decisions[change.field_name]?.editedValue ??
                      change.proposed_value;
                    const isModifiedByUser =
                      editedVal.trim() !== change.proposed_value.trim();
                    const isActive = activeField === change.field_name;
                    const isLocked = proposal.status !== "PENDING";

                    return (
                      <div
                        key={change.field_name}
                        onClick={() => setActiveField(change.field_name)}
                        className={`cursor-pointer rounded-xl border p-4 transition-all ${
                          isActive
                            ? "border-indigo-500 ring-2 ring-indigo-500/20 bg-white"
                            : "border-slate-200 bg-white hover:border-slate-300"
                        } ${!isSelected ? "opacity-75 bg-slate-50/60" : ""}`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-bold text-slate-900">
                              {FIELD_LABELS[change.field_name]}
                            </span>

                            {change.source_type === "EXPLICIT" ? (
                              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-semibold text-emerald-800">
                                <Check className="h-3 w-3" />
                                明确提及 (置信度{" "}
                                {Math.round(change.confidence * 100)}%)
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-semibold text-amber-800">
                                <AlertTriangle className="h-3 w-3" />
                                AI 推断 · 需确认 (置信度{" "}
                                {Math.round(change.confidence * 100)}%)
                              </span>
                            )}

                            {isModifiedByUser && (
                              <span className="rounded-full bg-indigo-100 px-2 py-0.5 text-[11px] font-semibold text-indigo-700">
                                已人工微调
                              </span>
                            )}
                          </div>

                          <label
                            onClick={(e) => e.stopPropagation()}
                            className="flex items-center gap-2 select-none"
                          >
                            <input
                              type="checkbox"
                              disabled={isLocked}
                              checked={isSelected}
                              onChange={(e) =>
                                setDecisions((prev) => ({
                                  ...prev,
                                  [change.field_name]: {
                                    ...prev[change.field_name],
                                    approved: e.target.checked,
                                  },
                                }))
                              }
                              className="h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                            />
                            <span className="text-xs font-semibold text-slate-700">
                              {isSelected ? "采纳此变更" : "忽略"}
                            </span>
                          </label>
                        </div>

                        {change.verification_warning && (
                          <div className="mt-2.5 rounded-md border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-medium text-rose-700">
                            {change.verification_warning}
                          </div>
                        )}

                        <div className="mt-3 grid grid-cols-1 items-center gap-2 rounded-lg bg-slate-50 p-3 sm:grid-cols-11">
                          <div className="sm:col-span-5">
                            <div className="text-[11px] font-medium text-slate-400">
                              CRM 当前旧值
                            </div>
                            <div className="mt-0.5 text-xs text-slate-500 line-through">
                              {change.old_value || "（空）"}
                            </div>
                          </div>

                          <div className="flex justify-center sm:col-span-1">
                            <ArrowRight className="h-4 w-4 text-slate-400" />
                          </div>

                          <div
                            className="sm:col-span-5"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <div className="flex items-center justify-between text-[11px] font-medium text-indigo-600">
                              <span>建议新值（支持直接修改）</span>
                              <Edit3 className="h-3 w-3" />
                            </div>
                            {change.field_name === "deal_stage" ? (
                              <select
                                disabled={isLocked}
                                value={editedVal}
                                onChange={(e) =>
                                  setDecisions((prev) => ({
                                    ...prev,
                                    [change.field_name]: {
                                      approved: true,
                                      editedValue: e.target.value,
                                    },
                                  }))
                                }
                                className="mt-1 w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-900 focus:border-indigo-500 focus:outline-none"
                              >
                                {DEAL_STAGES.map((st) => (
                                  <option key={st.value} value={st.value}>
                                    {st.label}
                                  </option>
                                ))}
                              </select>
                            ) : (
                              <input
                                type="text"
                                disabled={isLocked}
                                value={editedVal}
                                onChange={(e) =>
                                  setDecisions((prev) => ({
                                    ...prev,
                                    [change.field_name]: {
                                      approved: true,
                                      editedValue: e.target.value,
                                    },
                                  }))
                                }
                                className="mt-1 w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-900 focus:border-indigo-500 focus:outline-none"
                              />
                            )}
                          </div>
                        </div>

                        <div className="mt-3 space-y-1.5 text-xs">
                          <div className="flex items-start gap-1.5 text-slate-600">
                            <Quote className="mt-0.5 h-3.5 w-3.5 shrink-0 text-indigo-500" />
                            <span className="italic text-slate-700">
                              “{change.evidence_quote}”
                            </span>
                            <span className="ml-auto inline-flex shrink-0 items-center text-[11px] font-medium text-indigo-600">
                              定位原文 <ChevronRight className="h-3 w-3" />
                            </span>
                          </div>
                          <div className="rounded bg-slate-100/80 px-2.5 py-1.5 text-slate-600">
                            <span className="font-semibold text-slate-700">
                              归因说明：
                            </span>
                            {change.reasoning}
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
              </>
            )}
          </div>

          {proposal && proposal.changes.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-slate-50 px-5 py-3.5 rounded-b-xl">
              <div className="text-xs text-slate-600">
                已选中{" "}
                <span className="font-bold text-indigo-700">
                  {selectionStats.approved}
                </span>{" "}
                / {selectionStats.total} 项变更
                {selectionStats.inferredApproved > 0 && (
                  <span className="ml-1.5 text-amber-700">
                    （含 {selectionStats.inferredApproved} 项 AI 推断）
                  </span>
                )}
              </div>

              {proposal.status === "PENDING" ? (
                <button
                  onClick={handleConfirmProposal}
                  disabled={isConfirming}
                  className="flex items-center gap-2 rounded-lg bg-emerald-600 px-5 py-2 text-sm font-semibold text-white shadow-xs transition hover:bg-emerald-700 disabled:opacity-60"
                >
                  {isConfirming ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      正在落库...
                    </>
                  ) : (
                    <>
                      <ShieldCheck className="h-4 w-4" />
                      确认并写入正式 CRM
                    </>
                  )}
                </button>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700">
                  <CheckCircle2 className="h-4 w-4" />
                  该提案已完成审核并写入审计日志
                </span>
              )}
            </div>
          )}
        </section>
      </main>

      {/* 审计日志弹窗 Modal */}
      {showAuditModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
          <div className="flex max-h-[80vh] w-full max-w-4xl flex-col rounded-xl bg-white shadow-xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
              <div className="flex items-center gap-2">
                <History className="h-4 w-4 text-indigo-600" />
                <h3 className="text-sm font-bold text-slate-900">
                  CRM 变更审计日志（AI 建议 vs 人工最终决策）
                </h3>
              </div>
              <button
                onClick={() => setShowAuditModal(false)}
                className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5">
              {auditLogs.length === 0 ? (
                <p className="py-10 text-center text-sm text-slate-400">
                  当前客户暂无审计记录，请先生成并确认一条提案。
                </p>
              ) : (
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500">
                      <th className="pb-2 font-semibold">字段</th>
                      <th className="pb-2 font-semibold">来源类型</th>
                      <th className="pb-2 font-semibold">AI 建议值</th>
                      <th className="pb-2 font-semibold">人工最终确认值</th>
                      <th className="pb-2 font-semibold">决策动作</th>
                      <th className="pb-2 font-semibold">时间</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {auditLogs.map((log) => (
                      <tr key={log.id} className="hover:bg-slate-50">
                        <td className="py-2.5 font-semibold text-slate-800">
                          {log.field_name}
                        </td>
                        <td className="py-2.5">
                          <span
                            className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${
                              log.source_type === "EXPLICIT"
                                ? "bg-emerald-100 text-emerald-800"
                                : "bg-amber-100 text-amber-800"
                            }`}
                          >
                            {log.source_type}
                          </span>
                        </td>
                        <td className="py-2.5 text-slate-600">
                          {log.ai_suggested_value}
                        </td>
                        <td className="py-2.5 font-medium text-slate-900">
                          {log.final_confirmed_value || "—（已拒绝）"}
                        </td>
                        <td className="py-2.5">
                          <span
                            className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                              log.action === "ACCEPTED_AS_IS"
                                ? "bg-emerald-50 text-emerald-700"
                                : log.action === "MODIFIED_BY_USER"
                                ? "bg-indigo-50 text-indigo-700"
                                : "bg-slate-100 text-slate-600"
                            }`}
                          >
                            {log.action}
                          </span>
                        </td>
                        <td className="py-2.5 text-slate-400">
                          {new Date(log.confirmed_at).toLocaleTimeString()}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}