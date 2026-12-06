/* Envelopes tab: how full each envelope is, paycheck fills, transfers, and what's coming due. */

let envState = null;     // /api/envelopes/balances
let envQueue = [];
let envUpcoming = [];
let allocCtx = null;     // the allocation screen's working state
let drawerEnvId = null;

const GROUPS = [['spending', 'Spending'], ['bill', 'Bills'], ['goal', 'Goals']];
const STATUS_LABELS = {
    overdrawn: 'Overdrawn', behind: 'Behind', on_track: 'On track', ahead: 'Ahead', funded: 'Funded', over_funded: 'Over funded',
    saving: 'Saving', reached: 'Goal reached!', open: 'No goal set'
};

// An envelope's status for a given balance. The server sends each envelope's cut-off amounts (bands, worked out in
// ledger.py) and this only compares against them, in the same order as ledger.status_from_bands, so the Envelopes tab
// and the fill window can never disagree. Compared in whole cents.
function statusFor(e, balance) {
    const c = Math.round((balance || 0) * 100);
    if (e.kind === 'goal') {
        if (c < 0) return 'overdrawn';
        if (!e.goal) return 'open';
        return c >= Math.round(e.goal * 100) ? 'reached' : 'saving';
    }
    const b = e.bands || {};
    const cut = (k) => (b[k] === null || b[k] === undefined ? null : Math.round(b[k] * 100));
    if (c < 0) return 'overdrawn';
    if (cut('over_at') !== null && c >= cut('over_at')) return 'over_funded';
    if (c > 0 && c >= (cut('funded_at') || 0)) return 'funded';
    if (cut('ahead_at') !== null && c > 0 && c >= cut('ahead_at')) return 'ahead';
    if (cut('behind_below') !== null && c < cut('behind_below')) return 'behind';
    return 'on_track';
}

// Hover text for a status chip: what it means, with the dollar cut-offs for this envelope
function statusHelp(e, status) {
    const b = e.bands || {};
    const should = typeof e.marker === 'number' ? ` (should have ${m$(e.marker)} by now)` : '';
    switch (status) {
        case 'overdrawn': return 'Overdrawn: below $0.00. Move money in to cover it.';
        case 'behind': return `Behind: under ${m$(b.behind_below)}${should}.`;
        case 'on_track':
            if (b.behind_below === null || b.behind_below === undefined) return 'On track.';
            if (!b.ahead_at) return 'On track: nothing is needed here yet.';
            return `On track: between ${m$(b.behind_below)} and ${m$(b.ahead_at)}${should}.`;
        case 'ahead': return `Ahead: ${m$(b.ahead_at)} or more${should}, but not yet full at ${m$(b.funded_at)}.`;
        case 'funded': return b.over_at === null || b.over_at === undefined ? 'Funded: there is money here and no budget to fill.'
            : `Funded: full at ${m$(b.funded_at)} or more.`;
        case 'over_funded': return `Over funded: ${m$(b.over_at)} or more, well past full at ${m$(b.funded_at)}. Some of it could go to another envelope.`;
        default: return '';
    }
}

// Written across a goal's bar once it's reached. Each envelope keeps the same line (picked by its id),
// so it doesn't change on every reload or while the time slider moves.
const GOAL_CHEERS = [
    g => `🎉 Nailed it! ${g} saved`,
    g => `🏆 Goal crushed. Future you says thanks`,
    g => `🥳 Mission accomplished. Treat yourself (a little)`,
    g => `💰 ${g}! You absolute legend`,
    g => `✨ Done and dusted. On to the next one?`,
    g => `🚀 ${g} reached. Nothing can stop you now`,
    g => `🎯 Bullseye! Right on ${g}`,
    g => `🙌 You did it! Every dollar of ${g}`,
];
function goalCheer(e) { return GOAL_CHEERS[e.id % GOAL_CHEERS.length](m$(e.goal)); }

document.addEventListener('tabchange', (e) => { if (e.detail.tab === 'envelopes') loadEnvelopesTab(); });
document.addEventListener('txnsrefreshed', () => { if (typeof activeTab !== 'undefined' && activeTab === 'envelopes') loadEnvelopesTab(); });
document.addEventListener('DOMContentLoaded', () => {
    window.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { closeAllocModal(); closeTransferModal(); closeEnvDrawer(); closeUnallocModal(); }
    });
});

const todayIso = () => toInputDateFormat(new Date());
const m$ = (v) => formatCurrency(v || 0);

// ---------------------------------------------------------------------
// Load and render
// ---------------------------------------------------------------------
async function loadEnvelopesTab() {
    try {
        const [bal, queue, up] = await Promise.all([
            api('/api/envelopes/balances'), api('/api/allocations/queue'), api('/api/bills/upcoming?days=30')
        ]);
        envState = bal;
        envQueue = queue.queue;
        envUpcoming = up.bills;
        renderEnvelopesTab();
    } catch (err) {
        showToast('Could not load envelopes: ' + err.message, true);
    }
}

function renderEnvelopesTab() {
    const live = envState.enabled;
    document.getElementById('envNotLive').hidden = live;
    document.getElementById('envLive').hidden = !live;
    if (!live) return;
    renderEnvWarnings();
    renderEnvTimeline();
    renderEnvQueue();
    renderEnvUpcoming();
    if (drawerEnvId) renderEnvDrawer();
    celebrateNewGoals(envState);
}

// ---------------------------------------------------------------------
// Time slider: show balances as of an earlier day (the summary cards and bars only; the rest stays live)
// ---------------------------------------------------------------------
const TIMELINE_DAYS = 30;
let envDaysBack = 0;       // 0 = today
let envHistSeq = 0;        // guards against out-of-order responses while dragging

