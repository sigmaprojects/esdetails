/* ── State ─────────────────────────────────────────────────────────────── */
let listings = [];
let settings = {};
let zipcodes = [];
let aiConfigs = [];
let scanning = false;
let sortCol = null;
let sortDir = 1;
let listingFilter = 'all'; // 'all' | 'active' | 'expired' | 'unanalyzed'
const selectedUrls = new Set();

const listingsArea = document.getElementById('listingsArea');

/* ── Init ──────────────────────────────────────────────────────────────── */
(async () => {
  await Promise.all([loadZipcodes(), loadSettings(), loadAiConfigs(), loadListings(), checkScanStatus()]);
  connectSSE();
})();

/* ── API helpers ───────────────────────────────────────────────────────── */
async function api(url, opts) {
  const res = await fetch(url, opts);
  return res.json();
}

/* ── Zip codes ─────────────────────────────────────────────────────────── */
async function loadZipcodes() {
  zipcodes = await api('/api/zipcodes');
  renderZipcodes();
}

function renderZipcodes() {
  const el = document.getElementById('zipRows');
  el.innerHTML = zipcodes.map(z =>
    `<tr>
      <td><input type="text" value="${z.zipcode}" maxlength="5" style="width:80px" data-id="${z.id}" class="zip-edit"></td>
      <td style="display:flex;align-items:center;gap:.5rem">
        <input type="range" min="5" max="100" step="5" value="${z.distance || 10}" data-id="${z.id}" class="dist-edit" oninput="this.nextElementSibling.textContent=this.value+'mi'">
        <span>${z.distance || 10}mi</span>
      </td>
      <td>
        <button onclick="updateZipcode(${z.id})">Save</button>
        <button onclick="removeZipcode(${z.id})">&times;</button>
      </td>
    </tr>`
  ).join('');
}

