/* "Who is this?": work out which business a payment went to, from the bank's wording.
 *
 * Any screen can use it:
 *
 *   openMerchantLookup(txn, { onApply, noEnvelope, envelopeHint })
 *
 * txn: the transaction's own fields: raw_name, and as many as are known of txn_id, name, check_num, date, amount,
 *      account_name, envelope, other_texts, mcc.
 * onApply({ name, envelope, rulePhrase }): called when "Use this" is pressed. The dialog saves nothing itself.
 *      envelope is '' when none was chosen; rulePhrase is the bank text a rule could look for ('' if none fits).
 */

let lookupState = null;     // { txn, opts, data, found, choice, expanded, nameTouched, envelopeTouched, seq }
let lookupSeq = 0;

const LOOKUP_MATCH = {
    strong: ['Strong match', 'The name matches, and so does the town (or the bank text names no town).'],
    possible: ['Possible', 'Part of this matches, or the town could not be confirmed. Check it before using it.'],
    weak: ['Weak', 'Only some of the name matches. Treat it as a hint.']
};

document.addEventListener('DOMContentLoaded', () => {
    window.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMerchantLookup(); });
});

const lookupEl = (id) => document.getElementById(id);

async function openMerchantLookup(txn, opts) {
    lookupState = { txn, opts: opts || {}, data: null, found: null, choice: -1, expanded: false, nameTouched: false, envelopeTouched: false, seq: ++lookupSeq };
    const bank = (txn.raw_name || txn.name || '').replace(/\s+/g, ' ').trim();
    lookupEl('lookupBank').textContent = bank;
    lookupEl('lookupFacts').innerHTML = [
        ['Date', txn.date ? formatDisplayDate(txn.date) : ''],
        ['Amount', typeof txn.amount === 'number' ? (txn.amount < 0 ? '-' : '+') + formatCurrency(Math.abs(txn.amount)) : ''],
        ['Account', txn.account_name || ''],
        ['Envelope now', txn.envelope || 'None']
    ].filter(f => f[1]).map(f => `<div class="ml-fact"><div class="ml-k">${f[0]}</div><div class="ml-v">${escapeHtml(f[1])}</div></div>`).join('');
    lookupEl('lookupQuery').value = '';
    lookupEl('lookupName').value = txn.name || bank;
    ['lookupNotes', 'lookupHistory', 'lookupSent', 'lookupNameFrom', 'lookupEnvFrom'].forEach(id => { lookupEl(id).innerHTML = ''; });
    lookupEl('lookupEnvelopeBox').hidden = !!lookupState.opts.noEnvelope;
    lookupEl('lookupEnvelope').innerHTML = '';
    lookupEl('lookupResults').innerHTML = '<div class="ml-small">Checking your saved purchases…</div>';
    lookupEl('lookupUse').disabled = true;
    lookupEl('lookupOverlay').classList.add('active');
    document.body.style.overflow = 'hidden';

    const state = lookupState;
    const data = await lookupAsk(state, { online: false });
    if (!data) return;
    state.data = data;
    lookupEl('lookupQuery').value = data.search_text;
    lookupRenderBasics();
    lookupRender();
    if (data.skip_reason || !data.search_text) return;
    await lookupSearch(state, '');
}

function closeMerchantLookup() {
    const overlay = lookupEl('lookupOverlay');
    if (!overlay || !overlay.classList.contains('active')) return;
    overlay.classList.remove('active');
    lookupState = null;
    if (!document.querySelector('.modal-overlay.active')) document.body.style.overflow = '';
}

// One question to the server. Answers that arrive after the dialog moved on are dropped.
async function lookupAsk(state, extra) {
    const seq = state.seq = ++lookupSeq;
    try {
        const data = await apiPost('/api/merchant-lookup', Object.assign({ txn: state.txn }, extra));
        return lookupState === state && state.seq === seq ? data : null;
    } catch (err) {
        if (lookupState === state && state.seq === seq) {
            lookupEl('lookupResults').innerHTML = `<div class="ml-problem">The lookup didn't work: ${escapeHtml(err.message)}</div>`;
            lookupEl('lookupSearchBtn').disabled = false;
        }
        return null;
    }
}

async function lookupSearch(state, query) {
    lookupEl('lookupResults').innerHTML = '<div class="ml-small ml-working">Searching OpenStreetMap and Wikipedia…</div>';
    lookupEl('lookupSent').innerHTML = '';
    lookupEl('lookupSearchBtn').disabled = true;
    state.found = null;
    state.choice = -1;
    state.expanded = false;
    lookupPrefill();
    const data = await lookupAsk(state, { online: true, query });
    if (!data) return;
    lookupEl('lookupSearchBtn').disabled = false;
    state.found = data;
    state.choice = data.confident ? 0 : -1;
    lookupRender();
}