function envTimelineDate(daysBack) {
    const d = new Date();
    d.setDate(d.getDate() - daysBack);
    return toInputDateFormat(d);
}

// Never offer days before go-live: there is nothing to show there
function envTimelineSpan() {
    const gl = envState && envState.go_live_date ? new Date(envState.go_live_date + 'T00:00:00') : null;
    if (!gl) return TIMELINE_DAYS;
    const sinceGoLive = Math.floor((Date.now() - gl.getTime()) / 86400000);
    return Math.max(0, Math.min(TIMELINE_DAYS, sinceGoLive));
}

function renderEnvTimeline() {
    const span = envTimelineSpan();
    envDaysBack = Math.min(envDaysBack, span);
    const slider = document.getElementById('envTimeline');
    slider.min = -span;
    slider.disabled = span === 0;
    slider.value = -envDaysBack;
    document.getElementById('envTimelineStart').textContent = span ? formatDisplayDate(envTimelineDate(span)).slice(0, 5) : '';
    updateEnvTimeline();
}

function onEnvTimeline(v) {
    envDaysBack = -parseInt(v, 10);
    updateEnvTimeline();
}

function resetEnvTimeline() {
    envDaysBack = 0;
    document.getElementById('envTimeline').value = 0;
    updateEnvTimeline();
}

async function updateEnvTimeline() {
    const seq = ++envHistSeq;
    const back = envDaysBack;
    document.getElementById('envTimelineReset').disabled = back === 0;
    document.getElementById('envTimelineLabel').textContent = back === 0 ? 'Today'
        : `${formatDisplayDate(envTimelineDate(back))} (${back} day${back === 1 ? '' : 's'} ago)`;
    if (back === 0) { drawEnvBalances(envState); return; }
    try {
        const hist = await api('/api/envelopes/balances?as_of=' + envTimelineDate(back));
        if (seq === envHistSeq) drawEnvBalances(hist);
    } catch (err) {
        if (seq === envHistSeq) showToast('Could not load that day: ' + err.message, true);
    }
}

function drawEnvBalances(state) {
    renderEnvSummary(state, state !== envState);
    renderEnvChart(state);
}

function renderEnvWarnings() {
    const s = envState, w = [];
    if (s.over_allocated) {
        w.push(`<div class="warn-banner warn-red"><div><strong>Over-allocated.</strong> Unallocated is ${m$(s.unallocated)}: more has been assigned to envelopes than you have.
            Undo a fill, or move money back into Unallocated.</div>
            <div><button type="button" class="btn-bulk-action" onclick="openTransferModal(undefined, envState.unallocated_id)">Move money in</button></div></div>`);
    }
    const u = s.uncategorized;
    if (u && u.count > 0) {
        w.push(`<div class="warn-banner warn-amber"><div><strong>${u.count} transaction${u.count === 1 ? '' : 's'} since go-live ${u.count === 1 ? 'has' : 'have'} no envelope.</strong>
            ${u.spent ? `${m$(u.spent)} of spending` : ''}${u.spent && u.refunded ? ' and ' : ''}${u.refunded ? `${m$(u.refunded)} of refunds or reimbursements` : ''}
            ${u.count === 1 ? 'comes' : 'come'} out of (or go into) Unallocated instead of an envelope.</div>
            <div><button type="button" class="btn-bulk-action" onclick="goToUncategorized()">Assign envelopes</button></div></div>`);
    }
    document.getElementById('envWarnings').innerHTML = w.join('');
}

function exportEnvelopeCsv() {
    if (drawerEnvId) window.location.href = '/api/envelopes/ledger.csv?envelope_id=' + drawerEnvId;
}

function renderEnvSummary(s = envState, historical = false) {
    // Queue and bills-due counts only exist for today, and the Unallocated card opens a live screen
    const card = (cls, title, value, sub, attrs = '') => `<div class="kpi-card ${cls}" ${attrs}><div class="kpi-header"><span class="kpi-title">${title}</span></div>
        <div class="kpi-value ${cls}">${value}</div><div class="kpi-subtitle">${sub}</div></div>`;
    document.getElementById('envSummary').innerHTML =
        card(s.over_allocated ? 'spend' : 'net', 'Unallocated', m$(s.unallocated),
            (s.over_allocated ? 'Over-allocated: more has been assigned than you have' : 'Income not yet put in an envelope') + (historical ? '' : ' &bull; click to fill'),
            historical ? '' : 'role="button" tabindex="0" style="cursor:pointer" onclick="openUnallocModal()" onkeydown="if (event.key === \'Enter\') openUnallocModal()"') +
        card(s.total_in_envelopes < 0 ? 'spend' : 'income', 'In envelopes', m$(s.total_in_envelopes), 'Across all active envelopes') +
        (historical ? '' : card('count', 'To allocate', String(s.queue_count), 'Deposits waiting to be split')) +
        card(s.overdrawn_count ? 'spend' : 'count', 'Overdrawn', String(s.overdrawn_count), 'Envelopes below zero') +
        (historical ? '' : card('count', 'Bills due soon', String(s.bills_due_soon), 'Due in the next 7 days or overdue'));
    const warn = document.getElementById('envInvariant');
    warn.hidden = !s.invariant || s.invariant.ok;
    if (!warn.hidden) warn.textContent = 'Balances do not add up to opening money + income − spending. Please report this.';
}