async function addZipcode() {
  const inp = document.getElementById('zipInput');
  const distInp = document.getElementById('distInput');
  const zip = inp.value.trim();
  if (!/^\d{5}$/.test(zip)) return;
  const distance = parseInt(distInp.value, 10) || 10;
  await api('/api/zipcodes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ zipcode: zip, distance }) });
  inp.value = '';
  await loadZipcodes();
}

async function updateZipcode(id) {
  const zipEl = document.querySelector(`.zip-edit[data-id="${id}"]`);
  const distEl = document.querySelector(`.dist-edit[data-id="${id}"]`);
  if (!zipEl || !distEl) return;
  const zipcode = zipEl.value.trim();
  const distance = parseInt(distEl.value, 10) || 10;
  if (!/^\d{5}$/.test(zipcode)) return;
  await api(`/api/zipcodes/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ zipcode, distance }) });
  await loadZipcodes();
}

async function removeZipcode(id) {
  await api(`/api/zipcodes/${id}`, { method: 'DELETE' });
  await loadZipcodes();
}

document.getElementById('zipInput').addEventListener('keydown', e => { if (e.key === 'Enter') addZipcode(); });

/* ── Settings (site-only) ──────────────────────────────────────────────── */
const SITE_SETTING_KEYS = ['image_domain', 'max_images', 'scan_time', 'ignore_words', 'sale_types'];

async function loadSettings() {
  settings = await api('/api/settings');
  for (const key of SITE_SETTING_KEYS) {
    const el = document.getElementById('s_' + key);
    if (el) el.value = settings[key] || '';
  }
}

async function saveSettings() {
  const body = {};
  for (const key of SITE_SETTING_KEYS) {
    const el = document.getElementById('s_' + key);
    if (el) body[key] = el.value;
  }
  await api('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  settings = { ...settings, ...body };
}

/* ── AI Configs CRUD ──────────────────────────────────────────────────── */
async function loadAiConfigs() {
  aiConfigs = await api('/api/ai-configs');
  renderAiConfigs();
}

function renderAiConfigs() {
  const el = document.getElementById('aiConfigsList');
  if (!aiConfigs.length) {
    el.innerHTML = '<p style="color:var(--muted);font-size:0.85rem;">No AI configurations yet.</p>';
    return;
  }
  el.innerHTML = `<table class="ai-config-table"><thead><tr>
    <th>Weight</th><th>Name</th><th>Type</th><th>Model</th><th>Concurrency</th><th>Retries</th><th></th>
  </tr></thead><tbody>${aiConfigs.map(c => `
    <tr class="${c.weight === 0 ? 'cfg-disabled' : ''}">
      <td class="cfg-weight">${c.weight}</td>
      <td class="cfg-name">${esc(c.name || '—')}</td>
      <td>${esc(c.api_type)}</td>
      <td>${esc(c.api_model)}</td>
      <td>${c.ai_concurrency}</td>
      <td>${c.retry_count}</td>
      <td class="cfg-actions">
        <button class="btn-sm btn-outline" onclick="editConfig(${c.id})">Edit</button>
        <button class="btn-sm btn-outline" style="color:var(--red);border-color:var(--red)" onclick="deleteConfig(${c.id})">×</button>
      </td>
    </tr>`).join('')}</tbody></table>`;
}

function showAddConfigForm() {
  document.getElementById('cfg_id').value = '';
  document.getElementById('cfg_name').value = '';
  document.getElementById('cfg_api_url').value = '';
  document.getElementById('cfg_api_model').value = '';
  document.getElementById('cfg_api_type').value = 'native';
  document.getElementById('cfg_api_key').value = '';
  document.getElementById('cfg_image_scale').value = '0.5';
  document.getElementById('cfg_ai_concurrency').value = '1';
  document.getElementById('cfg_ai_timeout_seconds').value = '300';
  document.getElementById('cfg_retry_count').value = '2';
  document.getElementById('cfg_weight').value = '10';
  document.getElementById('cfg_ai_prompt').value = "List every item in this image. For each item, provide only the name and the material/color.\nRules:\nDo NOT mention brands, models, or 'generic' unless you are extremely confident in the brand or model.\nDo NOT mention characters unless you are extremely confident what character is portrayed.\nDo NOT describe condition.\nFormat: [Brand (if any)] [Model (if any)] [Character (if any)] [Item Name]: [Material/Color]\nDo NOT include the brackets [] if there is no brand or model or character or unknown material/color, do NOT include empty brackets in the format.\nBe extremely brief. Use one line per item.";
  document.getElementById('aiConfigForm').style.display = '';
}

function editConfig(id) {
  const c = aiConfigs.find(x => x.id === id);
  if (!c) return;
  document.getElementById('cfg_id').value = c.id;
  document.getElementById('cfg_name').value = c.name || '';
  document.getElementById('cfg_api_url').value = c.api_url || '';
  document.getElementById('cfg_api_model').value = c.api_model || '';
  document.getElementById('cfg_api_type').value = c.api_type || 'native';
  document.getElementById('cfg_api_key').value = c.api_key || '';
  document.getElementById('cfg_image_scale').value = c.image_scale ?? 0.5;
  document.getElementById('cfg_ai_concurrency').value = c.ai_concurrency ?? 1;
  document.getElementById('cfg_ai_timeout_seconds').value = c.ai_timeout_seconds ?? 300;
  document.getElementById('cfg_retry_count').value = c.retry_count ?? 2;
  document.getElementById('cfg_weight').value = c.weight ?? 10;
  document.getElementById('cfg_ai_prompt').value = c.ai_prompt || '';
  document.getElementById('aiConfigForm').style.display = '';
}

function hideConfigForm() {
  document.getElementById('aiConfigForm').style.display = 'none';
}

async function saveConfig() {
  const id = document.getElementById('cfg_id').value;
  const body = {
    name: document.getElementById('cfg_name').value,
    api_url: document.getElementById('cfg_api_url').value,
    api_model: document.getElementById('cfg_api_model').value,
    api_type: document.getElementById('cfg_api_type').value,
    api_key: document.getElementById('cfg_api_key').value,
    image_scale: document.getElementById('cfg_image_scale').value,
    ai_concurrency: document.getElementById('cfg_ai_concurrency').value,
    ai_timeout_seconds: document.getElementById('cfg_ai_timeout_seconds').value,
    retry_count: document.getElementById('cfg_retry_count').value,
    weight: document.getElementById('cfg_weight').value,
    ai_prompt: document.getElementById('cfg_ai_prompt').value,
  };
  const opts = { method: id ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const url = id ? `/api/ai-configs/${id}` : '/api/ai-configs';
  const res = await api(url, opts);
  if (res.error) { alert(res.error); return; }
  hideConfigForm();
  await loadAiConfigs();
}

async function deleteConfig(id) {
  if (!confirm('Delete this AI configuration?')) return;
  await api(`/api/ai-configs/${id}`, { method: 'DELETE' });
  await loadAiConfigs();
}

/* ── Listings ──────────────────────────────────────────────────────────── */
async function loadListings() {
  listings = await api('/api/admin/listings');
  // Prune selections for listings that no longer exist
  const validUrls = new Set(listings.map(l => l.url));
  for (const url of [...selectedUrls]) {
    if (!validUrls.has(url)) selectedUrls.delete(url);
  }
  renderListings();
}

function setListingFilter(filter) {
  listingFilter = filter;
  document.querySelectorAll('.filter-tab').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.filter === filter);
  });
  renderListings();
}

function getFilteredListings() {
  const q = (document.getElementById('adminSearch')?.value || '').trim().toLowerCase();
  return listings.filter(l => {
    if (listingFilter === 'active' && l.is_expired) return false;
    if (listingFilter === 'expired' && !l.is_expired) return false;
    if (listingFilter === 'unanalyzed') {
      const pending = l.images.filter(i => !i.analyzed_at).length;
      if (pending === 0) return false;
    }
    if (q) {
      const hay = `${l.title || ''} ${l.address || ''} ${l.dates || ''} ${l.url || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function updateBulkActionButtons(visibleListings) {
  const activeCount = listings.filter(l => !l.is_expired).length;
  const expiredCount = listings.filter(l => l.is_expired).length;
  const unanalyzedListingsCount = listings.filter(l => l.images.some(i => !i.analyzed_at)).length;

  const setTxt = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = String(val); };
  setTxt('cnt-all', listings.length);
  setTxt('cnt-active', activeCount);
  setTxt('cnt-expired', expiredCount);
  setTxt('cnt-unanalyzed', unanalyzedListingsCount);

  const delSelBtn = document.getElementById('deleteSelectedBtn');
  if (delSelBtn) {
    delSelBtn.textContent = `Delete Selected (${selectedUrls.size})`;
    delSelBtn.disabled = selectedUrls.size === 0;
  }

  const delExpBtn = document.getElementById('deleteExpiredBtn');
  if (delExpBtn) {
    delExpBtn.textContent = `Delete Expired (${expiredCount})`;
    delExpBtn.disabled = expiredCount === 0;
  }

  const delAllBtn = document.getElementById('deleteAllBtn');
  if (delAllBtn) {
    delAllBtn.disabled = listings.length === 0;
  }

  const selectAllChk = document.getElementById('selectAllChk');
  if (selectAllChk) {
    const visibleUrls = visibleListings.map(l => l.url);
    const checkedVisible = visibleUrls.filter(u => selectedUrls.has(u)).length;
    selectAllChk.checked = visibleUrls.length > 0 && checkedVisible === visibleUrls.length;
    selectAllChk.indeterminate = checkedVisible > 0 && checkedVisible < visibleUrls.length;
  }
}

function toggleListingSelection(chk) {
  const card = chk.closest('.listing-card');
  if (!card) return;
  const url = card.dataset.url;
  if (chk.checked) selectedUrls.add(url);
  else selectedUrls.delete(url);
  updateBulkActionButtons(getFilteredListings());
}

function toggleSelectAll(checked) {
  const visible = getFilteredListings();
  for (const l of visible) {
    if (checked) selectedUrls.add(l.url);
    else selectedUrls.delete(l.url);
  }
  listingsArea.querySelectorAll('.listing-card').forEach(card => {
    const chk = card.querySelector('.row-chk');
    if (chk) chk.checked = selectedUrls.has(card.dataset.url);
  });
  updateBulkActionButtons(visible);
}

function renderListings() {
  let sorted = getFilteredListings();

  if (sortCol) {
    sorted.sort((a, b) => {
      let av, bv;
      if (sortCol === 'title') {
        av = (a.title || '').toLowerCase();
        bv = (b.title || '').toLowerCase();
      } else if (sortCol === 'dates') {
        av = a.start_date || a.dates || '';
        bv = b.start_date || b.dates || '';
      } else if (sortCol === 'address') {
        av = (a.address || '').toLowerCase();
        bv = (b.address || '').toLowerCase();
      }
      if (av < bv) return -1 * sortDir;
      if (av > bv) return 1 * sortDir;
      return 0;
    });
  }

  ['title', 'dates', 'address'].forEach(c => {
    const el = document.getElementById('sort-' + c);
    if (el) el.textContent = sortCol === c ? (sortDir === 1 ? '▲' : '▼') : '';
  });

  const totalImgs = sorted.reduce((sum, l) => sum + l.images.length, 0);
  const pendingImgs = sorted.reduce((sum, l) => sum + l.images.filter(i => !i.analyzed_at).length, 0);
  document.getElementById('listingCount').textContent =
    `${sorted.length} listing${sorted.length !== 1 ? 's' : ''} · ${totalImgs} image${totalImgs !== 1 ? 's' : ''}` +
    (pendingImgs > 0 ? ` (${pendingImgs} unanalyzed)` : '');

  updateBulkActionButtons(sorted);

  const openUrls = new Set();
  listingsArea.querySelectorAll('.listing-body.open').forEach(el => {
    const card = el.closest('.listing-card');
    if (card) openUrls.add(card.dataset.url);
  });

  listingsArea.innerHTML = sorted.map(l => {
    const imgCount = l.images.length;
    const analyzedCount = l.images.filter(i => i.analyzed_at).length;
    const pendingCount = imgCount - analyzedCount;
    const isOpen = openUrls.has(l.url);
    const isChecked = selectedUrls.has(l.url);
    return `
      <div class="listing-card" data-url="${esc(l.url)}">
        <div class="listing-header" onclick="toggleListing(this)">
          <input type="checkbox" class="listing-chk row-chk" ${isChecked ? 'checked' : ''} onclick="event.stopPropagation();toggleListingSelection(this)" />
          <div class="listing-title">${esc(l.title || 'Untitled')}</div>
          <div class="listing-meta">${esc(formatDates(l.dates, l.start_date, l.end_date))}</div>
          <div class="listing-meta">${esc(l.address || 'Address pending')}</div>
          <div class="listing-badges">
            ${l.is_expired ? '<span class="badge badge-expired">Expired</span>' : ''}
            <span class="badge badge-img">${imgCount} img${imgCount !== 1 ? 's' : ''}</span>
            ${pendingCount > 0 ? `<span class="badge badge-pending">${pendingCount} pending</span>` : ''}
          </div>
          <a href="${esc(l.url)}" target="_blank" onclick="event.stopPropagation()" style="color:var(--accent);font-size:0.8rem;" title="Open on EstateSales.NET">↗</a>
          <button class="row-delete-btn" onclick="event.stopPropagation();deleteListingFromBtn(this)" title="Delete listing and all its images">✕</button>
        </div>
        <div class="listing-body${isOpen ? ' open' : ''}" id="body-${esc(l.id)}">
          <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:8px;">
            ${l.address
              ? `<div class="listing-address" style="margin-bottom:0"><a href="https://www.google.com/maps/search/${encodeURIComponent(l.address)}" target="_blank">📍 ${esc(l.address)}</a></div>`
              : '<div class="listing-address" style="color:var(--muted);margin-bottom:0">Address not yet available</div>'}
            <a href="${esc(l.url)}" target="_blank" style="color:var(--accent);font-size:0.8rem;text-decoration:none;word-break:break-all;">🔗 ${esc(l.url)}</a>
          </div>
          <div class="listing-actions">
            <button class="btn-sm" onclick="reanalyzeFromBtn(this)">Re-analyze Images</button>
            <button class="btn-sm btn-danger" onclick="deleteListingFromBtn(this)">Delete Listing &amp; Images</button>
          </div>
          <div class="image-grid">
            ${l.images.map(img => {
              const analysisText = img.analysis || '';
              return `
              <div class="image-card">
                ${img.analyzed_at ? `<span class="image-info" onclick="event.stopPropagation();openInfoModal(this)" data-analyzed="${esc(img.analyzed_at)}" data-api="${esc(img.analysis_api || '—')}" data-model="${esc(img.analysis_model || '—')}" data-prompt="${esc(img.analysis_prompt || '—')}" data-url="${esc(img.analysis_url || '')}" data-config="${esc(img.analysis_config_name || '')}">i</span>` : ''}
                <img src="${esc(img.local_url)}" loading="lazy" data-analysis="${esc(analysisText)}" onclick="openModal(this)" />
                ${img.analyzed_at
                  ? `<div class="analysis">${esc(analysisText)}</div>`
                  : `<div class="pending">Pending analysis…</div>`}
              </div>
            `;
            }).join('')}
          </div>
        </div>
      </div>
    `;
  }).join('');
}

function toggleListing(headerEl) {
  headerEl.nextElementSibling.classList.toggle('open');
}

function toggleSort(col) {
  if (sortCol === col) {
    sortDir *= -1;
  } else {
    sortCol = col;
    sortDir = 1;
  }
  renderListings();
}

/* ── Date formatting ───────────────────────────────────────────────────── */
function formatDates(raw, startISO, endISO) {
  if (startISO) {
    const opts = { weekday: 'short', month: 'short', day: 'numeric' };
    const start = new Date(startISO + 'T12:00:00');
    let s = start.toLocaleDateString('en-US', opts);
    if (endISO && endISO !== startISO) {
      const end = new Date(endISO + 'T12:00:00');
      s += ' – ' + end.toLocaleDateString('en-US', opts);
    }
    return s;
  }
  return raw || '';
}

/* ── Scan ──────────────────────────────────────────────────────────────── */
async function triggerScan() {
  const res = await api('/api/scan', { method: 'POST' });
  if (res.error) alert(res.error);
}

async function checkScanStatus() {
  const s = await api('/api/scan-status');
  setScanUI(s.running, s.last_scan_at);
  setAiUI(s);
}

function setScanUI(running, lastScanAt) {
  scanning = running;
  const dot = document.getElementById('scanDot');
  const text = document.getElementById('scanText');
  const btn = document.getElementById('scanBtn');
  const panel = document.getElementById('progressPanel');

  dot.className = 'dot' + (running ? ' running' : '');
  btn.disabled = running;

  if (running) {
    text.textContent = 'Scanning…';
    panel.style.display = '';
  } else {
    if (lastScanAt) {
      const ago = timeAgo(new Date(lastScanAt));
      text.textContent = `Last scan: ${ago}`;
    } else {
      text.textContent = 'No scans yet';
    }
  }
}

function timeAgo(date) {
  const s = Math.floor((Date.now() - date.getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s / 60) + 'm ago';
  if (s < 86400) return Math.floor(s / 3600) + 'h ago';
  return Math.floor(s / 86400) + 'd ago';
}

/* ── Re-analyze / Delete ───────────────────────────────────────────────── */
function reanalyzeFromBtn(btn) {
  const card = btn.closest('.listing-card');
  if (card) reanalyze(card.dataset.url);
}

function deleteListingFromBtn(btn) {
  const card = btn.closest('.listing-card');
  if (card) deleteListing(card.dataset.url);
}

async function reanalyze(listingUrl) {
  await api('/api/reanalyze', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ listingUrl }) });
}

async function deleteListing(listingUrl) {
  const listing = listings.find(l => l.url === listingUrl);
  const title = listing?.title || listingUrl;
  const imgCount = listing?.images?.length || 0;
  if (!confirm(`Delete "${title}" and its ${imgCount} image${imgCount !== 1 ? 's' : ''}?`)) return;
  const res = await api('/api/listings', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: listingUrl }) });
  selectedUrls.delete(listingUrl);
  appendLog(`🗑 Deleted "${title}" (${res.deletedImages ?? imgCount} images, ${res.deletedFiles ?? 0} files)`, 'var(--muted)');
  await Promise.all([loadListings(), checkScanStatus()]);
}

