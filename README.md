# Agent Credit Lab

Human—Bank—Agent 的可运行本地研究框架。真实 Solidity 合约部署在进程内 Ganache EVM，前端通过本地服务调用不同角色的测试签名账户。不是纯前端数字模拟，也尚未部署公共测试网。

## 启动

建议使用 Node.js 22 与 npm（`.nvmrc` 固定主版本）。依赖已锁定在 package-lock.json。

```sh
cd agent-credit
npm ci
npm start
```

打开 http://127.0.0.1:4173 。已安装依赖时只需 `npm start`。可用 `PORT=4174 npm start` 更换端口。每次启动或点击重置都会创建全新的内存链；页面刷新保留运行中的链。重要实验完成后用「导出完整记录」保存 JSON。

```sh
npm run compile  # 编译合约并生成 artifacts
npm test         # 合约权限、资金、并发、撤销、过期与重放测试
npm run demo     # 独立脚本跑完整场景，不改变网页上的链
```

## 五分钟演示

主界面以 Human 左下、Bank 顶部、Agent 右下的三角站位展示合约事件，绿色光点表示资金，蓝色光点表示额度或权限；同一付款／还款交易可同时呈现两种光点。下方可输入「A 消费 20」「Bank 付款」「A 还款 20」「撤销 A」「抵押 1000」「注资 2000」「授信 800」，先预览解析结果再执行。文字输入使用固定规则而非 LLM；不支持的或多条指令会拒绝。原三列时序图在折叠历史区域保留。绿色实线表示实际资金，蓝色虚线表示额度／权限，灰线表示配置请求。Bank 向外部商户支付用 Bank 生命线上的回环表示，并明确标注商户，不误画为转钱给 Agent。点击箭头查看解释，使用「回放流转」重播历史箭头；顶部数字始终显示当前状态，不是历史余额。新交易会自动添加箭头；拒绝分支在当前页面以红色显示，刷新后仍可在操作记录中查阅拒绝原因。

图下的快捷操作可选择 Agent、填写金额，依次申请消费、Bank 付款、Human 还款或撤销。付款与还款默认处理所选 Agent 最早一笔待处理请求，具体账单操作仍在下方保留。详细抵押、注资与授权配置在折叠区。窄屏可横向滑动时序图。

1. 点击「准备示例账户」：Human 抵押 1,000 mUSD；Bank 提供独立的 2,000 mUSD 付款资金；总信用 800。两个 Agent 子额度各 600，单笔 500，有效期 24 小时。
2. Agent A 申请 500：预留变成 500，剩余可用额度 300，商户尚未收到钱。
3. Agent B 再申请 500：因为共享额度不足被拒绝，即使 B 自己的上限为 600。
4. 在请求表点击「Bank 付款」：商户收到 500，Bank 资金减少 500，A 的预留转成债务 500，Human 抵押仍为 1,000。
5. 撤销 A；再次申请消费会被拒绝，原债务保留。
6. Human 对这张账单还款 500：债务清零，可用额度恢复 800，A 仍然是已撤销。
7. B 申请 100，使用「失败 / 取消」释放预留；没有钱转给商户，也没有产生债务。
8. 没有债务和预留后，Human 可关闭账户并取回全部抵押。导出记录可查看区块、交易哈希和合约事件。

## 账户、资金与权限

- Human、Bank 初始各持有 10,000 mUSD；其他账户初始为零。mUSD 仅为无价值测试代币。
- Human 的抵押与 Bank 的流动性保存在同一合约地址，但分别记账；付款只能减少 Bank 流动性。固定供给标准 ERC-20 是唯一受支持的资产，不支持转账扣费或 rebasing 代币。
- Human 授权和撤销 Agent、设置商户白名单、存抵押和还款；Bank 注资、授信、完成付款。Agent 只能以自己的签名地址申请预留。
- 每个 Agent 的上限不是独占配额，两个 600 竞争同一个总额 800。总额检查与预留更新在同一 EVM 交易中完成。
- 每个请求 ID 只可使用一次，金额采用 6 位小数的整数单位。债务属于 Human 账户，同时按 Agent 和请求分别归属。
- 前端允许切换和操作所有模拟角色，服务器代签仅为本地教学用途；不是生产身份认证，也未接入外部钱包或 LLM。

## 不变量

```text
totalDebt + totalReserved <= creditLimit
agent.debt + agent.reserved <= agent.sublimit
creditLimit <= collateral * 80%
totalReserved <= Bank liquidity
token.balanceOf(creditContract) == collateral + Bank liquidity
sum(invoice outstanding) == sum(agent debt) == totalDebt
sum(reserved invoices) == sum(agent reserved) == totalReserved
```

