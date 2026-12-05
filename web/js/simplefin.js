/* Import tab: bank sync through SimpleFIN Bridge. A sync downloads posted transactions, then they go through the same
   review grid, rules and duplicate checks as bank files (importShowPreview in import.js). Nothing is saved until Save. */

let sfState = null;              // the server's answer: connection, accounts from the last download, problems, preview
let sfBusy = false;

document.addEventListener('tabchange', (e) => {
    if (e.detail.tab === 'import' && sfState === null) sfLoadStatus();
});

async function sfLoadStatus() {
    try {
        sfState = await api('/api/simplefin/status');
    } catch (err) {
        sfState = { connected: false, load_error: err.message };
    }
    sfRender();
}

// When SimpleFIN last heard from a bank, in this computer's time: "11/02/2026 4:40 PM"
function sfWhen(iso) {
    const d = iso ? new Date(iso) : null;
    if (!d || isNaN(d)) return '';
    return `${formatDisplayDate(toInputDateFormat(d))} ${sfTime(d)}`;
}

function sfTime(d) {
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

// Whole days from today: 0 today, -1 yesterday, 1 tomorrow
function sfDayDiff(d) {
    const midnight = x => new Date(x.getFullYear(), x.getMonth(), x.getDate());
    return Math.round((midnight(d) - midnight(new Date())) / 86400000);
}

function sfDay(d) {
    return { '0': 'Today', '-1': 'Yesterday', '1': 'Tomorrow' }[sfDayDiff(d)] || formatDisplayDate(toInputDateFormat(d));
}

// "Today 4:20 PM", "Yesterday 3:14 PM", "11/30/2026 10:07 AM"
function sfRecent(iso) {
    const d = new Date(iso);
    return isNaN(d) ? '' : `${sfDay(d)} ${sfTime(d)}`;
}

// The same inside a sentence: "today", "yesterday", "11/30/2026"
function sfDayIn(iso) {
    const word = sfDay(new Date(iso));
    return /^[A-Z]/.test(word) ? word.toLowerCase() : word;
}

// Minutes after midnight as a clock time: 625 -> "10:25 AM"
function sfClock(min) {
    return sfTime(new Date(2000, 0, 1, Math.floor(min / 60), min % 60));
}

// A usual time: "3:11 – 3:32 PM", "11:50 AM – 12:20 PM"
function sfSpan(usual) {
    const from = sfClock(usual.start_min), to = sfClock(usual.end_min);
    if (usual.start_min === usual.end_min) return from;
    const half = /\s*[AP]M$/i, a = from.match(half), b = to.match(half);
    return `${a && b && a[0] === b[0] ? from.replace(half, '') : from} &ndash; ${to}`;
}

function sfStale(s) {
    return ((s && s.accounts) || []).filter(a => a.stale);
}

function sfRender() {
    const s = sfState || {};
    const sub = document.getElementById('sfSubtitle');
    const actions = document.getElementById('sfActions');
    sub.hidden = !!s.connected && !s.load_error;     // once connected, the tiles and table say it all
    if (s.load_error) {
        sub.textContent = 'Could not check bank sync: ' + s.load_error;
        actions.innerHTML = '<button class="btn-refresh" onclick="sfLoadStatus()">Try again</button>';
    } else if (!s.connected) {
        sub.innerHTML = 'Bring transactions in straight from your banks through SimpleFIN Bridge, instead of downloading files. They are reviewed here before anything is saved, the same as a file.';
        actions.innerHTML = '<button class="btn-modal-save" onclick="sfShowConnect(true)">Connect&hellip;</button>';
        sfHideAccounts();
    } else {
        const canMap = Array.isArray(s.accounts) && s.accounts.length > 0;
        actions.innerHTML = `
            <button class="btn-modal-save" id="btnSfSync" onclick="sfSync()" ${sfBusy ? 'disabled' : ''}>${sfBusy ? 'Downloading&hellip;' : 'Sync now'}</button>
            ${canMap ? '<button class="btn-refresh" onclick="sfShowAccounts()" title="Choose which EVBudget account each bank account goes to, and the day each one starts from">Accounts&hellip;</button>' : ''}
            <button class="btn-refresh" onclick="sfOpenBridge()" title="Fix a bank login, add a bank, or manage the subscription">SimpleFIN Bridge</button>
            <button class="btn-refresh" onclick="sfDisconnect()" title="Stop syncing. Saved transactions stay.">Disconnect</button>`;
    }
    const on = !!s.connected && !s.load_error;
    sfRenderErrors(on);
    sfRenderNotice(on);
    sfRenderBoard(on);
    sfRenderFine(on);
}

// Every problem SimpleFIN reported, as it asks apps to do, with what each means
function sfRenderErrors(on) {
    const box = document.getElementById('sfErrors');
    const errs = (on && sfState.errors) || [];
    const n = errs.filter(e => e.level !== 'note').length;
    box.hidden = errs.length === 0;
    box.classList.toggle('sf-notes-only', n === 0);    // red only for problems
    if (!errs.length) { box.innerHTML = ''; return; }
    const head = n
        ? `SimpleFIN reported ${n === 1 ? 'a problem' : n + ' problems'}${errs.length > n ? ' and a note' : ''}:`
        : `${errs.length === 1 ? 'A note' : 'Notes'} from SimpleFIN:`;
    box.innerHTML = `<strong>${head}</strong><ul>` +
        errs.map(e => `<li>${e.level === 'note' ? '' : escapeHtml(e.explain) + ' '}${e.message ? `<span class="${e.level === 'note' ? '' : 'import-hint'}">SimpleFIN said: &ldquo;${escapeHtml(e.message)}&rdquo;</span>` : escapeHtml(e.explain)}</li>`).join('') + '</ul>';
}

// Things to act on, kept above the numbers
function sfRenderNotice(on) {
    const box = document.getElementById('sfNotice');
    const s = sfState || {}, lines = [];
    if (on) {
        if (!s.synced_through && !(s.accounts || []).length) lines.push('Not synced yet: the first sync brings the last 90 days, and anything already saved from files is recognized.');
        if (s.range && s.cut_short) lines.push('The gap since the last sync was longer than SimpleFIN allows in one go, so the oldest days were not asked for: bring those in from a bank file.');
        if (s.reach_back) lines.push(`<strong>Press Sync now to bring in transactions from ${escapeHtml(formatDisplayDate(s.reach_back))}</strong> (an account's starting day was moved earlier).`);
    }
    box.hidden = lines.length === 0;
    box.innerHTML = lines.map(l => `<div>${l}</div>`).join('');
}

function sfMetric(name, value, sub, title) {
    return `<div class="sf-metric"${title ? ` title="${escapeHtml(title)}"` : ''}><div class="sf-metric-name">${name}</div><div class="sf-metric-value">${value}</div>${sub}</div>`;
}

function sfMetrics(s) {
    const r = s.refresh, banks = r.connections.length;
    const note = text => `<div class="sf-metric-sub">${text}</div>`;
    let best;
    if (r.best_after_min !== null) {
        best = [`After ${sfClock(r.best_after_min)}`, banks === 1 ? 'Your bank has usually updated by then' : `All ${banks} banks have usually updated by then`];
    } else if (!banks) {
        best = ['Learning', 'Shown after a few days of syncing'];
    } else if (r.learning && r.learning.days_seen < r.learning.days_needed) {
        best = ['Learning', `${r.learning.days_seen} of ${r.learning.days_needed} days seen`];
    } else {
        best = ['Varies', 'No one time of day suits all your banks'];
    }
    const used = s.requests_today, limit = s.daily_limit;
    return sfMetric('Best time to sync', best[0], note(best[1]))
        + sfMetric('Last download', s.last_download ? escapeHtml(sfRecent(s.last_download)) : '&mdash;',
            note((s.last_download ? '' : 'Time recorded from your next sync. ') + (s.synced_through ? `Saved through ${escapeHtml(formatDisplayDate(s.synced_through))}` : 'Nothing saved from a sync yet')))
        + sfMetric('Downloads today', `${used} <small>of ${limit}</small>`,
            `<div class="sf-meter"><i style="width:${Math.min(100, Math.round(used * 100 / limit))}%"></i></div>`,
            `SimpleFIN asks apps for no more than 24 downloads a day. EVBudget stops at ${limit}.`);
}

// "Usually updates", one cell for all of a bank's accounts
function sfUsualCell(bank, needed) {
    const sub = text => `<div class="import-file-sub">${text}</div>`;
    const days = n => `seen on ${n} day${n === 1 ? '' : 's'}`;
    if (bank && bank.usual) {
        const odd = bank.others;
        const also = odd.length ? sub(`<span title="${escapeHtml(odd.map(sfWhen).join(', '))}">also ${odd.length > 3 ? `${odd.length - 3} earlier, ` : ''}${odd.slice(-3).map(t => escapeHtml(sfShort(t))).join(', ')}*</span>`) : '';
        return sfSpan(bank.usual) + sub(days(bank.days_seen)) + also;
    }
    const seen = bank ? bank.days_seen : 0;
    return seen >= needed ? 'Times vary' + sub(days(seen)) : '<span class="import-muted">Learning</span>' + sub(`${seen} of ${needed} days`);
}

// "11/27 8:56 AM"
function sfShort(iso) {
    const d = new Date(iso);
    return `${formatDisplayDate(toInputDateFormat(d)).slice(0, 5)} ${sfTime(d)}`;
}

function sfUpdatedCell(a) {
    if (!a.updated) return '&mdash;';
    const d = new Date(a.updated), diff = sfDayDiff(d);
    const sub = diff === 0 || diff === -1 ? formatDisplayDate(toInputDateFormat(d)) : diff < 0 ? `${-diff} days ago` : '';
    return `${escapeHtml(sfRecent(a.updated))}<div class="import-file-sub">${escapeHtml(sub)}</div>`;
}

function sfStatusCell(a) {
    if (!a.status) return '&mdash;';
    const label = { current: 'Current', due: 'Due now', late: 'Late' }[a.status];
    let why = '';
    if (a.status === 'current' && a.due_from) why = `next expected ${sfDayIn(a.due_from)} from ${sfTime(new Date(a.due_from))}`;
    else if (a.status === 'due') why = `expected ${sfDayIn(a.due_by)} by ${sfTime(new Date(a.due_by))}`;
    else if (a.status === 'late') why = a.due_by ? `was expected ${sfDayIn(a.due_by)} by ${sfTime(new Date(a.due_by))}` : 'no news for over a day';
    return `<span class="sf-pill sf-pill-${a.status}">${label}</span>${why ? `<div class="import-file-sub">${escapeHtml(why)}</div>` : ''}`;
}

// The tiles, and one table of bank accounts: when SimpleFIN last heard from each and when it usually does
function sfRenderBoard(on) {
    const board = document.getElementById('sfBoard');
    const s = sfState || {};
    const accounts = (on && s.accounts) || [];
    board.hidden = accounts.length === 0;
    if (board.hidden) return;
    document.getElementById('sfMetrics').innerHTML = sfMetrics(s);

    const learned = new Map(s.refresh.connections.map(c => [c.connection, c]));
    const banks = new Map();
    accounts.filter(a => !a.ignore).forEach(a => {
        const name = a.connection || 'Bank';
        if (!banks.has(name)) banks.set(name, []);
        banks.get(name).push(a);
    });
    const when = name => { const b = learned.get(name); return b && b.usual ? b.usual.start_min : 1440; };
    const order = Array.from(banks.keys()).sort((x, y) => when(x) - when(y) || x.localeCompare(y));   // by time of day
    document.getElementById('sfBanksBody').innerHTML = order.map(name => {
        const list = banks.get(name);
        return list.map((a, i) => `
            <tr>
                <td><div style="font-weight:600;">${escapeHtml(a.name || 'Not set up yet')}</div><div class="import-file-sub">${escapeHtml(a.sf_name)}</div></td>
                ${i ? '' : `<td rowspan="${list.length}">${escapeHtml(name)}</td>`}
                <td>${sfUpdatedCell(a)}</td>
                ${i ? '' : `<td rowspan="${list.length}">${sfUsualCell(learned.get(name), s.refresh.days_needed)}</td>`}
                <td>${sfStatusCell(a)}</td>
            </tr>`).join('');
    }).join('') || '<tr><td colspan="5" class="import-more">Every bank account is left out.</td></tr>';

    const out = accounts.filter(a => a.ignore);
    const from = Array.from(new Set(out.map(a => a.connection).filter(Boolean)));
    const what = from.length === 1 ? `${out.length} ${from[0]} account${out.length === 1 ? '' : 's'}` : `${out.length} account${out.length === 1 ? '' : 's'}`;
    document.getElementById('sfLeftOut').innerHTML = out.length
        ? `${escapeHtml(what)} ${out.length === 1 ? 'is' : 'are'} left out${from.length > 1 ? ` (${escapeHtml(from.join(', '))})` : ''}. <a href="#" onclick="sfShowAccounts(); return false;">Change under Accounts&hellip;</a>`
        : '';
}

// The explanations, in small print at the bottom of the card
function sfRenderFine(on) {
    const box = document.getElementById('sfFine');
    box.hidden = !on;
    if (!on) return;
    const s = sfState;
    const connection = [`Connected to ${escapeHtml(s.host)}.`];
    if (s.range) connection.push(`This download covered ${escapeHtml(formatDisplayDate(s.range.start))} to ${escapeHtml(formatDisplayDate(s.range.end))}.`);
    if (s.synced_through) connection.push('The next sync starts a few days before the saved date, to catch late postings.');
    const odd = !!s.refresh && s.refresh.connections.some(c => c.others.length);
    box.innerHTML = [
        connection.join(' '),
        'Status is as of your last download. SimpleFIN checks each bank about once a day; if a bank stays late, open SimpleFIN Bridge: it may need you to sign in again there.',
        'Usual times are learned from your own syncs, on this computer&rsquo;s clock, so syncing once a day shows at most one update a day for each bank.'
            + (odd ? ' *A time far from usual may have been a refresh started by hand. When several banks update together like that, it isn&rsquo;t counted toward any usual time.' : ''),
        'SimpleFIN limits how often apps may download, and turns off access for apps that keep going over.'
    ].map(l => `<div>${l}</div>`).join('');
}

// ---------------------------------------------------------------------
// Connect / disconnect
// ---------------------------------------------------------------------
function sfShowConnect(show) {
    document.getElementById('sfConnect').hidden = !show;
    document.getElementById('sfConnectNote').textContent = '';
    if (show) {
        document.getElementById('sfToken').value = '';
        document.getElementById('sfToken').focus();
    }
}

async function sfConnect() {
    const token = document.getElementById('sfToken').value.trim();
    const note = document.getElementById('sfConnectNote');
    if (!token) { note.textContent = 'Paste the setup token first.'; return; }
    const btn = document.getElementById('btnSfConnect');
    btn.disabled = true;
    note.textContent = 'Connecting…';
    try {
        sfState = await apiPost('/api/simplefin/connect', { token });
        document.getElementById('sfToken').value = '';
        sfShowConnect(false);
        sfRender();
        showToast('Bank sync connected. Press Sync now to download transactions.');
    } catch (err) {
        note.textContent = err.message;
    } finally {
        btn.disabled = false;
    }
}

async function sfDisconnect() {
    if (!confirm('Stop bank sync for this budget?\n\nTransactions already saved stay. Your account choices are kept in case you connect again. To cut off access completely, also remove EVBudget under Apps at SimpleFIN Bridge.')) return;
    try {
        sfState = await apiPost('/api/simplefin/disconnect');
        sfRender();
        showToast('Bank sync disconnected.');
    } catch (err) { showToast(err.message, true); }
}

async function sfOpenBridge() {
    const url = (sfState && sfState.bridge_url) || 'https://beta-bridge.simplefin.org';
    try { await apiPost('/api/open-link', { url }); } catch (err) { showToast(err.message, true); }
}

// ---------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------
async function sfSync() {
    if (sfBusy) return;
    sfBusy = true;
    sfRender();
    try {
        sfHandle(await apiPost('/api/simplefin/sync'));
    } catch (err) {
        showToast('Bank sync: ' + err.message, true);
        sfLoadStatus();
    } finally {
        sfBusy = false;
        sfRender();
    }
}

function sfHandle(res) {
    sfState = res;
    sfRender();
    if (res.needs_mapping) {
        sfShowAccounts(true);
    } else if (res.preview) {
        sfHideAccounts();
        importShowPreview(res.preview, 'sync');
        const n = res.preview.summary.new - (res.preview.summary.likely_duplicates || 0);
        const stale = sfStale(res).length;
        showToast(n ? `${n} new transaction${n === 1 ? '' : 's'} to review.`
            : stale ? 'Nothing new yet: some of your banks are late updating at SimpleFIN (see Bank sync).'
            : 'Nothing new from your banks.');
    } else {
        // Account choices saved with nothing downloaded in this session
        sfHideAccounts();
        showToast(res.reach_back ? `Saved. Press Sync now to bring in transactions from ${formatDisplayDate(res.reach_back)}.` : 'Saved. The next sync uses these choices.');
    }
}

// After Save: show the same download again, so the grid marks what was just saved, without downloading again
async function sfAfterSave() {
    try {
        importShowPreview(await apiPost('/api/simplefin/preview'), 'sync', true);
    } catch (err) { showToast(err.message, true); }
    sfLoadStatus();
}

// ---------------------------------------------------------------------
// Where each bank account goes
// ---------------------------------------------------------------------
// keep: choices typed into the open screen ({key: {use, name, start}}), kept when it is drawn again
function sfShowAccounts(firstTime, keep) {
    const s = sfState;
    if (!s || !s.accounts) return;
    const unmapped = s.accounts.filter(a => !a.mapped).length;
    document.getElementById('sfAccountsIntro').innerHTML = unmapped
        ? `<strong>${unmapped === s.accounts.length ? 'Tell EVBudget where each bank account goes.' : `${unmapped} new bank account${unmapped === 1 ? '' : 's'} to set up.`}</strong>
           Choose the account from your Accounts list (rows already saved from files are recognized, not saved twice). If it isn't there, choose <em>Add a new account</em> to add it first. Untick loans and investment accounts you don't budget from.
           The starting day leaves out older transactions; for an account you already import files for, it starts a week before the newest saved one.`
        : 'Change where a bank account goes, the day it starts from, or leave one out. Changes apply to this download and every sync after it; moving a starting day earlier makes the next sync reach back to it. Transactions already saved are not moved (use Accounts &rarr; Merge for that).';
    const options = s.account_options || [];
    document.getElementById('sfAccountsBody').innerHTML = s.accounts.map((a, i) => {
        const k = (keep || {})[a.key];
        const use = k ? k.use : !a.ignore;
        const name = k ? k.name : (a.name || '');
        const start = k ? k.start : (a.start_date || '');
        return `
        <tr data-i="${i}" class="${use ? '' : 'import-row-skipped'}">
            <td style="text-align:center;"><input type="checkbox" class="txn-checkbox sf-use" ${use ? 'checked' : ''} onchange="this.closest('tr').classList.toggle('import-row-skipped', !this.checked)"></td>
            <td><div style="font-weight:500;">${escapeHtml(a.sf_name)}</div>
                <div class="import-file-sub">${escapeHtml(a.connection)}${a.balance ? ` &middot; balance ${escapeHtml(a.balance)} ${escapeHtml(a.currency || '')}` : ''}
                ${a.posted != null ? `&middot; ${a.posted} posted${a.pending ? `, ${a.pending} pending` : ''}${a.first_date ? `, ${escapeHtml(formatDisplayDate(a.first_date))} to ${escapeHtml(formatDisplayDate(a.last_date))}` : ''}` : ''}</div>
                ${a.saved_through ? `<div class="import-file-sub">Saved in EVBudget through ${escapeHtml(formatDisplayDate(a.saved_through))}</div>` : ''}
                ${a.updated ? `<div class="import-file-sub${a.stale ? ' sf-stale' : ''}" title="When SimpleFIN last got news from this bank. Newer transactions can't come in until it checks again.">SimpleFIN last updated ${escapeHtml(sfWhen(a.updated))}${a.stale ? ' (late)' : ''}</div>` : ''}</td>
            <td>${sfAccountSelect(options, name)}<div class="import-file-sub sf-type">${escapeHtml(sfTypeOf(name))}</div></td>
            <td><input type="date" class="input-text import-mini sf-start" value="${escapeHtml(start)}"></td>
        </tr>`;
    }).join('');
    document.getElementById('sfAccountsNote').textContent = '';
    document.getElementById('btnSfAccountsCancel').hidden = !!unmapped;
    document.getElementById('sfAccounts').hidden = false;
    document.getElementById('sfAccounts').scrollIntoView({ behavior: 'smooth', block: firstTime ? 'nearest' : 'center' });
}

function sfHideAccounts() {
    document.getElementById('sfAccounts').hidden = true;
}

// Bank accounts go to accounts on the Accounts list; the last choice sends the person there to add one first
function sfAccountSelect(options, selected) {
    return `<select class="select-input import-mini sf-name" data-prev="${escapeHtml(selected || '')}" onchange="sfAccountChosen(this)">
        <option value="" ${selected ? '' : 'selected'}>Choose an account&hellip;</option>
        ${options.map(o => `<option value="${escapeHtml(o.name)}" ${o.name === selected ? 'selected' : ''}>${escapeHtml(o.name)}</option>`).join('')}
        <option value="__add">+ Add a new account&hellip;</option>
    </select>`;
}

function sfTypeOf(name) {
    const o = ((sfState && sfState.account_options) || []).find(x => x.name === name);
    return o ? o.account_type : '';
}

// What the open screen says now, by bank account
function sfReadAccountForm() {
    const out = {};
    document.querySelectorAll('#sfAccountsBody tr').forEach(tr => {
        const a = sfState.accounts[parseInt(tr.dataset.i, 10)];
        if (!a) return;
        const sel = tr.querySelector('.sf-name');
        out[a.key] = {
            use: tr.querySelector('.sf-use').checked, name: sel.value === '__add' ? (sel.dataset.prev || '') : sel.value,
            start: tr.querySelector('.sf-start').value || ''
        };
    });
    return out;
}

function sfAccountChosen(sel) {
    const tr = sel.closest('tr');
    const a = sfState.accounts[parseInt(tr.dataset.i, 10)];
    if (sel.value !== '__add') {
        sel.dataset.prev = sel.value;
        tr.querySelector('.sf-type').textContent = sfTypeOf(sel.value);
        return;
    }
    sel.value = sel.dataset.prev || '';
    const keep = sfReadAccountForm();
    acctGoAdd(a.sf_name, a.sf_name, '', async (name) => {
        keep[a.key] = Object.assign({}, keep[a.key], { name, use: true });
        await sfRefreshAccountChoices(keep);
    });
}

// The Accounts list may have changed: fetch it again, keeping what was chosen on the open screen
async function sfRefreshAccountChoices(keep) {
    if (!sfState || !sfState.connected) return;
    const open = !document.getElementById('sfAccounts').hidden;
    const form = keep || (open ? sfReadAccountForm() : null);
    try {
        sfState = await api('/api/simplefin/status');
    } catch (err) {
        return;
    }
    sfRender();
    if (open || keep) {
        const names = new Set((sfState.account_options || []).map(o => o.name));
        Object.values(form || {}).forEach(k => { if (k.name && !names.has(k.name)) k.name = ''; });
        sfShowAccounts(false, form);
    }
}

async function sfSaveAccounts() {
    const rows = Array.from(document.querySelectorAll('#sfAccountsBody tr'));
    const accounts = rows.map(tr => {
        const a = sfState.accounts[parseInt(tr.dataset.i, 10)];
        return {
            key: a.key, sf_name: a.sf_name, ignore: !tr.querySelector('.sf-use').checked, name: tr.querySelector('.sf-name').value,
            start_date: tr.querySelector('.sf-start').value || null
        };
    });
    const missing = accounts.find(a => !a.ignore && !a.name);
    if (missing) {
        document.getElementById('sfAccountsNote').textContent = `Choose an account for ${missing.sf_name}, or untick it. If it isn't in the list, choose "Add a new account".`;
        return;
    }
    try {
        sfHandle(await apiPost('/api/simplefin/accounts', { accounts }));
    } catch (err) {
        document.getElementById('sfAccountsNote').textContent = err.message;
    }
}