async function deleteSelectedListings() {
  const urls = [...selectedUrls];
  if (!urls.length) return;
  const totalImgs = listings.filter(l => selectedUrls.has(l.url)).reduce((s, l) => s + l.images.length, 0);
  if (!confirm(`Delete ${urls.length} selected listing${urls.length !== 1 ? 's' : ''} and ${totalImgs} image${totalImgs !== 1 ? 's' : ''}? This cannot be undone.`)) return;
  const res = await api('/api/listings', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ urls }) });
  selectedUrls.clear();
  appendLog(`🗑 Deleted ${res.deletedListings} listing${res.deletedListings !== 1 ? 's' : ''} (${res.deletedImages} images, ${res.deletedFiles} files)`, 'var(--muted)');
  await Promise.all([loadListings(), checkScanStatus()]);
}

async function deleteExpiredListings() {
  const expired = listings.filter(l => l.is_expired);
  if (!expired.length) return;
  const totalImgs = expired.reduce((s, l) => s + l.images.length, 0);
  if (!confirm(`Delete all ${expired.length} expired listing${expired.length !== 1 ? 's' : ''} and ${totalImgs} image${totalImgs !== 1 ? 's' : ''}?`)) return;
  const res = await api('/api/listings/expired', { method: 'DELETE' });
  for (const l of expired) selectedUrls.delete(l.url);
  appendLog(`🗑 Deleted ${res.deletedListings} expired listing${res.deletedListings !== 1 ? 's' : ''} (${res.deletedImages} images, ${res.deletedFiles} files)`, 'var(--muted)');
  await Promise.all([loadListings(), checkScanStatus()]);
}