// What came over from last month, in plain words. Leftover money adds to this month's target (except where the
// target comes from bills or a goal); an overdraft does not lower it, but the next fill pays it back first.
function carryNote(e) {
    if (!e.carry_in) return '';
    if (e.carry_in < 0) return `Overspent last month by ${m$(-e.carry_in)}. Paying that back comes first, before this month's budget.`;
    return `Left over from last month: ${m$(e.carry_in)}${e.carry_added ? ' (added to this month)' : ''}`;
}

// A budget of zero has no target to fill, so any money in the envelope is a full bar.
function pctOf(value, cap) { return cap > 0 ? Math.max(0, value / cap) : (value > 0 ? 1 : 0); }

function renderEnvChart(state = envState) {
    const envs = state.envelopes.filter(e => e.active);
    const anyNeg = envs.some(e => e.balance < 0);
    const neg = anyNeg ? 12 : 0;        // width of the left-hand "overdrawn" zone, in % of the track
    const pos = 100 - neg;
    let html = '';
    GROUPS.forEach(([kind, label]) => {
        const rows = envs.filter(e => e.kind === kind);
        if (!rows.length) return;
        html += `<div class="env-group">${label}</div>`;
        rows.forEach(e => {
            if (e.kind === 'goal') { html += goalRow(e, neg, pos); return; }
            const frac = pctOf(e.balance, e.capacity);
            const fillW = Math.min(1, frac) * pos;
            const over = e.status === 'over_funded';
            const negW = e.balance < 0 ? Math.min(1, Math.abs(e.balance) / Math.max(e.capacity, Math.abs(e.balance), 1)) * neg : 0;
            const markerLeft = e.marker !== null && e.capacity > 0 ? neg + Math.min(1, Math.max(0, e.marker / e.capacity)) * pos : null;
            const tip = [
                `${e.name}: ${m$(e.balance)} of ${m$(e.capacity)}`,
                e.marker !== null ? `${e.marker_mode === 'pace_down' ? 'Target moves down as the month goes on. ' : 'Target builds up over time. '}Should have about ${m$(e.marker)} by now${e.gap > 0 ? ` (${m$(e.gap)} short)` : ' (on pace)'}` : 'No target marker for this envelope',
                carryNote(e), e.next_due ? `Next bill due ${formatDisplayDate(e.next_due)}` : ''
            ].filter(Boolean).join('\n');
            html += `<div class="env-row" onclick="openEnvDrawer(${e.id})" title="${escapeHtml(tip)}" tabindex="0" onkeydown="if (event.key==='Enter') openEnvDrawer(${e.id})">
                <div class="env-label"><span class="env-name">${escapeHtml(e.name)}</span>
                    <span class="env-nums">${m$(e.balance)} <span class="env-of">/ ${m$(e.capacity)}</span></span></div>
                <div class="env-track">
                    ${anyNeg ? `<div class="env-zero" style="left:${neg}%"></div>` : ''}
                    ${negW ? `<div class="env-fill st-overdrawn" style="left:${neg - negW}%; width:${negW}%"></div>` : ''}
                    ${fillW ? `<div class="env-fill st-${e.status}${over ? ' env-over' : ''}" style="left:${neg}%; width:${fillW}%"></div>` : ''}
                    ${markerLeft !== null ? `<div class="env-marker" style="left:${markerLeft}%"><span class="env-arrow ${e.marker_mode === 'pace_down' ? 'env-arrow-left' : 'env-arrow-right'}">${e.marker_mode === 'pace_down' ? '&#9664;' : '&#9654;'}</span></div>` : ''}
                </div>
                <div class="env-status"><span class="env-chip st-${e.status}" title="${escapeHtml(statusHelp(e, e.status))}">${STATUS_LABELS[e.status]}</span>${e.overdue ? ' <span class="kind-badge kind-review">Bill overdue</span>' : (e.next_due ? `<span class="env-due">due ${formatDisplayDate(e.next_due).slice(0, 5)}</span>` : '')}</div>
            </div>`;
        });
    });
    document.getElementById('envChart').innerHTML = html || '<div class="import-more">No active envelopes.</div>';
}

// A goal fills toward its amount with no "should have by now" line. Reached goals get a cheer on the bar.
function goalRow(e, neg, pos) {
    const reached = e.status === 'reached';
    const fillW = e.balance > 0 ? Math.min(1, pctOf(e.balance, e.capacity)) * pos : 0;
    const negW = e.balance < 0 ? Math.min(1, Math.abs(e.balance) / Math.max(e.capacity, Math.abs(e.balance), 1)) * neg : 0;
    const over = reached && e.balance > e.goal ? e.balance - e.goal : 0;
    const nums = e.goal ? `${m$(e.balance)} <span class="env-of">/ ${m$(e.goal)}</span>` : `${m$(e.balance)} <span class="env-of">saved</span>`;
    const detail = e.status === 'saving' ? `${e.pct}% &middot; ${m$(e.to_go)} to go`
        : over ? `+${m$(over)} over` : e.status === 'open' ? 'add an amount on the Budget tab' : '';
    const tip = e.goal
        ? `${e.name}: ${m$(e.balance)} of ${m$(e.goal)}${reached ? ' — goal reached!' : ` (${m$(e.to_go)} to go)`}`
        : `${e.name}: ${m$(e.balance)} saved. No goal amount yet.`;
    return `<div class="env-row" onclick="openEnvDrawer(${e.id})" title="${escapeHtml(tip)}" tabindex="0" onkeydown="if (event.key==='Enter') openEnvDrawer(${e.id})">
        <div class="env-label"><span class="env-name">${escapeHtml(e.name)}</span><span class="env-nums">${nums}</span></div>
        <div class="env-track${reached ? ' env-track-reached' : ''}">
            ${neg ? `<div class="env-zero" style="left:${neg}%"></div>` : ''}
            ${negW ? `<div class="env-fill st-overdrawn" style="left:${neg - negW}%; width:${negW}%"></div>` : ''}
            ${fillW ? `<div class="env-fill st-${e.status}" style="left:${neg}%; width:${fillW}%"></div>` : ''}
            ${reached ? `<div class="env-goal-cheer">${escapeHtml(goalCheer(e))}</div>` : ''}
        </div>
        <div class="env-status"><span class="env-chip st-${e.status}">${STATUS_LABELS[e.status]}</span>${detail ? `<span class="env-due">${detail}</span>` : ''}</div>
    </div>`;
}