最后两项由测试与界面独立汇总核对；强制转入的额外代币会使严格余额等式报警，本原型不提供额外转账回收功能。资金守恒测试还检查全部角色与合约持有量之和始终为 20,000 mUSD。

## 支付状态

```text
None → Reserved → Paid（可部分或全部偿还，原消费记录保留）
                → Cancelled
                → Expired
```

- `reserve`：认证 Agent、白名单、有效期、单笔限制、子额度、共享额度与付款流动性检查。
- `settle`：仅 Bank 执行，转账和债务入账在同一交易中原子完成；失败则整体回滚。状态不是 Reserved 时不能再次付款。
- `cancel`：Human 或 Bank 取消尚未付款的请求；本版本没有链外支付签名，因此取消后不可能通过旧授权在链外付款。
- `expire`：到达请求截止时间后任何账户均可释放预留；到期不会自动执行链上清理交易。
- 撤销/Agent 到期阻止新的消费授权。原有预留可在自己的截止时间前付款，或由 Human/Bank 取消。商户移出白名单会阻止尚未结算的付款。
- `repay`：Human 按具体请求偿还债务；不会自动恢复 Agent 权限。
- 关闭账户要求债务与预留均为零，清零总额度并返还全部抵押。此操作不删除 Agent 历史授权；如果以后重新抵押并授信，仍有效且未撤销的授权可继续使用，应按需要先撤销。

## 代码入口

- `contracts/AgentCredit.sol`：合并后的抵押、额度、预留、付款与债务核心；减少第一版跨合约状态复杂度。
- `contracts/MockUSD.sol`：固定供给测试代币。
- `src/chain.mjs`：本地链启动、部署与独立账本核对。
- `src/server.mjs`：仅监听 loopback 的 API；校验 Host 和 POST Origin。操作队列用于界面一致性；链上并发正确性由直接并发合约交易测试，不依赖此队列。
- `public/`：中文操作界面，无外部 CDN 或前端依赖。
- `test/credit.test.mjs`：可复现合约测试。

## 本地 API

`GET /api/state` 返回角色余额、账户状态、请求、事件、核对结果。`POST /api/action` 接收 JSON，需同源 Origin。

动作：`deposit`、`fund`、`issue`（amount）；`authorize`（agent, sublimit, perPayment, 可选 lifetime 秒）；`merchant`（allowed）；`revoke`（agent）；`reserve`（agent, amount, 可选 requestId）；`settle`、`cancel`、`expire`（id）；`repay`（id, amount）；`withdraw`；`reset`。

## 当前研究与后续方向

选定方向：多 Agent 共享信用。关注共享/个人额度、重复请求、债务归属、消费与撤销的竞争，以及不同交易执行顺序。测试覆盖两名或三名 Agent 同时申请、Human 撤销与 Agent 申请并发提交，以及相同输入下指定不同执行顺序的对照实验。


A：对照仅检查单 Agent 额度的基线，研究共享预留、并发与撤销后的债务归属。在安装 Python 3 与项目依赖后运行 `npm run evaluate`。该命令执行全部合约测试，并将相同请求送入 Python 个人额度对照，生成[实测结果](experiments/results.md)。表中区分独立恢复初始状态后的指定顺序实验和真正的并发提交。

B：加入固定汇率的第二种测试资产、统一记账和还款。当前合约仅支持一种资产；将来需要按计价单位重构额度和资产账本，不能只在 UI 增加币种选项。

暂不包含动态 LTV、信用评分、真实 BTC/跨链、利息、违约清算、Bank 流动性提取、真实付费 API、持久化链和生产密钥管理。

### 实现成果

#### S1–S10 压力测试与 Gas

10 个模拟场景使用 3 种恢复策略各运行 3 轮，共 90 次。并发 Gas 实验另外记录了 120 笔预留交易。

