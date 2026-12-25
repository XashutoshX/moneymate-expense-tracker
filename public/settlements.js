import { outstanding } from './splits.js';

const $ = selector => document.querySelector(selector);
const money = value => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(value / 100);
const node = (tag, text = '', className = '') => { const el = document.createElement(tag); el.textContent = text; el.className = className; return el; };
const button = (text, className, onclick) => { const el = node('button', text, className); el.type = 'button'; el.onclick = onclick; return el; };
const shortDate = at => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(at));
const count = number => `${number} ${number === 1 ? 'person' : 'people'}`;
const HISTORY_PREVIEW = 8;

export function setupSettlements(api, getPeople, getTransactions, onChange) {
  let active, batchId, showAllHistory = false;
  const open = () => {
    const balance = outstanding(getTransactions(), getPeople());
    return getPeople().map((person, index) => ({ person, index, balance: balance.get(person.id) }));
  };
  function avatar(person, index) {
    const el = node('span', person.name.trim().slice(0, 1).toUpperCase(), `balance-card-avatar avatar-tone-${index % 4}`);
    el.setAttribute('aria-hidden', 'true'); return el;
  }

  function renderSummary(entries) {
    const owed = entries.filter(entry => entry.balance > 0), owing = entries.filter(entry => entry.balance < 0);
    const sum = list => list.reduce((total, entry) => total + Math.abs(entry.balance), 0);
    const net = sum(owed) - sum(owing);
    $('#people-summary').hidden = !entries.length;
    $('#people-summary').replaceChildren(...[
      ['You are owed', sum(owed), owed.length ? `by ${count(owed.length)}` : 'Nobody owes you', owed.length ? 'receivable' : ''],
      ['You owe', sum(owing), owing.length ? `to ${count(owing.length)}` : 'You owe nobody', owing.length ? 'owed' : ''],
      ['Net balance', Math.abs(net), net > 0 ? 'in your favour' : net < 0 ? 'you owe overall' : 'All square', net > 0 ? 'receivable' : net < 0 ? 'owed' : '']
    ].map(([label, value, detail, tone]) => {
      const item = node('div'); item.append(node('dt', label), node('dd', money(value), tone), node('dd', detail, 'people-summary-detail')); return item;
    }));
    $('#settle-many').hidden = !owed.length && !owing.length;
  }
  function renderCards(entries) {
    $('#people-empty').hidden = entries.length > 0;
    $('#people-cards').replaceChildren(...entries.map(({ person, index, balance }) => {
      const card = node('article', '', 'balance-card'), heading = node('div', '', 'balance-card-heading');
      heading.append(avatar(person, index), node('h3', person.name, 'balance-card-name'));
      const last = person.settlements.at(-1);
      card.append(heading,
        node('p', balance > 0 ? 'Owes you' : balance < 0 ? 'You owe' : 'Settled up', 'balance-card-label'),
        node('strong', money(Math.abs(balance)), `balance-card-amount ${balance > 0 ? 'receivable' : balance < 0 ? 'owed' : 'settled'}`),
        node('small', last ? `Last settled ${shortDate(last.at)}` : balance ? 'From shared expenses' : 'No shared balance', 'balance-card-detail'));
      if (balance) {
        const settle = button('Settle up', 'secondary', () => openOne(person.id));
        settle.setAttribute('aria-label', `Settle up with ${person.name}`); card.append(settle);
      }
      return card;
    }));
  }
  function renderHistory() {
    const history = getPeople().flatMap(person => person.settlements.map(entry => ({ ...entry, person }))).sort((a, b) => b.at.localeCompare(a.at));
    $('#settlement-history').hidden = !history.length;
    $('#settlement-history-list').replaceChildren(...history.slice(0, showAllHistory ? undefined : HISTORY_PREVIEW).map(entry => {
      const row = node('li'), text = node('div');
      const paid = entry.amount > 0 ? `${entry.person.name} paid you` : `You paid ${entry.person.name}`;
      text.append(node('strong', paid), node('small', shortDate(entry.at)));
      const undoButton = button('Undo', 'secondary', async () => {
        if (!confirm(`Undo "${paid} ${money(Math.abs(entry.amount))}"? The amount goes back onto the balance.`)) return;
        undoButton.disabled = true; await undo(entry.id); undoButton.disabled = false;
      });
      undoButton.setAttribute('aria-label', `Undo: ${paid} ${money(Math.abs(entry.amount))}`);
      row.append(text, node('span', money(Math.abs(entry.amount)), `settlement-amount ${entry.amount > 0 ? 'receivable' : 'owed'}`), undoButton); return row;
    }));
    $('#settlement-history-more').hidden = history.length <= HISTORY_PREVIEW;
    $('#settlement-history-more').textContent = showAllHistory ? 'Show fewer' : `Show all ${history.length}`;
  }
  function render() { const entries = open(); renderSummary(entries); renderCards(entries); renderHistory(); }

  function announce(message, undoId) {
    const status = $('#people-tab-status'); status.replaceChildren(node('span', message));
    if (!undoId) return;
    const undoButton = button('Undo', 'secondary', async () => { undoButton.disabled = true; await undo(undoId); });
    status.append(undoButton); undoButton.focus({ preventScroll: true });
    status.scrollIntoView({ block: 'nearest' });
  }
  async function undo(id) {
    try { onChange(await api('/api/settlements/' + encodeURIComponent(id), 'DELETE')); announce('Settlement undone. The balance is back.'); }
    catch (error) { announce(error.message); }
  }
  async function save(dialog, submit, settlements, message) {
    const error = dialog.querySelector('[role=alert]'); submit.disabled = true; error.textContent = '';
    try {
      onChange(await api('/api/settlements', 'POST', { batchId, settlements }));
      dialog.close(); announce(message, batchId);
    } catch (failure) { error.textContent = failure.message; }
    finally { submit.disabled = false; }
  }

  // One person: any amount up to the full balance.
  const amountPaise = () => Math.round(Number($('#settle-amount').value) * 100);
  function openOne(id) {
    active = open().find(entry => entry.person.id === id); batchId = crypto.randomUUID();
    const { person, balance } = active, full = Math.abs(balance);
    $('#settle-one-title').textContent = `Settle up with ${person.name}`;
    $('#settle-one-direction').textContent = balance > 0 ? `${person.name} owes you ${money(full)}.` : `You owe ${person.name} ${money(full)}.`;
    $('#settle-amount-label').textContent = balance > 0 ? 'Amount they paid you (INR)' : 'Amount you paid them (INR)';
    $('#settle-amount').max = (full / 100).toFixed(2); $('#settle-amount').value = (full / 100).toFixed(2);
    $('#settle-one-error').textContent = ''; updateOne();
    $('#settle-one-dialog').showModal(); $('#settle-amount').select();
  }
  function updateOne() {
    const full = Math.abs(active.balance), amount = amountPaise(), valid = amount > 0 && amount <= full;
    $('#settle-one-save').disabled = !valid;
    $('#settle-one-remaining').textContent = !valid ? `Enter an amount from ${money(1)} to ${money(full)}.`
      : amount === full ? 'This clears the full balance.' : `${money(full - amount)} will still be outstanding.`;
  }
  $('#settle-amount').oninput = updateOne;
  $('#settle-full').onclick = () => { $('#settle-amount').value = $('#settle-amount').max; updateOne(); };
  $('#settle-one-cancel').onclick = () => $('#settle-one-dialog').close();
  $('#settle-one-form').onsubmit = event => {
    event.preventDefault();
    const { person, balance } = active, amount = amountPaise();
    return save($('#settle-one-dialog'), $('#settle-one-save'), [{ personId: person.id, amount: Math.sign(balance) * amount }],
      balance > 0 ? `Recorded ${money(amount)} from ${person.name}.` : `Recorded ${money(amount)} paid to ${person.name}.`);
  };

  // Several people: each selected balance is cleared in full.
  const boxes = () => [...$('#settle-people').querySelectorAll('input')];
  const selected = () => boxes().filter(box => box.checked).map(box => ({ personId: box.value, amount: Number(box.dataset.amount) }));
  function updateMany() {
    const chosen = selected(), all = boxes();
    const total = sign => chosen.filter(item => Math.sign(item.amount) === sign).reduce((sum, item) => sum + Math.abs(item.amount), 0);
    $('#settle-all').checked = chosen.length === all.length;
    $('#settle-all').indeterminate = chosen.length > 0 && chosen.length < all.length;
    $('#settle-receive').textContent = money(total(1)); $('#settle-pay').textContent = money(total(-1));
    $('#settle-many-save').disabled = !chosen.length;
    $('#settle-many-save').textContent = chosen.length ? `Settle ${count(chosen.length)}` : 'Select people';
  }
  $('#settle-many').onclick = () => {
    batchId = crypto.randomUUID();
    $('#settle-people').replaceChildren(...open().filter(entry => entry.balance).map(({ person, index, balance }) => {
      const label = node('label', '', 'settle-person'), box = document.createElement('input');
      box.type = 'checkbox'; box.value = person.id; box.dataset.amount = balance; box.checked = true;
      const text = node('span', '', 'settle-person-name'); text.append(node('strong', person.name), node('small', balance > 0 ? 'Owes you' : 'You owe'));
      label.append(box, avatar(person, index), text, node('span', money(Math.abs(balance)), `settlement-amount ${balance > 0 ? 'receivable' : 'owed'}`));
      return label;
    }));
    $('#settle-many-error').textContent = ''; updateMany(); $('#settle-many-dialog').showModal();
  };
  $('#settle-people').onchange = updateMany;
  $('#settle-all').onchange = event => { for (const box of boxes()) box.checked = event.target.checked; updateMany(); };
  for (const [id, sign] of [['#settle-only-owed', 1], ['#settle-only-owing', -1]]) $(id).onclick = () => { for (const box of boxes()) box.checked = Math.sign(box.dataset.amount) === sign; updateMany(); };
  $('#settle-many-cancel').onclick = () => $('#settle-many-dialog').close();
  $('#settle-many-form').onsubmit = event => {
    event.preventDefault(); const chosen = selected();
    return save($('#settle-many-dialog'), $('#settle-many-save'), chosen, `Settled up with ${count(chosen.length)}.`);
  };

  $('#settlement-history-more').onclick = () => { showAllHistory = !showAllHistory; renderHistory(); };
  return { render };
}