// ---------------------------------------------------------------------
// Confetti, once per goal: the first time the page shows it reached (remembered per goal amount,
// so raising the goal and reaching it again celebrates again)
// ---------------------------------------------------------------------
const CELEBRATED_KEY = 'evbudget_goals_celebrated';
const celebratedThisVisit = new Set();   // fallback when browser storage is blocked

function celebrateNewGoals(state) {
    const reached = state.envelopes.filter(e => e.active && e.kind === 'goal' && e.status === 'reached');
    if (!reached.length) return;
    let seen = [];
    try { seen = JSON.parse(localStorage.getItem(CELEBRATED_KEY) || '[]'); } catch (err) { /* storage blocked */ }
    const fresh = reached.filter(e => !seen.includes(`${e.id}:${e.goal}`) && !celebratedThisVisit.has(`${e.id}:${e.goal}`));
    if (!fresh.length) return;
    fresh.forEach(e => celebratedThisVisit.add(`${e.id}:${e.goal}`));
    try { localStorage.setItem(CELEBRATED_KEY, JSON.stringify([...seen, ...fresh.map(e => `${e.id}:${e.goal}`)])); } catch (err) { /* storage blocked */ }
    showToast(fresh.length === 1 ? `🎉 ${fresh[0].name} reached its ${m$(fresh[0].goal)} goal!` : `🎉 ${fresh.length} goals reached!`);
    launchConfetti();
}

function launchConfetti() {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const colors = ['#f59e0b', '#10b981', '#3b82f6', '#8b5cf6', '#ef4444', '#facc15', '#14b8a6'];
    const layer = document.createElement('div');
    layer.className = 'confetti-layer';
    for (let i = 0; i < 120; i++) {
        const p = document.createElement('i');
        p.style.left = Math.random() * 100 + 'vw';
        p.style.background = colors[i % colors.length];
        p.style.setProperty('--drift', (Math.random() * 30 - 15) + 'vw');
        p.style.setProperty('--spin', (Math.random() * 1080 - 540) + 'deg');
        p.style.animationDelay = Math.random() * 0.6 + 's';
        p.style.animationDuration = 2.2 + Math.random() * 1.6 + 's';
        if (i % 3 === 0) p.style.borderRadius = '50%';
        layer.appendChild(p);
    }
    document.body.appendChild(layer);
    setTimeout(() => layer.remove(), 4600);
}

function renderEnvQueue() {
    document.getElementById('envQueueCount').textContent = envQueue.length ? `${envQueue.length} waiting` : 'All caught up';
    document.getElementById('envQueueBody').innerHTML = envQueue.length === 0
        ? '<tr><td colspan="4" class="import-more">Every deposit since go-live has been split across envelopes.</td></tr>'
        : envQueue.map(q => `<tr>
            <td style="white-space:nowrap;">${escapeHtml(formatDisplayDate(q.date))}</td>
            <td><div style="font-weight:500;">${escapeHtml(q.person_name || q.name)}${q.source_name ? ' &middot; ' + escapeHtml(q.source_name) : ''}</div>
                <div class="import-file-sub">${q.txn_kind === 'paycheck' ? (q.income_subtype === 'bonus' ? 'Bonus' : 'Paycheck') : 'Other income' + (q.income_label ? ' · ' + escapeHtml(q.income_label) : '')}</div></td>
            <td class="amount-cell amount-income">${queueAmountMarkup(q)}</td>
            <td style="text-align:right;"><button type="button" class="btn-modal-save" onclick="openAllocModal('${escapeHtml(q.txn_id)}')">${q.partial ? 'Finish' : 'Allocate'}</button></td></tr>`).join('');
}

// A deposit's amount, plus how much of it is still unassigned when only part has been split
function queueAmountMarkup(q) {
    return formatSigned(q.amount) + (q.partial
        ? `<div class="import-file-sub"><span class="kind-badge kind-review">Partially allocated</span> ${m$(q.remaining)} left of ${m$(q.amount)}</div>` : '');
}

function renderEnvUpcoming() {
    document.getElementById('envUpcomingBody').innerHTML = envUpcoming.length === 0
        ? '<tr><td colspan="5" class="import-more">No bills due in the next 30 days. Add bills on the Budget tab.</td></tr>'
        : envUpcoming.map(b => `<tr class="${b.overdue ? 'import-row-review' : ''}">
            <td style="font-weight:500;">${escapeHtml(b.name)}</td><td>${escapeHtml(b.envelope)}</td>
            <td style="white-space:nowrap;">${formatDisplayDate(b.due)}${b.overdue ? ' <span class="kind-badge kind-review">Overdue</span>' : ''}</td>
            <td style="text-align:right;">${m$(b.amount)}</td>
            <td>${b.covered === null ? '' : b.covered ? '<span class="tpl-ok">Covered</span>' : `<span class="tpl-short">Short ${m$(b.amount - b.balance)}</span>`}</td></tr>`).join('');
}

