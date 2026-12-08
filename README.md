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
- `test/credit.test.mjs`、`test/evaluation.test.mjs`：共享额度、账本和并发验证。
- `test/extensions.test.mjs`：三项扩展的链上和 API 实验。

## 本地 API

`GET /api/state` 返回角色余额、账户状态、请求、事件、核对结果。`POST /api/action` 接收 JSON，需同源 Origin。

动作：`deposit`、`fund`、`issue`（amount）；`authorize`、`authorize-signed`（agent, sublimit, perPayment, 可选 lifetime 秒）；`daily-limit`（agent, limit，0 表示关闭）；`merchant`（allowed）；`revoke`（agent）；`reserve`（agent, amount, 可选 requestId）；`settle`、`cancel`、`expire`（id）；`repay`（id, amount）；`withdraw`；`reset`。

## 三项扩展与实验

这三个机制在本地 Ganache 上运行。各项目提供设计参考，资金由测试代币和本地 Bank 账户提供。

- **Safe 周期额度**。Human 可以为每名 Agent 加一层 UTC 日额度。成功预留在当日计入额度，结算时不会再次计入。取消释放共享预留，日用量继续计到 UTC 午夜。测试用 300 mUSD 日额度，先接受 200，再拒绝 150。取消原预留后当日仍拒绝 150，跨日后接受 150。[Safe 文档](https://docs.safe.global/home/ai-agent-quickstarts/agent-with-spending-limit)
- **Aave 签名委托**。Human 的 EIP-712 签名绑定链、合约、Agent、子额度、单笔上限、授权有效期、nonce 和签名截止。第三方可提交签名。直接配置、成功提交或撤销都会推进该 Agent 的 nonce。测试覆盖有效授权、重放、修改条款，以及撤销前签发但尚未使用的授权。网页的「签名并由第三方提交」使用两个独立的本地测试账户。[Aave 文档](https://aave.com/docs/aave-v3/guides/credit-delegation)
- **Stripe 幂等重试**。`reserve` 接受 `Idempotency-Key` 或 JSON `requestId`。成功后，原编号与账单参数绑定。匹配的重试返回原账单与 `operation.replayed: true`。编号相同但参数有变时返回 HTTP 409。网页当前会话在结果未确认时保留原编号，并提供重试按钮。API 实验丢弃第一次响应再重试，链上仍只产生一个预留事件和一个付款事件。[Stripe 文档](https://docs.stripe.com/api/idempotent_requests)

运行 `npm run evaluate` 会执行全量测试并生成 [三项扩展实测记录](experiments/extensions.json)。

## 当前研究与后续方向

选定方向：多 Agent 共享信用。关注共享/个人额度、重复请求、债务归属、消费与撤销的竞争，以及不同交易执行顺序。测试覆盖两名或三名 Agent 同时申请、Human 撤销与 Agent 申请并发提交，以及相同输入下指定不同执行顺序的对照实验。


A：对照仅检查单 Agent 额度的基线，研究共享预留、并发与撤销后的债务归属。在安装 Python 3 与项目依赖后运行 `npm run evaluate`。该命令执行全部合约测试，并将相同请求送入 Python 个人额度对照，生成[实测结果](experiments/results.md)。表中区分独立恢复初始状态后的指定顺序实验和真正的并发提交。

B：加入固定汇率的第二种测试资产、统一记账和还款。当前合约仅支持一种资产；将来需要按计价单位重构额度和资产账本，不能只在 UI 增加币种选项。

暂不包含：动态 LTV、信用评分、真实 BTC/跨链、利息、违约清算、Bank 流动性提取、外部支付协议、真实付费 API、持久化链、生产密钥管理。接入 x402 时需增加链外付款预留、核验和恢复机制，不能直接沿用本版本的安全取消假设。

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

### 终期答辩后的并发与 gas 实验

运行 `node experiments/post-defense-gas.mjs`。脚本在独立的 Ganache 内存链执行 5 种工作负载 × 3 种提交策略 × 3 次轮换，每批 3 个请求。两种批量策略在全部提交后一次出块。协调策略逐笔在最新确认状态预检，获准后提交并确认。脚本核对每位发送者余额差、回执费用和最终账本，成功后覆盖 `experiments/post-defense-receipts.json`。固定交易价格为 2 gwei，单笔 gas limit 为 500,000。重复运行的测试地址、哈希和 calldata 中的零字节可能变化，精确 gas 以该次回执为准。
