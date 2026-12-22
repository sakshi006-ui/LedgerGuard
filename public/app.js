const accountsGrid = document.getElementById('accounts-grid');
const fromSelect = document.getElementById('from-account');
const toSelect = document.getElementById('to-account');
const amountInput = document.getElementById('amount-inr');
const idempotencyInput = document.getElementById('idempotency-key');
const newKeyBtn = document.getElementById('new-key-btn');
const transferForm = document.getElementById('transfer-form');
const retryBtn = document.getElementById('retry-transfer-btn');
const feedbackEl = document.getElementById('transfer-feedback');
const togglePartnerBtn = document.getElementById('toggle-partner-btn');
const integrityBadge = document.getElementById('integrity-badge');
const outboxTbody = document.getElementById('outbox-tbody');
const outboxCount = document.getElementById('outbox-count');
const ledgerTbody = document.getElementById('ledger-tbody');
const ledgerCount = document.getElementById('ledger-count');

let accountsCache = [];
let hasInitializedSelects = false;

function formatInr(paise) {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 2,
  }).format(paise / 100);
}

function generateKey() {
  return `idem-${crypto.randomUUID().slice(0, 12)}`;
}

function showFeedback(message, variant) {
  const styles = {
    success: 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30',
    replay: 'bg-amber-500/15 text-amber-300 border border-amber-500/40',
    error: 'bg-rose-500/15 text-rose-300 border border-rose-500/40',
  };
  feedbackEl.className = `text-xs font-medium px-3 py-1.5 rounded-lg ${styles[variant] || styles.success}`;
  feedbackEl.textContent = message;
  feedbackEl.classList.remove('hidden');
}

function renderAccounts(accounts) {
  accountsCache = accounts;
  accountsGrid.innerHTML = accounts
    .map(
      (acc) => `
      <div class="bg-slate-900 border border-slate-800 rounded-xl p-4">
        <div class="flex items-center justify-between gap-2 mb-1">
          <span class="text-xs font-mono text-slate-400">${acc.accountNumber}</span>
          <span class="text-[11px] px-2 py-0.5 rounded bg-slate-800 text-slate-300">${acc.currency}</span>
        </div>
        <div class="text-sm font-semibold text-white truncate">${acc.name}</div>
        <div class="text-2xl font-bold text-emerald-400 mt-2 font-mono">${formatInr(acc.balancePaise)}</div>
      </div>
    `
    )
    .join('');

  if (!hasInitializedSelects && accounts.length >= 2) {
    const optionsHtml = accounts
      .map((acc) => `<option value="${acc.id}">${acc.name} (${formatInr(acc.balancePaise)})</option>`)
      .join('');
    fromSelect.innerHTML = optionsHtml;
    toSelect.innerHTML = optionsHtml;
    fromSelect.value = accounts[0].id;
    toSelect.value = accounts[1].id;
    hasInitializedSelects = true;
  }
}

function renderPartnerButton(mockPartnerFail) {
  if (mockPartnerFail) {
    togglePartnerBtn.textContent = 'Simulate 503 Outage (ACTIVE)';
    togglePartnerBtn.className =
      'px-3.5 py-1.5 rounded-lg text-xs font-semibold border transition cursor-pointer bg-rose-600/20 text-rose-300 border-rose-500/40 hover:bg-rose-600/30';
  } else {
    togglePartnerBtn.textContent = 'Partner Bank: ONLINE 200';
    togglePartnerBtn.className =
      'px-3.5 py-1.5 rounded-lg text-xs font-semibold border transition cursor-pointer bg-emerald-600/20 text-emerald-300 border-emerald-500/40 hover:bg-emerald-600/30';
  }
}

function renderOutbox(outbox) {
  outboxCount.textContent = `${outbox.length} event${outbox.length === 1 ? '' : 's'}`;

  if (outbox.length === 0) {
    outboxTbody.innerHTML = `
      <tr>
        <td colspan="6" class="px-4 py-6 text-center text-slate-500">
          No webhook events yet. Send a transfer above to enqueue one.
        </td>
      </tr>`;
    return;
  }

  const badgeMap = {
    DELIVERED: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
    PENDING: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
    DEAD_LETTER: 'bg-rose-500/15 text-rose-300 border-rose-500/40',
  };

  outboxTbody.innerHTML = outbox
    .map((item) => {
      const badge = badgeMap[item.status] || badgeMap.PENDING;
      const detail =
        item.status === 'DELIVERED'
          ? 'Delivered'
          : item.lastError || `Next retry: ${new Date(item.nextRetryAt).toLocaleTimeString()}`;

      const actionBtn =
        item.status === 'DEAD_LETTER'
          ? `<button data-replay-id="${item.id}" class="replay-dlq-btn px-2.5 py-1 rounded bg-rose-600/25 hover:bg-rose-600/40 text-rose-200 border border-rose-500/40 font-semibold cursor-pointer">Replay DLQ</button>`
          : '<span class="text-slate-600">—</span>';

      return `
        <tr class="hover:bg-slate-800/30">
          <td class="px-4 py-3 font-mono text-slate-200">${item.transactionId.slice(0, 18)}…</td>
          <td class="px-4 py-3 font-mono text-slate-300">${item.attemptCount}/3</td>
          <td class="px-4 py-3">
            <span class="px-2 py-0.5 rounded-full border text-[11px] font-semibold ${badge}">${item.status}</span>
          </td>
          <td class="px-4 py-3 font-mono text-slate-400" title="${item.hmacSignature}">${item.hmacSignature.slice(0, 16)}…</td>
          <td class="px-4 py-3 text-slate-400 max-w-xs truncate" title="${detail}">${detail}</td>
          <td class="px-4 py-3 text-right">${actionBtn}</td>
        </tr>
      `;
    })
    .join('');
}