function merchantSearchAgain() {
    const box = lookupEl('lookupQuery');
    if (!lookupState || !lookupState.data || lookupEl('lookupSearchBtn').disabled) return;
    if (!box.value.trim()) { box.focus(); return; }
    lookupSearch(lookupState, box.value.trim());
}

async function merchantSearchWeb() {
    try {
        await apiPost('/api/web-search', { query: lookupEl('lookupQuery').value.trim() });
        showToast('Opened the search in your web browser.');
    } catch (err) {
        showToast(err.message, true);
    }
}

// What the budget and the bank already say: shown at once, and unchanged by searching
function lookupRenderBasics() {
    const d = lookupState.data;
    const notes = d.notes.slice();
    if (d.bank_name && d.bank_name.toLowerCase() !== (lookupState.txn.name || '').toLowerCase()) notes.push(`Your bank also calls it “${d.bank_name}”.`);
    if (d.merchant_type) notes.push(`The card network lists this as: ${d.merchant_type.label}.`);
    lookupEl('lookupNotes').innerHTML = notes.map(escapeHtml).join('<br>');
    lookupEl('lookupHistory').innerHTML = lookupHistoryHtml(d.history);
    const envelope = lookupEl('lookupEnvelope');
    envelope.innerHTML = '<option value="">(No envelope)</option>' + d.envelopes.map(n => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('');
}

function lookupHistoryHtml(h) {
    if (!h || !h.count) return '<div class="ml-small">No saved purchases in your budget match this one.</div>';
    const n = h.count;
    const top = h.envelopes[0];
    let where = '';
    if (top && top.count === n) where = `, all in <b>${escapeHtml(top.name)}</b>`;
    else if (top) where = ', mostly ' + h.envelopes.map(e => `<b>${escapeHtml(e.name)}</b> (${e.count})`).join(', ');
    const lead = h.similar ? 'Similar names in your budget.' : 'You’ve paid this before.';
    const what = h.similar ? `saved purchase${n === 1 ? '' : 's'} start${n === 1 ? 's' : ''} with the same word` : `saved purchase${n === 1 ? '' : 's'} like this`;
    return `<div class="ml-history ${h.similar ? 'ml-similar' : ''}"><b>${lead}</b> ${n.toLocaleString()} ${what}${where}. Latest ${escapeHtml(formatDisplayDate(h.latest))}.</div>`;
}

function lookupPill(level) {
    const [label, tip] = LOOKUP_MATCH[level];
    return `<span class="ml-pill ml-${level}" title="${escapeHtml(tip)}">${label}</span>`;
}

function lookupCard(c, i, pickable) {
    const checked = lookupState.choice === i;
    const about = [c.what, c.place].filter(Boolean).map(escapeHtml).join(' &middot; ');
    return `<label class="ml-option ${checked ? 'selected' : ''}">
        ${pickable ? `<input type="radio" name="lookupChoice" ${checked ? 'checked' : ''} onchange="lookupChoose(${i})">` : ''}
        <span><span class="ml-option-name">${escapeHtml(c.name)}</span>${lookupPill(c.match)}
        <span class="ml-option-about">${about}</span><span class="ml-small">From ${escapeHtml(c.source)}</span></span></label>`;
}

function lookupResultsHtml() {
    const s = lookupState;
    if (!s.found) {
        if (!s.data.skip_reason) return '';
        return `<div><b>Not searched online.</b><div class="ml-small">${escapeHtml(s.data.skip_reason)} To look anyway, type a business name above and press Search.</div></div>`;
    }
    const list = s.found.candidates;
    const problems = s.found.problems.map(p => `<div class="ml-problem">${escapeHtml(p)}</div>`).join('');
    if (!list.length) {
        const none = s.found.problems.length ? '' : '<div><b>No business found by that name.</b><div class="ml-small">Shorten the search (try just the first word or two) and press Search, or use Search the web to look in your own browser.</div></div>';
        return problems + none;
    }
    if (s.found.confident && !s.expanded) {
        const more = list.length - 1;
        return problems + lookupCard(list[0], 0, false) + (more ? `<button type="button" class="ml-more" onclick="lookupExpand()">Not it? Show ${more} other possibilit${more === 1 ? 'y' : 'ies'}</button>` : '');
    }
    return problems + `<div class="ml-k">${s.found.confident ? 'Possibilities' : 'Not certain. It could be one of these'}</div>`
        + list.map((c, i) => lookupCard(c, i, true)).join('')
        + `<label class="ml-option ${s.choice < 0 ? 'selected' : ''}"><input type="radio" name="lookupChoice" ${s.choice < 0 ? 'checked' : ''} onchange="lookupChoose(-1)">
            <span><span class="ml-option-name">None of these</span><span class="ml-small">Keep the name as it is</span></span></label>`;
}

function lookupSentHtml() {
    const found = lookupState.found;
    if (!found) return 'Nothing has been sent online.';
    if (!found.sent.length) return 'Nothing was sent online.';
    const by = {};
    found.sent.forEach(x => { (by[x.to] = by[x.to] || []).push(`“${escapeHtml(x.text)}”`); });
    const parts = Object.keys(by).map(to => `to ${to}: ${by[to].join(', then ')}`);
    const credit = found.candidates.some(c => c.source === 'OpenStreetMap') ? ' Map data &copy; OpenStreetMap contributors.' : '';
    return `Sent ${parts.join('; ')}. Nothing else about the transaction.${credit}`;
}

function lookupRender() {
    lookupEl('lookupResults').innerHTML = lookupResultsHtml();
    lookupEl('lookupSent').innerHTML = lookupState.data.skip_reason && !lookupState.found ? 'Nothing has been sent online.' : (lookupState.found ? lookupSentHtml() : '');
    lookupPrefill();
}

function lookupChoose(i) {
    lookupState.choice = i;
    lookupRender();
}

function lookupExpand() {
    lookupState.expanded = true;
    lookupRender();
}

// Fills "Name it" and "Envelope" from the best evidence, unless the person has set them
function lookupPrefill() {
    const s = lookupState;
    if (!s || !s.data) return;
    const d = s.data, t = s.txn;
    const pick = s.found && s.choice >= 0 ? s.found.candidates[s.choice] : null;
    const bank = (t.raw_name || '').replace(/\s+/g, ' ').trim();
    const renamedAlready = t.name && t.name.trim() !== bank;

    if (!s.nameTouched) {
        const [name, from] = d.history.name ? [d.history.name, 'What you call it in your budget']
            : pick ? [pick.name, 'From ' + pick.source]
            : renamedAlready ? [t.name, 'What it’s called now']
            : d.bank_name ? [d.bank_name, 'From your bank']
            : [t.name || bank, 'The bank’s wording'];
        lookupEl('lookupName').value = name;
        lookupEl('lookupNameFrom').textContent = from;
    }
    if (!s.envelopeTouched) {
        const [envelope, from] = d.history.envelope ? [d.history.envelope, 'From your history']
            : pick && pick.envelope ? [pick.envelope, 'From the kind of business']
            : d.merchant_type && d.merchant_type.envelope ? [d.merchant_type.envelope, 'From the card network’s listing']
            : t.envelope ? [t.envelope, 'What it is now']
            : ['', 'Nothing to go on: choose one if you know'];
        const box = lookupEl('lookupEnvelope');
        box.value = d.envelopes.includes(envelope) ? envelope : '';
        const hint = s.opts.envelopeHint && box.value ? ' ' + s.opts.envelopeHint : '';
        lookupEl('lookupEnvFrom').textContent = from + (hint ? '.' + hint : '');
    }
    lookupCheckUse();
}

function lookupTouched(which) {
    if (!lookupState) return;
    lookupState[which + 'Touched'] = true;
    lookupEl(which === 'name' ? 'lookupNameFrom' : 'lookupEnvFrom').textContent = which === 'envelope' ? (lookupState.opts.envelopeHint || '') : '';
    lookupCheckUse();
}

// "Use this" only when it would change something
function lookupCheckUse() {
    const s = lookupState;
    const name = lookupEl('lookupName').value.trim();
    const envelope = s.opts.noEnvelope ? '' : lookupEl('lookupEnvelope').value;
    lookupEl('lookupUse').disabled = !s.data || !name || (name === (s.txn.name || '') && (!envelope || envelope === (s.txn.envelope || '')));
}

function merchantUse() {
    const s = lookupState;
    if (!s || !s.data) return;
    const found = {
        name: lookupEl('lookupName').value.trim(),
        envelope: s.opts.noEnvelope ? '' : lookupEl('lookupEnvelope').value,
        rulePhrase: s.data.rule_phrase
    };
    closeMerchantLookup();
    if (s.opts.onApply) s.opts.onApply(found);
}