// ---------------------------------------------------------------------
// Allocation screen (split a deposit across envelopes)
// ---------------------------------------------------------------------
async function openAllocModal(txnId, presetEnvelopeId, returnToUnalloc) {
    try {
        if (txnId) {
            const d = await api('/api/allocations/draft?txn_id=' + encodeURIComponent(txnId));
            const existing = d.existing;
            allocCtx = {
                mode: 'txn', txn: d.txn, envs: d.envelopes, unallocated: d.unallocated, existing,
                returnTo: !!returnToUnalloc,
                lines: (existing ? existing.lines : d.lines).map(l => Object.assign({}, l)), fromTemplate: d.from_template,
                templateLines: d.lines.map(l => Object.assign({}, l))
            };
        } else {
            await loadEnvelopesTab();
            allocCtx = {
                mode: 'adhoc', txn: null, envs: envState.envelopes, unallocated: envState.unallocated, existing: null,
                lines: presetEnvelopeId ? [{ envelope_id: presetEnvelopeId, amount: 0 }] : [], fromTemplate: false, templateLines: []
            };
        }
        renderAllocModal();
        document.getElementById('allocModalOverlay').classList.add('active');
        document.body.style.overflow = 'hidden';
    } catch (err) {
        showToast(err.message, true);
    }
}

function closeAllocModal() {
    if (!document.getElementById('allocModalOverlay').classList.contains('active')) return;
    document.getElementById('allocModalOverlay').classList.remove('active');
    if (!document.querySelector('.modal-overlay.active')) document.body.style.overflow = '';
    const back = allocCtx && allocCtx.returnTo;
    allocCtx = null;
    if (back) openUnallocModal();
}

// ---------------------------------------------------------------------
// Unallocated: the deposits waiting to be split, each with its own Allocate button
// ---------------------------------------------------------------------
function openUnallocModal() {
    renderUnallocModal();
    document.getElementById('unallocModalOverlay').classList.add('active');
    document.body.style.overflow = 'hidden';
}

function closeUnallocModal() {
    if (!document.getElementById('unallocModalOverlay').classList.contains('active')) return;
    document.getElementById('unallocModalOverlay').classList.remove('active');
    if (!document.querySelector('.modal-overlay.active')) document.body.style.overflow = '';
}

function renderUnallocModal() {
    const total = envQueue.reduce((sum, q) => sum + q.remaining, 0);
    document.getElementById('unallocSummary').innerHTML =
        `<strong>${m$(envState.unallocated)}</strong> is in Unallocated. ` +
        (envQueue.length ? `${envQueue.length} deposit${envQueue.length === 1 ? '' : 's'} (${m$(total)}) still need to be split across envelopes.` : 'Every deposit has been split.') +
        (envState.over_allocated ? ' <span class="tpl-short">More has been assigned than you have.</span>' : '');
    document.getElementById('unallocBody').innerHTML = envQueue.length === 0
        ? '<tr><td colspan="4" class="import-more">Nothing waiting. Anything left in Unallocated is spending without an envelope, or money you chose to hold back.</td></tr>'
        : envQueue.map(q => `<tr>
            <td style="white-space:nowrap;">${escapeHtml(formatDisplayDate(q.date))}</td>
            <td><div style="font-weight:500;">${escapeHtml(q.person_name || q.name)}${q.source_name ? ' &middot; ' + escapeHtml(q.source_name) : ''}</div>
                <div class="import-file-sub">${q.txn_kind === 'paycheck' ? (q.income_subtype === 'bonus' ? 'Bonus' : 'Paycheck') : 'Other income' + (q.income_label ? ' · ' + escapeHtml(q.income_label) : '')}</div></td>
            <td class="amount-cell amount-income">${queueAmountMarkup(q)}</td>
            <td style="text-align:right;"><button type="button" class="btn-modal-save" onclick="allocateFromUnalloc('${escapeHtml(q.txn_id)}')">${q.partial ? 'Finish' : 'Allocate'}</button></td></tr>`).join('');
}

function allocateFromUnalloc(txnId) {
    closeUnallocModal();
    openAllocModal(txnId, undefined, true);
}

function allocAvailable() {
    return allocCtx.mode === 'txn' ? allocCtx.txn.amount : allocCtx.unallocated;
}

function allocTotal() {
    return allocCtx.lines.reduce((s, l) => s + (parseFloat(l.amount) || 0), 0);
}

