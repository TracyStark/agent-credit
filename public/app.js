let state, busy = false;
let flowRows = [], selectedFlow = -1, flowCount = 0, replayTimer, rejectedFlow;
let pendingCommand = null;
let pendingReservation = null;
const $ = selector => document.querySelector(selector);
const esc = value => String(value).replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
const fmt = value => Number(value).toLocaleString('zh-CN', { maximumFractionDigits: 6 });
const money = value => `${fmt(value)} mUSD`;
const short = value => `${value.slice(0, 8)}…${value.slice(-6)}`;
function message(text, error = false) { $('#message').textContent = text; $('#message').className = error ? 'error' : ''; }
function disable(value) { busy = value; document.querySelectorAll('button').forEach(b => b.disabled = value); if (!value && state) $('#setup').disabled = Number(state.account.collateral) > 0 || Number(state.account.liquidity) > 0; $('#command-execute').disabled = value || !pendingCommand; $('#retry-reservation').hidden = !pendingReservation; }
async function fetchState() { const r = await fetch('/api/state'); const data = await r.json(); if (!r.ok) throw new Error(data.error); state = data; render(); }
async function send(body) {
  stopReplay();
  const headers = { 'Content-Type': 'application/json' };
  if (body.action === 'reserve') headers['Idempotency-Key'] = body.requestId;
  const r = await fetch('/api/action', { method: 'POST', headers, body: JSON.stringify(body) });
  const data = await r.json(); if (!r.ok) throw Object.assign(new Error(data.error), { status: r.status });
  rejectedFlow = null; state = data; render(); return data;
}
async function perform(body) {
  if (busy) return;
  if (body.action === 'reserve') {
    if (pendingReservation && pendingReservation.requestId !== body.requestId) {
      message('请先用原编号确认上一笔申请，再发起新购买。', true);
      return;
    }
    pendingReservation = body;
  }
  disable(true); message('正在执行本地链上交易…');
  try {
    const result = await send(body);
    if (body.action === 'reserve' || body.action === 'reset') pendingReservation = null;
    message(result.operation?.replayed ? '已查到原账单，本次重试未新增预留。' : state.activity[0]?.message || '操作成功');
  } catch (e) {
    const uncertain = body.action === 'reserve' && (!e.status || e.status >= 500);
    if (!uncertain && body.action === 'reserve') pendingReservation = null;
    message(uncertain ? '尚未收到确认。请用原编号重试这笔申请。' : e.message, true);
    rejectedFlow = { body, reason:e.message }; try { await fetchState(); } catch {}
  }
  finally { disable(false); }
}
function render() {
  const a = state.account;
  for (const [id, key] of [['limit','creditLimit'],['available','available'],['reserved','totalReserved'],['debt','totalDebt']]) $(`#${id}`).innerHTML = `${fmt(a[key])}<small>mUSD</small>`;
  for (const [id, value] of [['human-balance',state.balances.human],['bank-balance',state.balances.bank],['collateral',a.collateral],['liquidity',a.liquidity]]) $(`#${id}`).textContent = money(value);
  $('#merchant-balance').textContent = `商户余额 ${money(state.balances.merchant)}`;
  const healthy = Object.values(state.invariants).every(Boolean);
  $('#health').textContent = healthy ? '核对通过' : '发现账本异常';
  $('#equation').textContent = `${fmt(a.totalDebt)} + ${fmt(a.totalReserved)} ≤ ${fmt(a.creditLimit)} mUSD`;
  $('#debt-meter').style.width = `${Number(a.creditLimit) ? Number(a.totalDebt)/Number(a.creditLimit)*100 : 0}%`;
  $('#reserve-meter').style.width = `${Number(a.creditLimit) ? Number(a.totalReserved)/Number(a.creditLimit)*100 : 0}%`;
  $('#agents').innerHTML = state.agents.map(agent => {
    const active = agent.active && !agent.expired;
    const status = !Number(agent.expiresAt) ? '未授权' : !agent.active ? '已撤销' : agent.expired ? '已过期' : '已授权';
    const daily = Number(agent.dailyLimit) > 0 ? `${fmt(agent.dailyUsed)} / ${fmt(agent.dailyLimit)}` : `${fmt(agent.dailyUsed)} / 无上限`;
    return `<div class="agent-unit"><div class="agent-head"><b>${agent.name === 'agentA' ? 'Agent A' : 'Agent B'}</b><span class="status ${active?'':'off'}">${status}</span><button class="secondary small" data-revoke="${agent.name}">撤销</button></div><p class="agent-detail">子额度 ${fmt(agent.sublimit)} · 单笔 ${fmt(agent.perPayment)}<br>债务 ${fmt(agent.debt)} · 预留 ${fmt(agent.reserved)}<br>UTC 当日已批准 ${daily} mUSD</p><form data-action="reserve" data-agent="${agent.name}"><label>购买金额 · mUSD<input name="amount" value="500" inputmode="decimal" required aria-label="${agent.name} 购买金额"></label><button>申请消费</button></form></div>`;
  }).join('');
  const labels = { reserved: '待付款', paid: '已付款', cancelled: '已取消', expired: '已过期' };
  $('#payments').innerHTML = state.payments.length ? `<div class="payment-list"><table><thead><tr><th>消费来源 / 请求</th><th>原金额</th><th>状态</th><th>未偿债务</th><th>下一步</th></tr></thead><tbody>${[...state.payments].reverse().map(p => `<tr><td>${p.agent==='agentA'?'Agent A':'Agent B'}<code title="${p.id}">${short(p.id)}</code></td><td>${money(p.amount)}</td><td><span class="status">${labels[p.status]}</span></td><td>${money(p.outstanding)}</td><td>${p.status === 'reserved' ? `<div class="actions"><button data-payment="settle" data-id="${p.id}">Bank 付款</button><button class="secondary" data-payment="cancel" data-id="${p.id}">失败 / 取消</button>${p.deadline <= state.timestamp ? `<button class="secondary" data-payment="expire" data-id="${p.id}">释放过期预留</button>`:''}</div>` : p.status === 'paid' && Number(p.outstanding)>0 ? `<form data-action="repay" data-id="${p.id}"><input aria-label="还款金额" name="amount" value="${p.outstanding}" inputmode="decimal" required><button>Human 还款</button></form>` : '<span class="hint">无需处理</span>'}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">尚无消费请求。准备账户后，让 Agent A 申请 500，再让 Agent B 申请 500，观察共享额度限制。</div>';
  $('#activity').innerHTML = state.activity.length ? state.activity.map(item => `<div class="activity-line ${item.ok?'':'error'}"><time>${new Date(item.time).toLocaleTimeString('zh-CN')}</time><span>${esc(item.message)}</span></div>`).join('') : '<p class="hint">先准备示例账户，或分别操作 Human 和 Bank。</p>';
  const names = { sharedLimit:'总债务 + 预留 ≤ 总信用', custody:'合约余额 = 抵押 + Bank 资金', debtAttribution:'账单与 Agent 债务汇总一致', reservations:'请求与 Agent 预留汇总一致', fundedReservations:'预留有足额 Bank 资金支持', collateralCoverage:'授信不超过固定抵押比例', agentLimits:'各 Agent 均不超过子额度' };
  $('#audit').innerHTML = Object.entries(state.invariants).map(([k,v])=>`<div class="audit-line"><span>${names[k]}</span><b class="${v?'':'fail'}">${v?'通过':'失败'}</b></div>`).join('');
  $('#addresses').innerHTML = `Chain ${state.chainId} · Block ${state.block}<br>${Object.entries({...state.addresses,...state.contracts}).map(([k,v])=>`${esc(k)}: ${esc(v)}`).join('<br>')}`;
  renderFlow();
  disable(busy);
}