function renderLedger(entries) {
  ledgerCount.textContent = `${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}`;

  // Verify double-entry invariant across all transfer transactions (excluding initial genesis funding)
  const transferEntries = entries.filter((e) => !e.transactionId.startsWith('genesis-'));
  const totalDebits = transferEntries
    .filter((e) => e.entryType === 'DEBIT')
    .reduce((sum, e) => sum + e.amountPaise, 0);
  const totalCredits = transferEntries
    .filter((e) => e.entryType === 'CREDIT')
    .reduce((sum, e) => sum + e.amountPaise, 0);

  const balanced = totalDebits === totalCredits;
  integrityBadge.innerHTML = balanced
    ? '<span class="w-2 h-2 rounded-full bg-emerald-400"></span> Balanced: Total Debits == Total Credits'
    : '<span class="w-2 h-2 rounded-full bg-rose-400"></span> Imbalance Detected!';

  const accountNames = Object.fromEntries(accountsCache.map((a) => [a.id, a.name]));

  ledgerTbody.innerHTML = entries
    .map((entry) => {
      const isDebit = entry.entryType === 'DEBIT';
      const typeClass = isDebit ? 'text-rose-300 bg-rose-500/10' : 'text-emerald-300 bg-emerald-500/10';
      return `
        <tr class="hover:bg-slate-800/30">
          <td class="px-4 py-2.5 font-mono text-slate-300">${entry.transactionId.slice(0, 20)}…</td>
          <td class="px-4 py-2.5 text-slate-200">${accountNames[entry.accountId] || entry.accountId}</td>
          <td class="px-4 py-2.5">
            <span class="px-2 py-0.5 rounded font-semibold text-[11px] ${typeClass}">${entry.entryType}</span>
          </td>
          <td class="px-4 py-2.5 text-right font-mono text-slate-100">${formatInr(entry.amountPaise)}</td>
          <td class="px-4 py-2.5 text-slate-400 font-mono">${new Date(entry.createdAt).toLocaleTimeString()}</td>
        </tr>
      `;
    })
    .join('');
}

async function refreshDashboard() {
  try {
    const [accountsRes, outboxRes, partnerRes] = await Promise.all([
      fetch('/api/accounts'),
      fetch('/api/outbox'),
      fetch('/api/mock-partner/status'),
    ]);

    const accountsData = await accountsRes.json();
    const outboxData = await outboxRes.json();
    const partnerData = await partnerRes.json();

    renderAccounts(accountsData.accounts);
    renderOutbox(outboxData.outbox);
    renderLedger(outboxData.ledgerEntries);
    renderPartnerButton(partnerData.mockPartnerFail);
  } catch (err) {
    console.error('Dashboard refresh failed:', err);
  }
}

async function submitTransfer() {
  const amountPaise = Math.round(Number(amountInput.value) * 100);
  const key = idempotencyInput.value.trim();

  const res = await fetch('/api/transfers', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': key,
    },
    body: JSON.stringify({
      fromAccountId: fromSelect.value,
      toAccountId: toSelect.value,
      amountPaise,
      webhookUrl: `${window.location.origin}/api/mock-partner-webhook`,
    }),
  });

  const data = await res.json();
  const isReplay = res.headers.get('X-Idempotent-Replay') === 'true';

  if (!res.ok) {
    showFeedback(`Error (${res.status}): ${data.error}`, 'error');
  } else if (isReplay) {
    showFeedback(
      `X-Idempotent-Replay: true — Prevented double debit! Returned cached tx ${data.transactionId.slice(0, 14)}…`,
      'replay'
    );
  } else {
    showFeedback(
      `Transfer Completed (${formatInr(data.amountPaise)}) — tx ${data.transactionId.slice(0, 14)}…`,
      'success'
    );
  }

  await refreshDashboard();
}

transferForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  await submitTransfer();
});

retryBtn.addEventListener('click', async () => {
  await submitTransfer();
});

newKeyBtn.addEventListener('click', () => {
  idempotencyInput.value = generateKey();
});

togglePartnerBtn.addEventListener('click', async () => {
  const res = await fetch('/api/mock-partner/toggle-fail', { method: 'POST' });
  const data = await res.json();
  renderPartnerButton(data.mockPartnerFail);
});

outboxTbody.addEventListener('click', async (e) => {
  const btn = e.target.closest('.replay-dlq-btn');
  if (!btn) return;
  const id = btn.getAttribute('data-replay-id');
  const res = await fetch(`/api/outbox/${id}/replay`, { method: 'POST' });
  if (res.ok) {
    showFeedback(`Requeued DLQ item ${id.slice(0, 14)}… for delivery`, 'success');
    await refreshDashboard();
  }
});

// Boot
idempotencyInput.value = generateKey();
refreshDashboard();
setInterval(refreshDashboard, 2000);
