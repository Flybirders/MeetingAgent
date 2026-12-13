import json
import urllib.request

API_BASE = "http://localhost:8000/api"


def http_get(path: str):
    with urllib.request.urlopen(f"{API_BASE}{path}") as resp:
        return json.loads(resp.read().decode("utf-8"))


def http_post(path: str, payload: dict):
    req = urllib.request.Request(
        f"{API_BASE}{path}",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req) as resp:
        return json.loads(resp.read().decode("utf-8"))


def run_eval():
    accounts = {a["company_name"]: a["id"] for a in http_get("/accounts")}
    with open("../eval_test_cases.json", "r", encoding="utf-8") as f:
        cases = json.load(f)

    passed = 0
    print("=" * 60)
    print("开始执行 SalesSync AI Agent 自动化评测...")
    print("=" * 60)

    for case in cases:
        acc_id = accounts[case["target_company"]]
        res = http_post(
            "/proposals/generate",
            {"account_id": acc_id, "transcript_text": case["transcript"]},
        )
        changes = res["changes"]
        extracted_fields = [c["field_name"] for c in changes]

        has_changes_ok = (len(changes) > 0) == case["expected_has_changes"]
        fields_ok = all(f in extracted_fields for f in case["must_include_fields"])
        case_pass = has_changes_ok and fields_ok

        if case_pass:
            passed += 1

        status_icon = "✅ PASS" if case_pass else "❌ FAIL"
        print(f"\n[{status_icon}] {case['case_name']}")
        print(f"  摘要: {res['meeting_summary']}")
        print(f"  提取字段: {extracted_fields} (期望包含: {case['must_include_fields']})")
        for c in changes:
            print(
                f"    - {c['field_name']}: [{c['source_type']}] -> {c['proposed_value']} (置信度: {c['confidence']})"
            )

    print("\n" + "=" * 60)
    print(f"评测完成：通过 {passed} / {len(cases)} 项测试用例")
    print("=" * 60)


if __name__ == "__main__":
    run_eval()