| 优化项 | 实现与验证结果 | 复现 |
|---|---|---|
| **共享额度与并发防超支（S5）** | 两个 Agent 各申请 500，共享额度为 800，只有一笔能预留成功。 | `npm run stress` |
| **重复提交与并发重试（S4、S10）** | 同一订单顺序重复提交或 5 笔并发提交，都只预留一次、付款一次。 | `npm run stress` |
| **撤销与债务归属（S6）** | Agent 授权撤销后，新请求被拒。撤销前预留的付款仍可在截止时间前结算，债务归 Human。测试覆盖 Agent 级撤销。 | `npm run stress` |
| **回复丢失、付款超时、掉线恢复（S2、S3、S7）** | 按原订单 ID 查链找回 9 笔未确认订单，同时省下 9 笔会回滚的重试交易。 | `npm run stress` |
| **商户付款与交付核验（S1、S8、S9）** | 用链上结算记录、商户签名和数据哈希核验付款与交付，可识别数据截断或被修改、回执缺失或无效。 | `npm run stress` |
| **并发失败的 Gas 成本** | 固定 2 gwei 时，已打包且因共享额度不足而失败的交易平均消耗约 45,000 Gas，业务状态回滚，已用 Gas 仍扣费。成功率从 33% 升至 100% 时，计入失败开销后每笔成功分摊的 Gas 从约 269,000 降至 168,000。 | `npm run stress` |

压力测试运行后生成 `experiments/stress-report.md` 和 `experiments/stress-results.json`。以上结果来自本地 Ganache、单一模拟资产和模拟商户。交付异常会被标记为争议，任务级授权、真实商户接入和自动退款属于后续工作。

### x402 商户握手与订单知识证明

| 新增功能 | 实现与验证结果 |
|---|---|
| **x402 v2 商户握手** | 模拟商户返回 402 报价，Bank 完成 25 mUSD 代付后，商户回传结算记录和行情。同一订单并发重试返回同一笔结算。 |
| **Schnorr ZKP** | Agent 证明自己持有订单公钥对应的秘密。错误证明、跨订单凭证、篡改金额和过期报价均被拒绝。 |

运行 `npm run demo:x402`。演示会创建本地 Ganache、启动回环地址上的模拟商户，完成一次 25 mUSD 购买后退出。

1. Agent 为本次订单生成一对一次性密钥，用公钥请求行情。商户以 HTTP 402 和 `PAYMENT-REQUIRED` 返回报价。
2. Agent 检查链、合约、资产、收款方和可接受价格，再为该订单在信用合约上预留额度。
3. Agent 用订单私钥生成 BIP340 Schnorr 知识证明，在 `PAYMENT-SIGNATURE` 提交。证明绑定订单、资源地址、链、合约、币种、金额、收款方和报价期限。
4. 商户验证证明和链上预留，再由 Bank 调用合约结算。商户核对结算事件和代币转账，返回 HTTP 200、`PAYMENT-RESPONSE` 及模拟行情。同一有效报价内重试会返回原结算。

演示采用 [x402 v2 HTTP 传输](https://github.com/x402-foundation/x402/blob/main/specs/transports-v2/http.md) 和自定义 `agent-credit` 付款 scheme。对接端需要理解该 scheme，通用 `exact` 客户端和公共 facilitator 无法直接结算。本地服务包含受信任的 Bank 结算逻辑，配合模拟资产与进程内报价。报价内的重复请求允许重新获取同一份数据，链上最多结算一次。

[Schnorr 证明](https://bips.dev/340/)验证 Agent 知道订单公钥对应的秘密，验证方无需持有私钥。证明在商户服务内验证，链上金额与身份仍保持现有可见性。测试覆盖无预留、无效证明、串单、篡改金额、过期报价和并发重试。运行 `npm test` 时，本机需允许测试在回环地址监听临时端口。

## 设计来源

原始 Group_proposal 与教师反馈：固定参数；明确谁向商户付款、谁承担债务；共享信用不变量；撤销不抹除既有债务；独立资产与债务记录。根据中期反馈，当前选定多 Agent 共享信用为主要研究方向；多币种结算和信用评分作为未来工作，不声称比小钱包更省 gas。

## 仓库范围

本仓库只包含可运行原型、测试和开发说明。课程 PDF、个人作业、PPT 构建脚本、依赖目录和生成产物不纳入版本控制。

GitHub Actions 在 Node.js 22 上执行依赖安装、合约编译与测试。Ganache 在部分 Node.js 版本下会提示 µWS 原生模块不可用并回退到 JavaScript 实现；这不等同于测试失败，以最终测试结果为准。

### 期末汇报用图

使用装有 Matplotlib 的 Python 环境，在仓库目录运行 `npm run evaluate -- --figures`，可在同一次测试后刷新以下结果。纯表格复跑仍可使用 `npm run evaluate`。每次运行都会在 `experiments/evidence.json` 保存实测状态和并发场景交易回执摘要。重新生成图片时，以该次运行的排序为准。

- [总预留与 800 额度对照](experiments/credit-limits.png)
- [两人、三人及撤销与消费的并发执行顺序](experiments/concurrent-orders.png)
- [重复付款、撤销和还款的账本结果](experiments/payment-ledger.png)