function renderAllocModal() {
    const c = allocCtx;
    const t = c.txn;
    document.getElementById('allocTitle').textContent = c.mode === 'txn' ? 'Fill envelopes from this deposit' : 'Fund envelopes from Unallocated';
    document.getElementById('allocSubtitle').textContent = c.mode === 'txn'
        ? `${t.name} · ${formatDisplayDate(t.date)} · ${m$(t.amount)}`
        : `${m$(c.unallocated)} is in Unallocated right now`;
    document.getElementById('allocNote').innerHTML = c.existing
        ? 'This deposit is already split. Saving replaces that split, or you can undo it.'
        : (c.mode === 'txn' ? (c.fromTemplate ? 'Pre-filled from this pay source\'s template. Change anything you like.'
            : (t.kind === 'paycheck' && t.subtype !== 'bonus' ? 'No template for this pay source yet. Use Suggest, or set one up on the Budget tab.' : 'Bonuses and other income start empty. Suggest fills the envelopes that need it most.')) : '');
    document.getElementById('allocDateWrap').hidden = c.mode === 'txn';
    if (c.mode === 'adhoc' && !document.getElementById('allocDate').value) document.getElementById('allocDate').value = todayIso();
    document.getElementById('btnAllocVoid').hidden = !c.existing;
    document.getElementById('btnAllocTemplate').hidden = !(c.templateLines && c.templateLines.length);

    // When an existing split is being edited, its money is already in each balance, so the first column shows
    // what the envelope held without it. Then "before + Add = After fill" holds on every row.
    const head = document.getElementById('allocHasNowHead');
    head.textContent = c.existing ? 'Before fill' : 'Has now';
    head.title = c.existing ? "Balance without this deposit's current split" : '';

    const used = new Set(c.lines.map(l => l.envelope_id));
    const active = c.envs.filter(e => e.active);
    document.getElementById('allocBody').innerHTML = c.lines.length === 0
        ? '<tr><td colspan="6" class="import-more">No lines yet. Use Suggest or add an envelope.</td></tr>'
        : c.lines.map((l, i) => {
            const e = c.envs.find(x => x.id === l.envelope_id) || {};
            // Goals have no "should have by now"; show the goal amount instead
            const target = e.kind === 'goal' ? (e.goal ? m$(e.goal) + ' goal' : '—')
                : (e.marker === null || e.marker === undefined ? '—' : m$(e.marker));
            return `<tr>
                <td><select class="select-input import-mini" onchange="allocSetEnv(${i}, parseInt(this.value, 10))">${active.filter(x => x.id === l.envelope_id || !used.has(x.id)).map(x => `<option value="${x.id}" ${x.id === l.envelope_id ? 'selected' : ''}>${escapeHtml(x.name)}</option>`).join('')}</select></td>
                <td style="text-align:right;">${m$(allocBefore(e))}</td>
                <td style="text-align:right;">${target}</td>
                <td><div class="alloc-add"><input type="number" step="0.01" min="0" class="input-number import-mini" id="allocAmt${i}" value="${l.amount}" oninput="allocSetAmount(${i}, this.value)">
                    <button type="button" class="alloc-rest" onclick="allocAddRest(${i})" aria-label="Add what is left in Unallocated">+</button></div></td>
                <td style="text-align:right;"><div id="allocAfter${i}" style="font-weight:600;"></div><div id="allocNote${i}"></div></td>
                <td><button type="button" class="btn-env-icon delete" onclick="allocRemove(${i})" title="Remove">&times;</button></td></tr>`;
        }).join('');
    c.lines.forEach((l, i) => updateAllocRow(i));
    document.getElementById('btnAllocAdd').disabled = active.every(x => used.has(x.id));
    updateAllocTotals();
}

// What an envelope holds before this fill (see renderAllocModal for why an edited split is taken back out)
function allocBefore(e) {
    const old = allocCtx.existing
        ? allocCtx.existing.lines.filter(l => l.envelope_id === e.id).reduce((s, l) => s + (parseFloat(l.amount) || 0), 0) : 0;
    return Math.round(((e.balance || 0) - old) * 100) / 100;
}

// The small amount after the status chip under "After fill", where a number helps
function allocAfterDetail(e, status, after) {
    const r = (v) => Math.round(v * 100) / 100;
    if (e.kind === 'goal') {
        if (!e.goal) return '';
        return after < e.goal ? m$(r(e.goal - after)) + ' to go' : (after > e.goal ? '+' + m$(r(after - e.goal)) + ' over' : '');
    }
    if (status === 'behind' && typeof e.marker === 'number') return m$(r(e.marker - after)) + ' short';
    if (status === 'over_funded') return m$(r(after - e.capacity)) + ' over full';
    return '';
}

// Refreshes one row's After fill cells in place, so typing in the Add box keeps its cursor.
// The chip is worked out exactly as the Envelopes tab does it (statusFor), so the two always agree.
function updateAllocRow(i) {
    const l = allocCtx.lines[i];
    const e = allocCtx.envs.find(x => x.id === l.envelope_id) || {};
    const after = Math.round((allocBefore(e) + (parseFloat(l.amount) || 0)) * 100) / 100;
    const st = statusFor(e, after);
    const detail = allocAfterDetail(e, st, after);
    document.getElementById('allocAfter' + i).textContent = m$(after);
    const note = document.getElementById('allocNote' + i);
    note.className = 'import-file-sub alloc-after-note';
    note.innerHTML = `<span class="env-chip st-${st}" title="${escapeHtml(statusHelp(e, st))}">${STATUS_LABELS[st]}</span>` +
        (detail ? ` <span class="${st === 'behind' || st === 'overdrawn' ? 'tpl-short' : ''}">${detail}</span>` : '');
}

// The + button: put everything still in Unallocated into this envelope (on top of what's already in its Add box)
function allocAddRest(i) {
    const leftCents = Math.round((allocAvailable() - allocTotal()) * 100);
    if (leftCents <= 0) return;
    const l = allocCtx.lines[i];
    l.amount = (Math.round((parseFloat(l.amount) || 0) * 100) + leftCents) / 100;
    document.getElementById('allocAmt' + i).value = l.amount;
    updateAllocRow(i);
    updateAllocTotals();
}

