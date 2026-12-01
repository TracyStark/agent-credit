"""English figures for the final presentation, drawn from one evaluation run."""

import matplotlib
matplotlib.use("Agg")
from matplotlib import pyplot as plt
from matplotlib.lines import Line2D
from matplotlib.patches import FancyBboxPatch, Patch

NAVY = "#07365B"
TEAL = "#087F78"
SLATE = "#637B90"
RED = "#A43A2D"
GOLD = "#AD7418"
GRID = "#DCE5EB"


def canvas(title, subtitle):
    fig = plt.figure(figsize=(12, 6.75), facecolor="white")
    fig.text(.065, .91, title, size=25, weight="bold", color=NAVY)
    fig.text(.065, .853, subtitle, size=13, color=SLATE)
    return fig


def save(fig, directory, name, note):
    fig.text(.065, .048, note, size=10.7, color=SLATE)
    fig.savefig(directory / name, dpi=160, facecolor="white")
    plt.close(fig)


def credit_chart(data, directory, individual_only):
    cases = [data[key] for key in ("Over limit AB", "Exact fit AB", "Three agents ABC")]
    cap = int(float(cases[0]["account"]["creditLimit"]))
    fig = canvas("Shared credit caps total reservations",
                 "Same requests and agent limits in both runs. Amounts in mUSD.")
    ax = fig.add_axes([.24, .16, .70, .57])
    for y, row in zip([2, 1, 0], cases):
        _, baseline = individual_only(row)
        for offset, value, colour in [(.16, int(baseline), SLATE),
                                      (-.16, int(float(row["account"]["totalReserved"])), TEAL)]:
            ax.barh(y + offset, value, height=.24, color=colour, zorder=2)
            ax.text(value + 12, y + offset, f"{value:,}", va="center", fontsize=14,
                    weight="bold", color=RED if value > cap else NAVY)
    ax.axvline(cap, color=GOLD, linestyle="--", linewidth=1.7, zorder=3)
    ax.set(xlim=(0, 1140), ylim=(-.52, 2.55), xticks=[0, 200, 400, 600, 800, 1000])
    ax.set_yticks([2, 1, 0], ["A 500  +  B 500", "A 500  +  B 300", "A, B, C × 300"])
    ax.tick_params(length=0, labelcolor=NAVY, labelsize=13, pad=8)
    ax.spines[:].set_visible(False)
    ax.grid(axis="x", color=GRID, linewidth=.7, zorder=0)
    fig.legend(handles=[Patch(color=SLATE, label="Individual limits · Python"),
                        Patch(color=TEAL, label="Shared limit · contract"),
                        Line2D([0], [0], color=GOLD, linestyle="--", label=f"Credit limit {cap}")],
               loc="center left", bbox_to_anchor=(.06, .77), ncol=3, frameon=False, fontsize=12)
    save(fig, directory, "credit-limits.png",
         "Local Ganache measurements after reservation. Merchant payment occurs at settlement.")


def execution_chart(data, directory):
    fig = canvas("Observed order of concurrent requests",
                 "Each row is a separate local-chain run. Receipts determine the order shown.")
    cases = [
        ("Two agents", "500 mUSD each", "Concurrent submissions"),
        ("Three agents", "300 mUSD each", "Three concurrent submissions"),
        ("Withdrawal + purchase", "200 mUSD requested", "Concurrent revocation and purchase"),
    ]
    for j, x in enumerate([.34, .515, .69], 1):
        fig.text(x, .745, f"Executed {['first', 'second', 'third'][j-1]}", color=SLATE, size=12)
    fig.text(.855, .745, "Final ledger", color=SLATE, size=12)
    for y, (label, detail, key) in zip([.635, .45, .265], cases):
        row = data[key]
        fig.text(.065, y, label, size=15, weight="bold", color=NAVY)
        fig.text(.065, y-.044, detail, size=12, color=SLATE)
        for i, tx in enumerate(row["receipts"]):
            x = .322 + i*.175
            name = tx.get("action") or "Agent " + tx["agent"][-1]
            success = tx["accepted"]
            color = TEAL if success else RED
            fig.add_artist(FancyBboxPatch((x, y-.05), .151, .108,
                           boxstyle="round,pad=.004,rounding_size=.008",
                           transform=fig.transFigure, facecolor="#E7F4F1" if success else "#F9ECE9",
                           edgecolor="none", zorder=0))
            fig.text(x+.013, y+.016, name, size=13, weight="bold", color=NAVY)
            fig.text(x+.013, y-.027, "Confirmed" if success else "Rejected", size=12, color=color)
        if key == "Concurrent revocation and purchase":
            value, metric = row["merchant"], "paid"
        else:
            value, metric = row["account"]["totalReserved"], "reserved"
        fig.text(.855, y+.006, f"{float(value):g}", size=21, weight="bold", color=NAVY)
        fig.text(.855, y-.042, metric, size=12, color=SLATE)
    save(fig, directory, "concurrent-orders.png",
         "Order can change on the next run. Reserved and paid amounts are shown in mUSD.")


def ledger_chart(data, directory):
    fig = canvas("What the merchant received and the human owed",
                 "Balances in mUSD, read after the event named in each row.")
    entries = [
        ("Same 100 invoice retried", "Repeat request and settlement"),
        ("Revoke before 200 request", "Revoke then reserve"),
        ("Reserve 200, revoke, then pay", "Reserve then revoke"),
        ("Revoke after paying 200", "Paid invoice after revocation"),
        ("Human repays that invoice", "Human repays revoked agent invoice"),
    ]
    ax = fig.add_axes([.33, .16, .60, .57])
    for y, (_, key) in enumerate(reversed(entries)):
        row = data[key]
        for offset, value, colour in [(.17, row["merchant"], TEAL),
                                      (-.17, row["account"]["totalDebt"], NAVY)]:
            value = float(value)
            ax.barh(y+offset, value, height=.24, color=colour)
            ax.text(value+4, y+offset, f"{value:g}", va="center", size=12, color=colour, weight="bold")
    ax.set(xlim=(0, 230), ylim=(-.53, 4.6), xticks=[0, 50, 100, 150, 200])
    ax.set_yticks(list(reversed(range(5))), [label for label, _ in entries])
    ax.spines[:].set_visible(False)
    ax.set_axisbelow(True)
    ax.grid(axis="x", color=GRID, linewidth=.7)
    ax.tick_params(length=0, labelcolor=NAVY, labelsize=13, pad=8)
    fig.legend(handles=[Patch(color=TEAL, label="Merchant received"),
                        Patch(color=NAVY, label="Human debt outstanding")],
               loc="center left", bbox_to_anchor=(.06, .77), ncol=2, frameon=False, fontsize=12)
    save(fig, directory, "payment-ledger.png",
         "The last two rows track the same invoice from Agent A. Its permission stayed revoked after repayment.")


def make_figures(rows, directory, individual_only):
    data = {r["scenario"]: r for r in rows}
    credit_chart(data, directory, individual_only)
    execution_chart(data, directory)
    ledger_chart(data, directory)