function stopReplay() { clearInterval(replayTimer); replayTimer = null; $('#replay').textContent = '回放流转'; }
function eventRows() {
  const rows = [];
  const who = address => address?.toLowerCase() === state.addresses.agentA.toLowerCase() ? 'Agent A' : 'Agent B';
  const value = amount => fmt(Number(amount) / 1e6);
  for (const event of state.events) {
    const p = event.args;
    const payment = state.payments.find(x => x.id === p.id);
    const origin = payment?.agent === 'agentA' ? 'Agent A' : 'Agent B';
    const add = (from,to,kind,label,note) => rows.push({from,to,kind,label,note,event});
    switch(event.name) {
      case 'CollateralDeposited': add(0,1,'cash',`Human 存入抵押 ${value(p.amount)} mUSD`,'主钱包减少，合约抵押账户增加；不计入 Bank 可用资金'); break;
      case 'BankFunded': add(1,1,'cash',`Bank 注入付款资金 ${value(p.amount)} mUSD`,'Bank 钱包 → 合约付款池，与 Human 抵押分开记账'); break;
      case 'CreditIssued': add(1,1,'credit',`授信上限设为 ${value(p.amount)} mUSD`,'固定 80% LTV；只改变授信上限，没有代币转给 Agent'); break;
      case 'MerchantConfigured': add(0,1,'request',p.allowed === 'true' ? 'Human 允许演示商户' : 'Human 移除演示商户','Bank 付款前检查商户白名单'); break;
      case 'AgentConfigured':
        add(0,1,'request',`Human 绑定 / 授权 ${who(p.agent)}`,'设置子额度、单笔限额及有效期');
        add(1,2,'credit',`${who(p.agent)} 子额度 ${value(p.sublimit)} · 单笔 ${value(p.perPayment)}`,'授予消费权限；各 Agent 竞争同一总额度，子额度不可简单相加'); break;
      case 'PaymentReserved': add(2,1,'credit',`${who(p.agent)} 请求消费 ${value(p.amount)} mUSD → 预留`,'权限检查通过；可用额度减少，商户尚未收到资金'); break;
      case 'PaymentSettled':
        add(1,1,'cash',`Bank → 外部商户：${value(p.amount)} mUSD`,'实际支付：Bank 付款池减少，商户余额增加；抵押保持不变');
        add(1,2,'credit',`${origin} 预留转为债务 ${value(p.amount)} mUSD`,'付款与记债同一交易；债务由 Human 承担，Agent 标记消费来源'); break;
      case 'AgentRevoked':
        add(0,1,'request',`Human 撤销 ${who(p.agent)} 授权`,'撤销不会抹除历史债务，也不会追回已付款项');
        add(1,2,'credit',`${who(p.agent)} 不再获得新的消费授权`,'旧预留可在截止前结算或取消，旧债仍可偿还'); break;
      case 'Repaid':
        add(0,1,'cash',`Human 偿还 ${who(p.agent)} 账单 ${value(p.amount)} mUSD`,'Human 钱包 → Bank 付款池；按原始请求冲减债务');
        add(1,2,'credit',`共享可用额度恢复 ${value(p.amount)} mUSD`,'债务减少，额度释放；不会自动恢复已撤销的 Agent 权限'); break;
      case 'PaymentCancelled': add(1,2,'credit',`${origin} ${p.expired === 'true' ? '预留到期' : '请求取消'}，释放 ${fmt(payment?.amount || 0)} mUSD`,'没有发生商户付款，没有产生新债务'); break;
      case 'AccountClosed': add(1,0,'cash',`返还抵押 ${value(p.collateralReleased)} mUSD`,'债务与预留已清零；总信用额度归零'); break;
    }
  }
  if (rejectedFlow) rows.push({from:1,to:rejectedFlow.body.agent ? 2 : 0,kind:'rejected',label:'请求被拒绝 · 资金和额度未发生变化',note:rejectedFlow.reason});
  return rows;
}
function renderFlow() {
  const a = state.account;
  for (const [key,value] of Object.entries({wallet:state.balances.human,collateral:a.collateral,'human-debt':a.totalDebt,liquidity:a.liquidity,limit:a.creditLimit,reserved:a.totalReserved,available:a.available,'agent-debt':a.totalDebt})) $(`#flow-${key}`).textContent = fmt(value);
  $('#flow-agent-status').textContent = state.agents.map(x => `${x.name === 'agentA' ? 'A':'B'}：${!Number(x.expiresAt)?'未授权':!x.active?'已撤销':x.expired?'已过期':'已授权'}`).join(' · ');
  flowRows = eventRows();
  const changed = flowRows.length !== flowCount;
  if (changed) { selectedFlow = flowRows.length - 1; flowCount = flowRows.length; }
  const height = Math.max(260,flowRows.length * 88 + 32);
  const colors = {cash:'#087b6d',credit:'#4468bc',request:'#76858c',rejected:'#af4444'};
  $('#sequence').setAttribute('viewBox',`0 0 900 ${height}`);
  $('#sequence').innerHTML = `<defs>${Object.entries(colors).map(([key,color])=>`<marker id="arrow-${key}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="${color}"/></marker>`).join('')}</defs>${[150,450,750].map(x=>`<line class="life" x1="${x}" x2="${x}" y1="0" y2="${height}"/>`).join('')}${flowRows.length ? flowRows.map((r,i)=>{
    const y=48+i*88, x1=150+r.from*300, x2=150+r.to*300;
    const self=r.from===r.to;
    const path=self?`M ${x1} ${y} C ${x1+105} ${y-5}, ${x1+105} ${y+38}, ${x1} ${y+32}`:`M ${x1} ${y+15} L ${x2} ${y+15}`;
    const mid=self?x1:(x1+x2)/2;
    return `<g class="flow-row ${i===selectedFlow?'active':''}" data-flow="${i}" role="button" tabindex="0" aria-label="${esc(r.label)}"><rect class="row-bg" x="18" y="${y-30}" width="864" height="84" rx="4"/><text class="step-no" x="32" y="${y}">${String(i+1).padStart(2,'0')}</text><text class="arrow-caption" text-anchor="middle" x="${mid}" y="${y-8}" fill="${colors[r.kind]}">${esc(r.label)}</text><path id="flow-path-${i}" class="flow-line ${r.kind}" d="${path}" stroke="${colors[r.kind]}" marker-end="url(#arrow-${r.kind})"/><circle class="flow-pulse" r="4" fill="${colors[r.kind]}"><animateMotion dur="1.5s" repeatCount="indefinite" path="${path}"/></circle><text class="arrow-note" x="${self?x1-110:mid}" y="${y+48}" text-anchor="${self?'start':'middle'}">${r.event?`区块 ${r.event.block} · ${r.kind==='cash'?'实际资金流转':r.kind==='credit'?'额度 / 权限变化':'配置请求'}`:'已拒绝 · 无状态变化'}</text></g>`;
  }).join('') : '<text x="450" y="100" text-anchor="middle" fill="#657578" font-size="16">等待第一笔交互</text><text x="450" y="132" text-anchor="middle" fill="#84949d" font-size="12">准备示例账户，或展开下方配置，手动存入抵押。</text>'}`;
  selectFlow(selectedFlow, changed);
}
function selectFlow(index, scroll = true) {
  selectedFlow=index;
  $('#sequence').querySelectorAll('[data-flow]').forEach(row => row.classList.toggle('active',Number(row.dataset.flow)===index));
  const row=flowRows[index];
  drawTriangle(row);
  if (!row) { $('#flow-selection').textContent='等待交互'; $('#flow-detail').textContent='准备示例账户后，图中会出现与链上记录一致的交互箭头。'; return; }
  $('#flow-selection').textContent=`${index+1} / ${flowRows.length} · ${row.label}`;
  $('#flow-detail').textContent=row.note + (row.event ? ` · 交易 ${short(row.event.tx)}`:'');
  if(scroll) $('#sequence-scroll').scrollTo({top:Math.max(0,(index*88-90)*$('#sequence').clientWidth/900),behavior:'smooth'});
}
function drawTriangle(row) {
  $('#triangle-merchant').textContent=money(state.balances.merchant);
  if(!row){$('#triangle-motion').innerHTML='';return;}
  const related=row.event?flowRows.filter(r=>r.event?.tx===row.event.tx):[row];
  const colors={cash:'#12a878',credit:'#4775ed',request:'#93a3b3',rejected:'#d65252'};
  $('#triangle-motion').innerHTML=related.map((r,i)=>{
    let path,x,y,label;
    if(r.label.includes('外部商户')) {path='M 580 100 L 687 100';x=633;y=77;label='支付';}
    else if(r.from===r.to){path='M 450 190 C 565 195 565 260 450 260 C 335 260 335 195 450 190';x=450;y=226;label=r.kind==='cash'?'Bank 内部注资':'设置授信';}
    else if(r.from===0&&r.to===1){path='M 155 335 Q 220 250 420 190';x=245;y=253;label=r.kind==='cash'?(r.label.includes('偿还')?'还款资金':'抵押资金'):'Human 授权指令';}
    else if(r.from===1&&r.to===0){path='M 420 190 Q 220 250 155 335';x=245;y=253;label=r.kind==='cash'?'返还抵押':'拒绝请求';}
    else if(r.from===1&&r.to===2){path='M 480 190 Q 680 250 745 335';x=655;y=253;label=r.kind==='rejected'?'拒绝 · 无资金移动':r.label.includes('恢复')?'信用额度恢复':r.label.includes('债务')?'预留 → 债务':r.label.includes('不再')?'撤销消费权限':'消费权限 / 额度';}
    else {path='M 745 335 Q 680 250 480 190';x=655;y=253;label='请求 / 预留额度';}
    const c=colors[r.kind];
    const points=r.kind==='rejected'?'':Array.from({length:3},(_,n)=>`<g class="light-dot" opacity="0"><circle r="12" fill="${c}" opacity=".4" filter="url(#glow)"/><circle r="4.5" fill="${c}"/><circle r="1.6" fill="white"/><animateMotion path="${path}" dur="1.8s" begin="indefinite" data-delay="${n*500}" repeatCount="3" fill="freeze"/></g>`).join('');
    return `<g><path class="motion-route" d="${path}" stroke="${c}" ${r.kind==='credit'?'stroke-dasharray="7 5"':''}/><text class="route-label" x="${x}" y="${y}" text-anchor="middle" fill="${c}">${esc(label)}</text>${points}</g>`;
  }).join('');
  $('#triangle-motion').querySelectorAll('animateMotion').forEach(animation => setTimeout(() => { if (animation.isConnected) { animation.parentElement.setAttribute('opacity', '1'); animation.beginElement(); } }, Number(animation.dataset.delay)));
}

function parseCommand(text) {
  const raw=text.trim().replace(/[，,。！!]/g,'').replace(/\s+/g,'').toLowerCase();
  // Bank contains "a"; only a command-leading Agent selector counts.
  const selected=/^(?:agent)?([ab])(?=消费|还款|付款|申请)/.exec(raw)?.[1];
  const name=selected?`agent${selected.toUpperCase()}`:$('#flow-agent').value;
  let m;
  if((m=/^(?:agent)?([ab])(?:消费|申请消费)(\d+(?:\.\d{1,6})?)$/.exec(raw)))return {body:{action:'reserve',agent:`agent${m[1].toUpperCase()}`,amount:m[2],requestId:crypto.randomUUID()},description:`Agent ${m[1].toUpperCase()} 申请 ${m[2]} mUSD；通过检查后先预留额度，不立即付款。`};
  if((m=/^(?:human)?(抵押|存入抵押|注资|授信)(\d+(?:\.\d{1,6})?)$/.exec(raw))){const op={抵押:'deposit',存入抵押:'deposit',注资:'fund',授信:'issue'}[m[1]];return {body:{action:op,amount:m[2]},description:`${op==='deposit'?'Human 存入抵押':op==='fund'?'Bank 注入付款资金':'Bank 将总授信上限设为'} ${m[2]} mUSD。`};}
  if((m=/^撤销(?:agent)?([ab])$/.exec(raw)))return {body:{action:'revoke',agent:`agent${m[1].toUpperCase()}`},description:`撤销 Agent ${m[1].toUpperCase()} 的新消费权限，已有债务保留。`};
  if(/^(?:bank|(?:agent)?[ab])?付款$/.test(raw)){
    const explicit=/^(?:agent)?([ab])付款$/.exec(raw);const target=explicit?`agent${explicit[1].toUpperCase()}`:name;
    const p=state.payments.find(p=>p.agent===target&&p.status==='reserved');if(!p)throw new Error(`${target} 没有待付款请求。先输入「${target.slice(-1)} 消费 100」。`);
    return {body:{action:'settle',id:p.id},description:`Bank 为 ${target} 最早一笔待处理请求支付 ${money(p.amount)}，同时记债。`};
  }
  if((m=/^(?:(?:agent)?[ab]|human)?还款(\d+(?:\.\d{1,6})?)$/.exec(raw))){
    const p=state.payments.find(p=>p.agent===name&&Number(p.outstanding)>0);if(!p)throw new Error(`${name} 没有未偿债务。`);
    return {body:{action:'repay',id:p.id,amount:m[1]},description:`Human 对 ${name} 最早一笔未结清账单还款 ${m[1]} mUSD，释放共享额度。`};
  }
  throw new Error('暂不支持这条指令。可输入：A 消费 100、Bank 付款、A 还款 100、撤销 A、抵押 1000、注资 2000、授信 800。每次一个操作。');
}
$('#command-input').addEventListener('input',()=>{pendingCommand=null;$('#command-execute').disabled=true;$('#command-preview').textContent='输入已修改，请重新预览。';});
$('#command-execute').onclick=async()=>{
  if(!pendingCommand||busy)return;
  const command=pendingCommand;pendingCommand=null;
  $('#command-preview').textContent=`已提交：${command.description} 执行结果见上方提示和流向图。`;
  await perform(command.body);
};
$('#sequence').addEventListener('click',event=>{const row=event.target.closest('[data-flow]');if(row){stopReplay();selectFlow(Number(row.dataset.flow),false);}});
$('#sequence').addEventListener('keydown',event=>{if(event.key==='Enter'||event.key===' '){const row=event.target.closest('[data-flow]');if(row){event.preventDefault();stopReplay();selectFlow(Number(row.dataset.flow),false);}}});
$('#latest').onclick=()=>{stopReplay();selectFlow(flowRows.length-1);};
$('#replay').onclick=()=>{
  if(replayTimer){stopReplay();return;} if(!flowRows.length)return;
  selectFlow(0);$('#replay').textContent='暂停回放';
  replayTimer=setInterval(()=>{if(selectedFlow>=flowRows.length-1){stopReplay();return;}selectFlow(selectedFlow+1);},1600);
};
$('#flow-request').onclick=()=>perform({action:'reserve',agent:$('#flow-agent').value,amount:$('#flow-amount').value,requestId:crypto.randomUUID()});
$('#flow-revoke').onclick=()=>perform({action:'revoke',agent:$('#flow-agent').value});
$('#flow-pay').onclick=()=>{
  const p=state.payments.find(p=>p.agent===$('#flow-agent').value&&p.status==='reserved');
  if(!p)return message('所选 Agent 没有待付款请求，请先申请消费。',true);
  perform({action:'settle',id:p.id});
};
$('#flow-repay').onclick=()=>{
  const p=state.payments.find(p=>p.agent===$('#flow-agent').value&&Number(p.outstanding)>0);
  if(!p)return message('所选 Agent 当前没有未偿债务。',true);
  perform({action:'repay',id:p.id,amount:$('#flow-amount').value});
};
document.addEventListener('submit', event => {
  event.preventDefault(); const form = event.target;
  if(form.id==='command-form'){
    if(busy)return;
    try{pendingCommand=parseCommand($('#command-input').value);$('#command-preview').textContent=pendingCommand.description;$('#command-execute').disabled=false;}
    catch(e){pendingCommand=null;$('#command-execute').disabled=true;$('#command-preview').textContent=e.message;}
    return;
  }
  const body = Object.fromEntries(new FormData(form));
  body.action = event.submitter?.dataset.action || form.dataset.action;
  if (form.dataset.agent) body.agent = form.dataset.agent;
  if (form.dataset.id) body.id = form.dataset.id;
  if (body.action === 'reserve') body.requestId = crypto.randomUUID();
  perform(body);
});
document.addEventListener('click', event => {
  const button = event.target.closest('button'); if (!button || busy) return;
  if (button.dataset.revoke) perform({ action:'revoke', agent:button.dataset.revoke });
  if (button.dataset.payment) perform({ action:button.dataset.payment, id:button.dataset.id });
});
$('#allow-merchant').onclick = () => perform({ action:'merchant', allowed:true });
$('#retry-reservation').onclick = () => { if (pendingReservation) perform(pendingReservation); };
$('#withdraw').onclick = () => perform({ action:'withdraw' });
$('#refresh').onclick = async () => { try { await fetchState(); message('已读取最新链上状态。'); } catch(e) { message(e.message,true); } };
$('#reset').onclick = () => { if (confirm('清除当前本地链、全部账户和记录，重新部署？此操作无法撤回。')) perform({ action:'reset' }); };
$('#setup').onclick = async () => {
  if (busy) return; disable(true);
  const steps = [
    { action:'deposit', amount:'1000' },{ action:'fund', amount:'2000' },{ action:'issue', amount:'800' },
    { action:'merchant', allowed:true },
    { action:'authorize', agent:'agentA', sublimit:'600', perPayment:'500' },
    { action:'authorize', agent:'agentB', sublimit:'600', perPayment:'500' }
  ];
  try { for (let i=0;i<steps.length;i++) { message(`准备示例账户 ${i+1}/${steps.length}…`); await send(steps[i]); } message('准备完成。先让 A 申请 500，再让 B 申请 500，验证共享额度。'); }
  catch(e) { message(`初始化中断：${e.message}。已完成的交易保留，可用各主体操作补齐。`,true); }
  finally { disable(false); }
};
$('#export').onclick = () => {
  const blob = new Blob([JSON.stringify(state,null,2)], {type:'application/json'});
  const url=URL.createObjectURL(blob); const link=document.createElement('a'); link.href=url; link.download='agent-credit-records.json'; link.click(); setTimeout(()=>URL.revokeObjectURL(url),1000);
};
fetchState().then(()=>message(state.events.length ? '已载入当前实验。可继续申请消费、付款、撤销或还款；操作记录保留在页面下方。' : '本地链已部署。点击“准备示例账户”，或手动抵押、注资、授信和授权。')).catch(e=>message(`连接失败：${e.message}`,true));