async function deleteAllListings() {
  if (!listings.length) return;
  const totalImgs = listings.reduce((s, l) => s + l.images.length, 0);
  if (!confirm(`Delete ALL ${listings.length} listing${listings.length !== 1 ? 's' : ''} and ALL ${totalImgs} image${totalImgs !== 1 ? 's' : ''} from the database and disk? This cannot be undone.`)) return;
  const res = await api('/api/listings/all', { method: 'DELETE' });
  selectedUrls.clear();
  appendLog(`🗑 Cleared all listings: ${res.deletedListings} listings, ${res.deletedImages} images, ${res.deletedFiles} files removed`, 'var(--muted)');
  await Promise.all([loadListings(), checkScanStatus()]);
}

/* ── AI Analysis control ───────────────────────────────────────────────── */
async function stopAi() {
  await api('/api/ai/stop', { method: 'POST' });
  await checkScanStatus();
}

async function resumeAi() {
  await api('/api/ai/resume', { method: 'POST' });
  await checkScanStatus();
}

function setAiUI(state) {
  const running = typeof state === 'boolean' ? state : Boolean(state?.aiRunning);
  document.getElementById('aiStopBtn').style.display = running ? '' : 'none';
  document.getElementById('aiResumeBtn').style.display = running ? 'none' : '';

  const indicator = document.getElementById('aiIndicator');
  const aiText = document.getElementById('aiText');
  if (!indicator || !aiText) return;

  if (typeof state === 'boolean') {
    indicator.className = 'ai-indicator' + (running ? ' running' : '');
    if (running && !aiText.textContent.startsWith('AI: Running')) {
      aiText.textContent = 'AI: Running';
    } else if (!running) {
      aiText.textContent = 'AI: Idle';
    }
    return;
  }

  const pending = state.unanalyzedActive ?? 0;
  const pendingStr = pending > 0 ? ` (${pending} pending)` : '';

  if (state.aiRunning) {
    indicator.className = 'ai-indicator running';
    aiText.textContent = `AI: Running${pendingStr}`;
  } else if (state.aiStopped) {
    indicator.className = 'ai-indicator stopped';
    aiText.textContent = `AI: Stopped${pendingStr}`;
  } else if (state.aiPaused) {
    indicator.className = 'ai-indicator paused';
    const until = state.aiPausedUntil ? new Date(state.aiPausedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    aiText.textContent = `AI: Paused${until ? ' until ' + until : ''}${pendingStr}`;
  } else {
    indicator.className = 'ai-indicator';
    aiText.textContent = pending > 0 ? `AI: Idle (${pending} pending)` : 'AI: Caught up';
  }
}

/* ── Modal ─────────────────────────────────────────────────────────────── */
let _modalImages = [];
let _modalIdx = -1;

function openModal(imgEl) {
  const grid = imgEl.closest('.image-grid');
  _modalImages = grid ? [...grid.querySelectorAll('.image-card img[data-analysis]')] : [];
  _modalIdx = _modalImages.indexOf(imgEl);
  if (_modalIdx === -1) _modalIdx = 0;
  showModalImage();
  document.getElementById('modal').classList.add('open');
}

function showModalImage() {
  if (!_modalImages.length) return;
  const img = _modalImages[_modalIdx];
  document.getElementById('modalImg').src = img.src;
  document.getElementById('modalAnalysis').textContent = img.dataset.analysis || '';
}

function modalNav(dir) {
  if (!_modalImages.length) return;
  const next = _modalIdx + dir;
  if (next < 0 || next >= _modalImages.length) { closeModal(); return; }
  _modalIdx = next;
  showModalImage();
}

function closeModal() {
  document.getElementById('modal').classList.remove('open');
  document.getElementById('modalImg').src = '';
  _modalImages = [];
  _modalIdx = -1;
}

document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { closeModal(); closeInfoModal(); }
  if (document.getElementById('modal').classList.contains('open')) {
    if (e.key === 'ArrowLeft') { e.preventDefault(); modalNav(-1); }
    if (e.key === 'ArrowRight') { e.preventDefault(); modalNav(1); }
  }
});

