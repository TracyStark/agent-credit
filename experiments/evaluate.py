"""Run the repository tests, compare identical reservation requests, and export results."""

import argparse
import json
import os
import subprocess
import tempfile
from decimal import Decimal
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def amount(value):
    return Decimal(str(value))


def display(value):
    return format(amount(value).normalize(), "f")


def individual_only(row):
    """Same eligible agents, merchant, single-payment caps and bank liquidity.
    Only the shared account limit is omitted. These fixtures start with zero exposure.
    """
    agents = {a["name"]: a for a in row["agents"]}
    used = dict.fromkeys(agents, Decimal(0))
    total = Decimal(0)
    decisions = []
    for tx in row["receipts"]:
        agent = agents[tx["agent"]]
        value = amount(tx["amount"])
        approved = (
            0 < value <= amount(agent["perPayment"])
            and used[agent["name"]] + value <= amount(agent["sublimit"])
            and total + value <= amount(row["account"]["liquidity"])
        )
        if approved:
            used[agent["name"]] += value
            total += value
        decisions.append(approved)
    return decisions, total


def marks(decisions):
    return " / ".join("批准" if approved else "拒绝" for approved in decisions)


def render(rows):
    by_name = {row["scenario"]: row for row in rows}
    if len(rows) != len(by_name) or any(not all(r["checks"].values()) for r in rows):
        raise ValueError("Duplicate scenario or failed ledger check")
    compared = [r for r in rows if r.get("comparison")]
    if len(compared) != 10:
        raise ValueError("Incomplete reservation comparison")

    lines = [
        "# 多 Agent 共享额度实验结果", "",
        "本地 Ganache，金额单位为 mUSD。每个场景从相同初始账本开始：抵押 1,000，总额度 800，银行资金 2,000，每个 Agent 的额度 600，单笔上限 500。", "",
        "## 相同请求下的额度对照", "",
        "每行按列出的顺序提交并等待交易回执。Python 对照只去掉共享额度检查。合约结果来自交易回执与链上账本。本表在预留后读取，商户收款与 Human 欠款均为 0。", "",
        "| 请求顺序 | 对照决策 | 对照总预留 | 对照超额 | 合约决策 | 合约总预留 | 合约超额 |",
        "|---|---|---:|---:|---|---:|---:|",
    ]
    for row in compared:
        receipts = row["receipts"]
        order = " → ".join(f"{t['agent'][-1]} {t['amount']}" for t in receipts)
        decisions, baseline = individual_only(row)
        account = row["account"]
        limit = amount(account["creditLimit"])
        reserved = amount(account["totalReserved"])
        on_chain = [t["accepted"] for t in receipts]
        if amount(row["merchant"]) or amount(account["totalDebt"]):
            raise ValueError("Unexpected cash or debt in a reservation-only case")
        lines.append(f"| {order} | {marks(decisions)} | {display(baseline)} | "
                     f"{display(max(0, baseline-limit))} | {marks(on_chain)} | "
                     f"{display(reserved)} | {display(max(0, reserved-limit))} |")

    concurrent = by_name["Concurrent submissions"]
    ordered = concurrent["receipts"]
    trace = " → ".join(f"{t['agent'][-1]}（区块 {t['block']}，交易索引 {t['index']}）" for t in ordered)
    lines.extend(["", "## 并发提交", "",
                  f"A、B 同时各提交 500，按回执排序为 {trace}。结果为{marks(t['accepted'] for t in ordered)}，"
                  f"最终预留 {display(concurrent['account']['totalReserved'])}。这是本次运行的实际排序。", "",
                  "## 撤销、重复请求与还款", "",
                  "| 输入及读取时点 | 预留 | 商户累计收款 | Human 剩余欠款 | 归因于 A 的欠款 | A 的权限 |",
                  "|---|---:|---:|---:|---:|---|"])
    extra_traces = []
    for key, title in [("Three concurrent submissions", "三名 Agent 同时各申请 300"),
                       ("Concurrent revocation and purchase", "撤销与申请 200 并发提交")]:
        row = by_name[key]
        trace = " → ".join(
            f"{tx.get('action') or tx['agent'][-1]}（区块 {tx['block']}，索引 {tx['index']}，"
            f"{'成功' if tx['accepted'] else '拒绝'}）" for tx in row["receipts"]
        )
        extra_traces.append(f"- {title}：{trace}。最终预留 {display(row['account']['totalReserved'])}，"
                            f"商户收款 {display(row['merchant'])}，Human 欠款 {display(row['account']['totalDebt'])}。")
    pos = lines.index("## 撤销、重复请求与还款")
    lines[pos:pos] = [*extra_traces, ""]
    for key, label in [
        ("Reserve then revoke", "A 先预留 200，Human 撤销，Bank 结算旧账单"),
        ("Revoke then reserve", "Human 先撤销，A 再申请 200"),
        ("Repeat request and settlement", "100 的同一账单重复申请、重复结算"),
        ("Paid invoice after revocation", "Bank 已付 200，Human 撤销 A，新申请被拒"),
        ("Human repays revoked agent invoice", "同一笔已付账单由 Human 还清 200"),
    ]:
        row = by_name[key]
        a = next(a for a in row["agents"] if a["name"] == "agentA")
        values = [row["account"]["totalReserved"], row["merchant"], row["account"]["totalDebt"], a["debt"]]
        lines.append("| " + " | ".join([label, *map(display, values), "有效" if a["active"] else "已撤销"]) + " |")
    lines.extend(["", "两种撤销顺序采用独立的相同初始状态，按交易确认顺序执行。重复与还款的数据取自仓库原有测试。", ""])
    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--figures", action="store_true", help="also generate three PNG charts (requires matplotlib)")
    args = parser.parse_args()
    if args.figures:
        from plot_results import make_figures
    output = ROOT / "experiments" / "results.md"
    with tempfile.TemporaryDirectory(dir=output.parent) as directory:
        evidence = Path(directory) / "states.jsonl"
        extensions = Path(directory) / "extensions.json"
        subprocess.run(["npm", "test"], cwd=ROOT, check=True,
                       env={**os.environ, "CREDIT_EVIDENCE": str(evidence),
                            "CREDIT_EXTENSION_EVIDENCE": str(extensions)})
        rows = [json.loads(line) for line in evidence.read_text().splitlines()]
        if set(json.loads(extensions.read_text())) != {"safe", "aave", "stripe"}:
            raise ValueError("Incomplete extension evidence")
        report = Path(directory) / "results.md"
        report.write_text(render(rows), encoding="utf-8")
        evidence_copy = Path(directory) / "evidence.json"
        evidence_copy.write_text(json.dumps(rows, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        if args.figures:
            make_figures(rows, Path(directory), individual_only)
            for figure in Path(directory).glob("*.png"):
                figure.replace(output.parent / figure.name)
        evidence_copy.replace(output.parent / evidence_copy.name)
        extensions.replace(output.parent / extensions.name)
        report.replace(output)
    print(f"Saved {output.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