function updateAllocTotals() {
    const avail = allocAvailable(), total = allocTotal();
    const left = Math.round((avail - total) * 100) / 100;
    document.getElementById('allocTotals').innerHTML =
        `${allocCtx.mode === 'txn' ? 'Deposit' : 'Available'} <strong>${m$(avail)}</strong> &middot; Allocated <strong>${m$(total)}</strong> &middot; ` +
        (left >= 0 ? `<span class="tpl-ok">${m$(left)} stays in Unallocated</span>` : `<span class="tpl-short">${m$(-left)} more than this deposit</span>`);
    document.getElementById('allocWarning').textContent = left < 0
        ? (allocCtx.mode === 'txn' ? 'This takes the extra from Unallocated. It will only save if Unallocated can cover it.' : 'More than Unallocated holds. It will not save.') : '';
    // The + buttons only show while there is money left; their hover text names the amount
    document.querySelectorAll('.alloc-rest').forEach(b => {
        b.style.visibility = left > 0.004 ? 'visible' : 'hidden';
        b.title = `Put the ${m$(left)} still unallocated into this envelope`;
    });
}

function allocSetAmount(i, v) { allocCtx.lines[i].amount = v === '' ? 0 : parseFloat(v); updateAllocRow(i); updateAllocTotals(); }
function allocSetEnv(i, id) { allocCtx.lines[i].envelope_id = id; renderAllocModal(); }
function allocRemove(i) { allocCtx.lines.splice(i, 1); renderAllocModal(); }

function allocAddLine() {
    const used = new Set(allocCtx.lines.map(l => l.envelope_id));
    const free = allocCtx.envs.find(e => e.active && !used.has(e.id));
    if (!free) return;
    allocCtx.lines.push({ envelope_id: free.id, amount: 0 });
    renderAllocModal();
}

function allocApplyTemplate() {
    allocCtx.lines = allocCtx.templateLines.map(l => Object.assign({}, l));
    renderAllocModal();
}

// Spreads whatever is left (or over) evenly across the lines so Allocated lands exactly on the deposit.
// Works in whole cents. Odd cents favor the envelope with the biggest shortfall: when adding, the most short
// get them first; when removing, the least short give them up first. Removing never takes a line below zero.
function allocBalance() {
    const lines = allocCtx.lines;
    if (!lines.length) { showToast('Add an envelope first.'); return; }
    const cents = lines.map(l => Math.round((parseFloat(l.amount) || 0) * 100));
    const shortfall = lines.map(l => {
        const e = allocCtx.envs.find(x => x.id === l.envelope_id);
        return e && typeof e.marker === 'number' ? e.marker - allocBefore(e) : -Infinity;
    });
    const neediest = lines.map((l, i) => i).sort((a, b) => shortfall[b] - shortfall[a]);
    let diff = Math.round(allocAvailable() * 100) - cents.reduce((s, c) => s + c, 0);
    if (diff === 0) { showToast('Already balanced.'); return; }
    if (diff > 0) {
        const q = Math.floor(diff / cents.length), r = diff % cents.length;
        cents.forEach((c, i) => { cents[i] = c + q; });
        neediest.slice(0, r).forEach(i => { cents[i] += 1; });
        diff = 0;
    } else {
        let need = -diff;
        while (need > 0) {
            const live = neediest.slice().reverse().filter(i => cents[i] > 0);
            if (!live.length) break;
            const share = Math.floor(need / live.length);
            if (share === 0) {
                live.slice(0, need).forEach(i => { cents[i] -= 1; });
                need = 0;
            } else {
                live.forEach(i => { const take = Math.min(share, cents[i]); cents[i] -= take; need -= take; });
            }
        }
    }
    lines.forEach((l, i) => { l.amount = cents[i] / 100; });
    renderAllocModal();
}

async function allocSuggest() {
    try {
        const r = await apiPost('/api/allocations/suggest', {
            amount: Math.max(0, allocAvailable()),
            replace_allocation_id: allocCtx.existing ? allocCtx.existing.id : undefined   // that split is being replaced
        });
        allocCtx.lines = r.lines;
        renderAllocModal();
        if (!r.lines.length) showToast('Nothing needs money right now.');
    } catch (err) { showToast(err.message, true); }
}

async function allocConfirm() {
    const c = allocCtx;
    try {
        await apiPost('/api/allocations/confirm', {
            income_txn_id: c.txn ? c.txn.txn_id : null, lines: c.lines.filter(l => parseFloat(l.amount) > 0),
            date: c.mode === 'adhoc' ? document.getElementById('allocDate').value : undefined,
            replace_allocation_id: c.existing ? c.existing.id : undefined
        });
        showToast('Envelopes filled.');
        await refreshTransactions();
        await loadEnvelopesTab();
        closeAllocModal();
    } catch (err) { showToast(err.message, true); }
}

async function allocVoid() {
    if (!allocCtx.existing || !confirm('Undo this fill? The money goes back to Unallocated.')) return;
    try {
        await apiPost('/api/allocations/void', { allocation_id: allocCtx.existing.id });
        showToast('Fill undone.');
        await refreshTransactions();
        await loadEnvelopesTab();
        closeAllocModal();
    } catch (err) { showToast(err.message, true); }
}

// ---------------------------------------------------------------------
// Transfers
// ---------------------------------------------------------------------
function openTransferModal(fromId, toId) {
    const options = (sel) => [{ id: envState.unallocated_id, name: 'Unallocated' }].concat(envState.envelopes.filter(e => e.active))
        .map(e => `<option value="${e.id}" ${e.id === sel ? 'selected' : ''}>${escapeHtml(e.name)}</option>`).join('');
    document.getElementById('transferFrom').innerHTML = options(fromId || envState.unallocated_id);
    document.getElementById('transferTo').innerHTML = options(toId || (envState.envelopes.find(e => e.active) || {}).id);
    document.getElementById('transferAmount').value = '';
    document.getElementById('transferDate').value = todayIso();
    document.getElementById('transferNote').value = '';
    document.getElementById('transferModalOverlay').classList.add('active');
    document.body.style.overflow = 'hidden';
}