function openInfoModal(el) {
  const c = document.getElementById('infoModalContent');
  const apiType = el.dataset.api || '—';
  const apiUrl = el.dataset.url || '';
  const configName = el.dataset.config || '';
  let apiTypeLabel = apiType;
  if (apiType === 'native') apiTypeLabel = 'Ollama Native';
  else if (apiType === 'openai') apiTypeLabel = 'OpenAI Compatible';
  else if (apiType === 'openrouter') apiTypeLabel = 'OpenRouter';
  c.innerHTML = `${configName ? `<div class="info-row"><b>Config:</b> ${esc(configName)}</div>` : ''}
    <div class="info-row"><b>Analyzed:</b> ${esc(el.dataset.analyzed)}</div>
    <div class="info-row"><b>API Type:</b> ${esc(apiTypeLabel)}</div>
    ${apiUrl ? `<div class="info-row"><b>API URL:</b> ${esc(apiUrl)}</div>` : ''}
    <div class="info-row"><b>Model:</b> ${esc(el.dataset.model)}</div>
    <div class="info-row"><b>Prompt:</b><div class="info-prompt">${esc(el.dataset.prompt)}</div></div>`;
  document.getElementById('infoModal').classList.add('open');
}

function closeInfoModal() {
  document.getElementById('infoModal').classList.remove('open');
}

/* ── SSE ───────────────────────────────────────────────────────────────── */
let _listingReloadTimer = null;
function scheduleListingReload(delayMs = 2000) {
  if (_listingReloadTimer) return;
  _listingReloadTimer = setTimeout(() => { _listingReloadTimer = null; loadListings(); checkScanStatus(); }, delayMs);
}

function appendLog(message, color) {
  if (!message) return;
  const panel = document.getElementById('progressPanel');
  const log = document.getElementById('progress-log');
  if (!log) return;
  panel.style.display = '';
  const p = document.createElement('p');
  if (color) p.style.color = color;
  p.textContent = message;
  log.appendChild(p);
  while (log.children.length > 500) {
    log.removeChild(log.firstChild);
  }
  log.scrollTop = log.scrollHeight;
}

function connectSSE() {
  const es = new EventSource('/api/events');
  const log = document.getElementById('progress-log');

  es.onmessage = (e) => {
    const d = JSON.parse(e.data);
    switch (d.type) {
      case 'scan_status':
        setScanUI(d.status === 'running', null);
        if (d.status === 'idle') {
          loadListings();
          checkScanStatus();
        } else if (d.status === 'running') {
          log.innerHTML = '';
        }
        break;
      case 'scan_progress':
        if (d.message) {
          let color = '';
          if (d.message.includes('⚠')) color = 'var(--red)';
          else if (d.message.includes('✅')) color = 'var(--green)';
          else if (d.message.includes('🤖') || d.message.includes('🔍')) color = 'var(--accent)';
          else if (d.message.includes('cached')) color = '#8b8fa3';
          appendLog(d.message, color);
          if (d.message.includes('Downloaded')) {
            scheduleListingReload();
          }
        }
        break;
      case 'listing_saved':
        if (d.message) appendLog(d.message, 'var(--green)');
        scheduleListingReload(500);
        break;
      case 'listings_changed':
        scheduleListingReload(300);
        break;
      case 'scan_complete':
        if (d.message) appendLog('✓ ' + d.message, 'var(--green)');
        loadListings();
        checkScanStatus();
        break;
      case 'scan_error':
        appendLog('Error: ' + d.message, 'var(--red)');
        break;
      case 'image_analyzed':
        if (d.message) appendLog(d.message);
        setAiUI(true);
        scheduleListingReload();
        break;
      case 'ai_status':
        checkScanStatus();
        if (d.message) {
          const color = d.status === 'running' ? 'var(--green)' : (d.status === 'paused' ? 'var(--red)' : 'var(--accent)');
          appendLog(d.message, color);
        }
        break;
      case 'reanalyze_complete':
        loadListings();
        break;
    }
  };

  es.onerror = () => {
    es.close();
    setTimeout(connectSSE, 5000);
  };
}

/* ── Util ──────────────────────────────────────────────────────────────── */
function esc(s) {
  if (s == null) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