function closeTransferModal() {
    document.getElementById('transferModalOverlay').classList.remove('active');
    if (!document.querySelector('.modal-overlay.active')) document.body.style.overflow = '';
}

async function saveTransfer() {
    try {
        await apiPost('/api/moves/transfer', {
            from_envelope_id: parseInt(document.getElementById('transferFrom').value, 10),
            to_envelope_id: parseInt(document.getElementById('transferTo').value, 10),
            amount: document.getElementById('transferAmount').value, date: document.getElementById('transferDate').value,
            note: document.getElementById('transferNote').value
        });
        closeTransferModal();
        showToast('Money moved.');
        await loadEnvelopesTab();
    } catch (err) { showToast(err.message, true); }
}

// ---------------------------------------------------------------------
// Envelope drawer: settings summary, bills, and every move with a running balance
// ---------------------------------------------------------------------
async function openEnvDrawer(id) {
    drawerEnvId = id;
    document.getElementById('envDrawerOverlay').classList.add('active');
    document.body.style.overflow = 'hidden';
    await renderEnvDrawer();
}

function closeEnvDrawer() {
    if (!document.getElementById('envDrawerOverlay').classList.contains('active')) return;
    document.getElementById('envDrawerOverlay').classList.remove('active');
    if (!document.querySelector('.modal-overlay.active')) document.body.style.overflow = '';
    drawerEnvId = null;
}

async function renderEnvDrawer() {
    const e = envState.envelopes.find(x => x.id === drawerEnvId);
    if (!e) { closeEnvDrawer(); return; }
    document.getElementById('drawerTitle').textContent = e.name;
    const isGoal = e.kind === 'goal';
    document.getElementById('drawerSub').innerHTML = isGoal
        ? (e.goal ? `Goal &middot; saving up to ${m$(e.goal)}` : 'Goal &middot; open-ended')
        : `${ENVELOPE_KIND_LABELS[e.kind]} &middot; budget ${m$(e.budget)} a month` + (e.carry_in ? ` &middot; ${escapeHtml(carryNote(e))}` : '');
    const chip = ['Status', `<span class="env-chip st-${e.status}" title="${escapeHtml(statusHelp(e, e.status))}">${STATUS_LABELS[e.status]}</span>`];
    const facts = isGoal
        ? [['Saved', m$(e.balance)], ['Goal', e.goal ? m$(e.goal) : '—'], ['To go', e.goal ? m$(e.to_go) : '—'], chip]
        : [['Balance', m$(e.balance)], ['Target', e.marker === null ? '—' : m$(e.marker)], ['Full at', m$(e.capacity)], chip];
    document.getElementById('drawerFacts').innerHTML = facts.map(([k, v]) => `<div class="drawer-fact"><div class="info-label">${k}</div><div class="drawer-val">${v}</div></div>`).join('');
    const body = document.getElementById('drawerLedger');
    body.innerHTML = '<tr><td colspan="5">Loading…</td></tr>';
    try {
        const l = await api('/api/envelopes/ledger?envelope_id=' + e.id);
        const rows = l.entries.slice().reverse();
        body.innerHTML = rows.length === 0 ? '<tr><td colspan="5" class="import-more">Nothing yet.</td></tr>' : rows.map(r => `<tr>
            <td style="white-space:nowrap;">${formatDisplayDate(r.date)}</td>
            <td>${escapeHtml(r.label)}${r.note && r.kind === 'move' ? `<div class="import-file-sub">${escapeHtml(r.note)}</div>` : ''}</td>
            <td class="amount-cell ${r.amount >= 0 ? 'amount-income' : 'amount-spend'}">${formatSigned(r.amount)}</td>
            <td class="amount-cell">${m$(r.balance)}</td>
            <td style="white-space:nowrap;">${rowAction(r)}</td></tr>`).join('');
    } catch (err) {
        body.innerHTML = `<tr><td colspan="5">${escapeHtml(err.message)}</td></tr>`;
    }
}

// Fills from a paycheck can be edited (reopens the split screen); other fills and transfers can be undone
function rowAction(r) {
    if (r.move_type === 'transfer') return `<button type="button" class="btn-inline-action btn-inline-cancel" onclick="undoTransfer(${r.id})">Undo</button>`;
    if (r.move_type === 'fill' && r.income_txn_id) return `<button type="button" class="btn-inline-action btn-inline-save" onclick="editFillFromDrawer('${escapeHtml(r.income_txn_id)}')">Edit fill</button>`;
    if (r.move_type === 'fill' && r.allocation_id) return `<button type="button" class="btn-inline-action btn-inline-cancel" onclick="undoFillFromDrawer(${r.allocation_id})">Undo</button>`;
    return '';
}

function editFillFromDrawer(txnId) {
    closeEnvDrawer();
    openAllocModal(txnId);
}

async function undoFillFromDrawer(allocationId) {
    if (!confirm('Undo this fill? The money goes back to Unallocated.')) return;
    try {
        await apiPost('/api/allocations/void', { allocation_id: allocationId });
        await loadEnvelopesTab();
    } catch (err) { showToast(err.message, true); }
}

async function undoTransfer(id) {
    if (!confirm('Undo this transfer?')) return;
    try {
        await apiPost('/api/moves/void', { id });
        await loadEnvelopesTab();
    } catch (err) { showToast(err.message, true); }
}
