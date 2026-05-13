/* ============================================================
   Agent Control Dashboard
   - Vanilla JS, no build step
   - LocalStorage persistence
   - n8n webhook controls + Google Sheets stats
   ============================================================ */

(() => {
    'use strict';

    // -------- Constants --------
    const STORAGE_KEY = 'acd.state.v1';
    const MAX_ACTIVITY = 200;

    // -------- State --------
    let state = loadState();
    let currentFilter = 'all';
    let refreshTimer = null;

    // -------- Storage --------
    function loadState() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (raw) {
                const parsed = JSON.parse(raw);
                return {
                    agents: parsed.agents || [],
                    activity: parsed.activity || [],
                    settings: {
                        apiKey: '',
                        refreshInterval: 60000,
                        payload: '',
                        theme: 'dark',
                        ...(parsed.settings || {})
                    }
                };
            }
        } catch (e) {
            console.warn('Failed to load state:', e);
        }
        return {
            agents: [],
            activity: [],
            settings: { apiKey: '', refreshInterval: 60000, payload: '', theme: 'dark' }
        };
    }

    function saveState() {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        } catch (e) {
            toast('Nepavyko išsaugoti duomenų', 'error');
        }
    }

    // -------- Utils --------
    const $ = (id) => document.getElementById(id);
    const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

    function formatNumber(n) {
        if (n === null || n === undefined || isNaN(n)) return '—';
        return new Intl.NumberFormat('lt-LT').format(n);
    }

    function formatRelative(ts) {
        if (!ts) return 'niekada';
        const diff = (Date.now() - new Date(ts).getTime()) / 1000;
        if (diff < 60) return 'ką tik';
        if (diff < 3600) return `prieš ${Math.floor(diff / 60)} min.`;
        if (diff < 86400) return `prieš ${Math.floor(diff / 3600)} val.`;
        return `prieš ${Math.floor(diff / 86400)} d.`;
    }

    function formatTime(ts) {
        if (!ts) return '';
        const d = new Date(ts);
        return d.toLocaleString('lt-LT', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
    }

    function escapeHtml(s) {
        if (s === null || s === undefined) return '';
        return String(s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    // -------- Toast notifications --------
    function toast(message, type = 'info', duration = 3500) {
        const container = $('toast-container');
        const el = document.createElement('div');
        el.className = `toast ${type}`;
        const icons = { success: '✓', error: '✕', warning: '!', info: 'ℹ' };
        el.innerHTML = `<span class="toast-icon">${icons[type] || 'ℹ'}</span><span>${escapeHtml(message)}</span>`;
        container.appendChild(el);
        setTimeout(() => {
            el.classList.add('removing');
            setTimeout(() => el.remove(), 200);
        }, duration);
    }

    // -------- Activity feed --------
    function logActivity(agentId, kind, title, meta = '') {
        state.activity.unshift({
            id: uid(),
            agentId,
            kind,
            title,
            meta,
            timestamp: new Date().toISOString()
        });
        if (state.activity.length > MAX_ACTIVITY) state.activity.length = MAX_ACTIVITY;
        saveState();
        renderActivity();
    }

    function renderActivity() {
        const feed = $('activity-feed');
        if (!state.activity.length) {
            feed.innerHTML = `<div class="activity-empty">Veiklos dar nėra. Įjunkite agentus ir jų veiksmai bus rodomi čia.</div>`;
            return;
        }
        const iconMap = { success: '✓', error: '✕', info: 'ℹ', warning: '!' };
        feed.innerHTML = state.activity.map(a => `
            <div class="activity-item">
                <div class="activity-icon ${a.kind}">${iconMap[a.kind] || 'ℹ'}</div>
                <div class="activity-content">
                    <div class="activity-title">${escapeHtml(a.title)}</div>
                    <div class="activity-meta">${escapeHtml(a.meta || '')}${a.meta ? ' • ' : ''}${formatRelative(a.timestamp)}</div>
                </div>
            </div>
        `).join('');
    }

    // -------- Agents CRUD --------
    function getAgent(id) {
        return state.agents.find(a => a.id === id);
    }

    function saveAgent(agent) {
        const idx = state.agents.findIndex(a => a.id === agent.id);
        if (idx >= 0) state.agents[idx] = agent;
        else state.agents.push(agent);
        saveState();
    }

    function deleteAgent(id) {
        state.agents = state.agents.filter(a => a.id !== id);
        saveState();
    }

    // -------- Webhook calls --------
    async function callWebhook(url, agent, action) {
        if (!url) throw new Error('Webhook URL nenurodytas');
        const method = (agent.webhook && agent.webhook.method) || 'POST';

        let body;
        let headers = {};
        if (method !== 'GET') {
            headers['Content-Type'] = 'application/json';
            const template = state.settings.payload || '';
            let payload = { source: 'agent-control-dashboard', agent: agent.name, action, timestamp: new Date().toISOString() };
            if (template.trim()) {
                try {
                    const filled = template
                        .replace(/\{\{agent\}\}/g, agent.name)
                        .replace(/\{\{action\}\}/g, action)
                        .replace(/\{\{timestamp\}\}/g, new Date().toISOString());
                    payload = JSON.parse(filled);
                } catch (e) {
                    console.warn('Invalid payload JSON, using default');
                }
            }
            body = JSON.stringify(payload);
        }

        const res = await fetch(url, { method, headers, body, mode: 'cors' });
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
        return res;
    }

    async function toggleAgent(agentId, desired) {
        const agent = getAgent(agentId);
        if (!agent) return;

        const url = desired ? agent.webhook?.on : agent.webhook?.off;
        const action = desired ? 'activate' : 'deactivate';

        if (!url) {
            toast(`${agent.name}: ${desired ? 'įjungimo' : 'išjungimo'} webhook nenurodytas`, 'warning');
            renderAgents();
            return;
        }

        agent.status = 'pending';
        renderAgents();

        try {
            await callWebhook(url, agent, action);
            agent.active = desired;
            agent.status = desired ? 'active' : 'inactive';
            agent.lastToggle = new Date().toISOString();
            saveAgent(agent);
            logActivity(agent.id, 'success', `${agent.name} ${desired ? 'įjungtas' : 'išjungtas'}`, action);
            toast(`${agent.name} ${desired ? 'įjungtas' : 'išjungtas'}`, 'success');
        } catch (e) {
            agent.status = 'error';
            agent.lastError = e.message;
            saveAgent(agent);
            logActivity(agent.id, 'error', `${agent.name}: klaida valdant agentą`, e.message);
            toast(`${agent.name}: ${e.message}`, 'error', 5000);
        }
        renderAgents();
        renderStats();
    }

    async function triggerAgent(agentId) {
        const agent = getAgent(agentId);
        if (!agent) return;
        const url = agent.webhook?.trigger;
        if (!url) {
            toast(`${agent.name}: webhook URL nenurodytas`, 'warning');
            return;
        }

        agent.status = 'pending';
        renderAgents();

        try {
            await callWebhook(url, agent, 'trigger');
            agent.status = 'active';
            agent.lastToggle = new Date().toISOString();
            saveAgent(agent);
            logActivity(agent.id, 'success', `${agent.name} paleistas`, 'trigger');
            toast(`${agent.name} paleistas`, 'success');
            setTimeout(() => refreshAgentStats(agent.id), 2500);
        } catch (e) {
            agent.status = 'error';
            agent.lastError = e.message;
            saveAgent(agent);
            logActivity(agent.id, 'error', `${agent.name}: nepavyko paleisti`, e.message);
            toast(`${agent.name}: ${e.message}`, 'error', 5000);
        }
        renderAgents();
        renderStats();
    }

    // -------- Google Sheets stats --------
    // Public CORS proxies — used as fallback when direct fetch is blocked
    // (e.g. Firefox with strict tracking protection, or googleusercontent.com redirect issues).
    const CORS_PROXIES = [
        (u) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(u)}`,
        (u) => `https://cors.eu.org/${u}`,
    ];

    // Extracts the Google Sheets ID, distinguishing published (/d/e/{KEY}) from regular (/d/{KEY}).
    // Returns { id, published } so caller can build the right export URL.
    function extractSheetInfo(url) {
        const u = String(url || '');
        let m = u.match(/\/spreadsheets\/d\/e\/([a-zA-Z0-9_-]+)/);
        if (m) return { id: m[1], published: true };
        m = u.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
        if (m && m[1] !== 'e') return { id: m[1], published: false };
        return null;
    }

    function extractGid(url, fallback) {
        const m = (url || '').match(/[#?&]gid=(\d+)/);
        return m ? m[1] : (fallback || '0');
    }

    // Normalize whatever URL the user pasted into a CSV-producing endpoint.
    // - Published (/d/e/{ID}/pub?output=csv) → use as-is + cache buster (Google publish cache ~5min lag, unavoidable)
    // - Published (/d/e/{ID}/anything else)   → rebuild to /pub?output=csv + cache buster
    // - Regular (/d/{ID}/edit, /view, /...)   → /gviz/tq?tqx=out:csv (REAL-TIME, no cache — preferred)
    // Returns { url, kind } where kind is 'pub' | 'gviz'.
    function buildCsvUrl(rawUrl, gid) {
        const url = String(rawUrl || '').trim();
        if (!url) return null;
        const cleanGid = (gid || '').toString().trim() || extractGid(url, '0');
        const bust = `_=${Date.now()}`;

        if (/\/pub\b.*output=csv/i.test(url)) {
            return { url: url + (url.includes('?') ? '&' : '?') + bust, kind: 'pub' };
        }
        const info = extractSheetInfo(url);
        if (!info) return null;

        if (info.published) {
            return {
                url: `https://docs.google.com/spreadsheets/d/e/${info.id}/pub?output=csv&gid=${cleanGid}&${bust}`,
                kind: 'pub'
            };
        }
        return {
            url: `https://docs.google.com/spreadsheets/d/${info.id}/gviz/tq?tqx=out:csv&gid=${cleanGid}&${bust}`,
            kind: 'gviz'
        };
    }

    // Try direct fetch first; on any error fall back through CORS proxies.
    // Rejects HTML responses (which would otherwise be parsed as garbage CSV).
    async function fetchTextWithFallback(url) {
        const errors = [];
        const tryOne = async (u, label) => {
            const res = await fetch(u, { cache: 'no-store' });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const text = await res.text();
            const trimmed = text.trimStart();
            if (trimmed.startsWith('<') || trimmed.startsWith('\uFEFF<')) {
                throw new Error('atsakymas HTML, ne CSV');
            }
            return text;
        };
        try { return await tryOne(url, 'direct'); }
        catch (e) { errors.push('tiesiogiai: ' + e.message); }
        for (let i = 0; i < CORS_PROXIES.length; i++) {
            try { return await tryOne(CORS_PROXIES[i](url), `proxy${i + 1}`); }
            catch (e) { errors.push(`proxy${i + 1}: ${e.message}`); }
        }
        throw new Error('Nepavyko nuskaityti Sheets (' + errors.join('; ') + ')');
    }

    function parseCSV(text) {
        const rows = [];
        let row = [], field = '', inQuotes = false;
        for (let i = 0; i < text.length; i++) {
            const c = text[i];
            if (inQuotes) {
                if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
                else if (c === '"') inQuotes = false;
                else field += c;
            } else {
                if (c === '"') inQuotes = true;
                else if (c === ',') { row.push(field); field = ''; }
                else if (c === '\n' || c === '\r') {
                    if (c === '\r' && text[i + 1] === '\n') i++;
                    row.push(field); field = '';
                    if (row.some(v => v !== '')) rows.push(row);
                    row = [];
                } else field += c;
            }
        }
        if (field !== '' || row.length) { row.push(field); if (row.some(v => v !== '')) rows.push(row); }
        return rows;
    }

    function csvToObjects(csv) {
        if (!csv.length) return [];
        const headers = csv[0].map(h => h.trim().toLowerCase());
        return csv.slice(1).map(row => {
            const obj = {};
            headers.forEach((h, i) => obj[h] = (row[i] || '').trim());
            return obj;
        });
    }

    async function fetchSheetData(agent) {
        const cfg = agent.sheet;
        if (!cfg || cfg.mode === 'none') return null;

        if (cfg.mode === 'csv') {
            if (!cfg.csvUrl) return null;
            const built = buildCsvUrl(cfg.csvUrl, cfg.gid);
            if (!built) throw new Error('Nepavyko atpažinti Sheets nuorodos formato');
            const text = await fetchTextWithFallback(built.url);
            const rows = csvToObjects(parseCSV(text));
            rows.__kind = built.kind;
            return rows;
        }

        if (cfg.mode === 'api') {
            if (!cfg.sheetId || !state.settings.apiKey) {
                throw new Error('Trūksta Spreadsheet ID arba API rakto');
            }
            const range = encodeURIComponent(cfg.range || 'Sheet1!A:Z');
            const url = `https://sheets.googleapis.com/v4/spreadsheets/${cfg.sheetId}/values/${range}?key=${state.settings.apiKey}`;
            const res = await fetch(url);
            if (!res.ok) {
                const data = await res.json().catch(() => null);
                throw new Error(`Sheets API: ${data?.error?.message || res.statusText}`);
            }
            const data = await res.json();
            return csvToObjects(data.values || []);
        }
        return null;
    }

    function parseTimestamp(v) {
        if (v === null || v === undefined) return null;
        const s = String(v).trim();
        if (!s) return null;
        // Unix epoch in seconds (10 digits) or milliseconds (13 digits)
        if (/^\d{10}$/.test(s)) return new Date(parseInt(s, 10) * 1000);
        if (/^\d{13}$/.test(s)) return new Date(parseInt(s, 10));
        const d = new Date(s);
        return isNaN(d.getTime()) ? null : d;
    }

    function computeStats(rows, agent) {
        const cfg = agent.sheet;
        const tsCol = (cfg?.colTimestamp || 'timestamp').toLowerCase();
        const statusCol = (cfg?.colStatus || 'status').toLowerCase();
        const agentCol = (cfg?.colAgent || '').toLowerCase();
        const successVal = (cfg?.successValue || 'success').toLowerCase();

        let filtered = rows;
        let filterFell = false;
        if (agentCol) {
            const myName = (agent.name || '').toLowerCase().trim();
            // Exact match first
            let m = rows.filter(r => (r[agentCol] || '').toLowerCase().trim() === myName);
            // Fall back to substring match in either direction (e.g. "test" ↔ "Testas į Sheets")
            if (!m.length && myName) {
                m = rows.filter(r => {
                    const v = (r[agentCol] || '').toLowerCase().trim();
                    return v && (myName.includes(v) || v.includes(myName));
                });
                if (m.length) filterFell = true;
            }
            filtered = m;
        }

        const total = filtered.length;
        const success = filtered.filter(r => {
            const v = (r[statusCol] || '').toLowerCase();
            return v && (v.includes(successVal) || v === '1' || v === 'true' || v === 'ok');
        }).length;
        const successRate = total ? Math.round((success / total) * 100) : null;

        let lastRun = null;
        for (const r of filtered) {
            const d = parseTimestamp(r[tsCol]);
            if (d && (!lastRun || d > lastRun)) lastRun = d;
        }

        return {
            total,
            success,
            successRate,
            lastRun: lastRun ? lastRun.toISOString() : null,
            sheetRows: rows.length,
            filterFell
        };
    }

    const inFlightRefreshes = new Set();
    async function refreshAgentStats(agentId) {
        if (inFlightRefreshes.has(agentId)) return;
        const agent = getAgent(agentId);
        if (!agent || !agent.sheet || agent.sheet.mode === 'none') return;
        inFlightRefreshes.add(agentId);
        try {
            const rows = await fetchSheetData(agent);
            if (rows) {
                const prevTotal = agent.stats?.total ?? null;
                agent.stats = computeStats(rows, agent);
                agent.statsUpdated = new Date().toISOString();
                agent.statsError = null;
                if (agent.status === 'error') {
                    agent.status = agent.active ? 'active' : 'inactive';
                }
                saveAgent(agent);

                const matched = agent.stats.total;
                const totalInSheet = agent.stats.sheetRows;
                const kind = rows.__kind === 'gviz' ? 'gviz/real-time' : (rows.__kind === 'pub' ? 'pub/cache' : 'csv');
                let meta = `${totalInSheet} eil. lentelėje → ${matched} agento eil. · ${kind}`;
                if (agent.sheet.colAgent && totalInSheet > 0 && matched === 0) {
                    meta += ` ⚠ patikrinkite „${agent.sheet.colAgent}" stulpelio reikšmes`;
                } else if (agent.stats.filterFell) {
                    meta += ` (panaudota panaši atitiktis)`;
                }
                if (prevTotal === null || matched !== prevTotal) {
                    logActivity(agent.id, matched > (prevTotal || 0) ? 'success' : 'info',
                        `${agent.name}: statistika atnaujinta`, meta);
                }
                renderAgents();
                renderStats();
            }
        } catch (e) {
            console.warn(`Sheets fetch failed for ${agent.name}:`, e);
            const prevErr = agent.statsError;
            agent.statsError = e.message;
            saveAgent(agent);
            if (prevErr !== e.message) {
                logActivity(agent.id, 'error', `${agent.name}: Sheets nepavyko nuskaityti`, e.message);
            }
            renderAgents();
        } finally {
            inFlightRefreshes.delete(agentId);
        }
    }

    async function refreshAllStats(showToast = false) {
        const eligible = state.agents.filter(a => a.sheet && a.sheet.mode !== 'none');
        if (!eligible.length) {
            if (showToast) toast('Nėra agentų su Sheets integracija', 'info');
            return;
        }
        await Promise.allSettled(eligible.map(a => refreshAgentStats(a.id)));
        if (showToast) toast('Statistika atnaujinta', 'success');
    }

    // -------- Rendering --------
    function renderStats() {
        const total = state.agents.length;
        const active = state.agents.filter(a => a.active).length;
        let totalExec = 0, totalSuccess = 0, hasStats = false;
        for (const a of state.agents) {
            if (a.stats && typeof a.stats.total === 'number') {
                totalExec += a.stats.total;
                totalSuccess += a.stats.success || 0;
                hasStats = true;
            }
        }
        const rate = hasStats && totalExec ? Math.round((totalSuccess / totalExec) * 100) : null;
        $('stat-total').textContent = formatNumber(total);
        $('stat-active').textContent = formatNumber(active);
        $('stat-executions').textContent = formatNumber(totalExec);
        $('stat-success').textContent = rate !== null ? `${rate}%` : '—';
    }

    function renderAgents() {
        const grid = $('agents-grid');
        const empty = $('empty-state');

        if (!state.agents.length) {
            grid.innerHTML = '';
            empty.hidden = false;
            return;
        }
        empty.hidden = true;

        let filtered = state.agents;
        if (currentFilter === 'active')   filtered = filtered.filter(a => a.status === 'active' || (a.active && a.status !== 'error'));
        if (currentFilter === 'inactive') filtered = filtered.filter(a => !a.active && a.status !== 'error');
        if (currentFilter === 'error')    filtered = filtered.filter(a => a.status === 'error');

        if (!filtered.length) {
            grid.innerHTML = `<div class="empty-state" style="grid-column: 1/-1;"><div class="empty-icon">🔍</div><h3>Šiame filtre agentų nėra</h3><p>Pasirinkite kitą filtrą arba pridėkite agentą.</p></div>`;
            return;
        }

        grid.innerHTML = filtered.map(a => agentCardHTML(a)).join('');

        grid.querySelectorAll('[data-action]').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const id = btn.closest('.agent-card').dataset.id;
                const action = btn.dataset.action;
                if (action === 'edit') openAgentModal(id);
                if (action === 'trigger') triggerAgent(id);
                if (action === 'refresh') refreshAgentStats(id).then(() => toast('Atnaujinta', 'success'));
            });
        });

        grid.querySelectorAll('.switch input').forEach(input => {
            input.addEventListener('change', () => {
                const id = input.closest('.agent-card').dataset.id;
                input.disabled = true;
                toggleAgent(id, input.checked).finally(() => { input.disabled = false; });
            });
        });
    }

    function agentCardHTML(a) {
        const mode = a.mode || 'trigger';
        const status = a.status || (a.active ? 'active' : 'inactive');
        const statusLabel = {
            active: mode === 'trigger' ? 'Paleistas' : 'Aktyvus',
            inactive: mode === 'trigger' ? 'Laukia' : 'Sustabdytas',
            error: 'Klaida',
            pending: mode === 'trigger' ? 'Paleidžiama...' : 'Vykdoma...'
        }[status] || 'Sustabdytas';

        const stats = a.stats || {};
        const lastRun = stats.lastRun || a.lastToggle;
        const hasSheet = a.sheet && a.sheet.mode !== 'none';

        // Control element: switch for toggle mode, play button for trigger mode
        let controlHTML;
        if (mode === 'toggle') {
            controlHTML = `
                <label class="switch" title="${a.active ? 'Išjungti' : 'Įjungti'}">
                    <input type="checkbox" ${a.active ? 'checked' : ''} ${status === 'pending' ? 'disabled' : ''} />
                    <span class="slider"></span>
                </label>
            `;
        } else {
            controlHTML = `
                <button class="btn-play" data-action="trigger" title="Paleisti agentą" ${status === 'pending' ? 'disabled' : ''}>
                    ${status === 'pending'
                        ? '<svg class="spin" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>'
                        : '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><polygon points="6 3 20 12 6 21 6 3"/></svg>'}
                </button>
            `;
        }

        return `
            <div class="agent-card status-${status}" data-id="${a.id}">
                <div class="agent-header">
                    <div class="agent-title">
                        <div class="agent-icon">${escapeHtml(a.icon || '🤖')}</div>
                        <div class="agent-name-wrap">
                            <div class="agent-name" title="${escapeHtml(a.name)}">${escapeHtml(a.name)}</div>
                            <div class="agent-status"><span class="status-dot"></span>${statusLabel}</div>
                        </div>
                    </div>
                    ${controlHTML}
                </div>

                <div class="agent-description">${escapeHtml(a.description || 'Aprašymo nėra')}</div>

                <div class="agent-stats">
                    <div class="agent-stat">
                        <span class="agent-stat-label">Vykdymai</span>
                        <span class="agent-stat-value">${hasSheet ? formatNumber(stats.total ?? 0) : '—'}</span>
                    </div>
                    <div class="agent-stat">
                        <span class="agent-stat-label">Sėkmė</span>
                        <span class="agent-stat-value">${hasSheet && stats.successRate !== null && stats.successRate !== undefined ? stats.successRate + '%' : '—'}</span>
                    </div>
                </div>

                <div class="agent-meta">
                    <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
                    Paskutinis: ${formatRelative(lastRun)}
                </div>

                <div class="agent-actions">
                    ${hasSheet ? '<button class="btn btn-ghost" data-action="refresh" title="Atnaujinti statistiką">↻ Atnaujinti</button>' : ''}
                    <button class="btn btn-ghost" data-action="edit" title="Redaguoti">⚙ Redaguoti</button>
                </div>
            </div>
        `;
    }

    // -------- Modal: Agent --------
    function openAgentModal(id = null) {
        const isEdit = !!id;
        const agent = isEdit ? getAgent(id) : null;

        $('modal-title').textContent = isEdit ? 'Redaguoti agentą' : 'Pridėti agentą';
        $('agent-id').value = id || '';
        $('agent-name').value = agent?.name || '';
        $('agent-icon').value = agent?.icon || '';
        $('agent-description').value = agent?.description || '';
        $('agent-mode').value = agent?.mode || 'trigger';
        $('agent-webhook-trigger').value = agent?.webhook?.trigger || '';
        $('agent-webhook-on').value = agent?.webhook?.on || '';
        $('agent-webhook-off').value = agent?.webhook?.off || '';
        $('agent-webhook-method').value = agent?.webhook?.method || 'POST';

        const sheetMode = agent?.sheet?.mode || 'none';
        $('agent-sheet-mode').value = sheetMode;
        $('agent-sheet-csv').value = agent?.sheet?.csvUrl || '';
        $('agent-sheet-gid').value = agent?.sheet?.gid || '0';
        $('agent-sheet-id').value = agent?.sheet?.sheetId || '';
        $('agent-sheet-range').value = agent?.sheet?.range || 'Sheet1!A:D';
        $('agent-col-timestamp').value = agent?.sheet?.colTimestamp || 'timestamp';
        $('agent-col-status').value = agent?.sheet?.colStatus || 'status';
        $('agent-col-success').value = agent?.sheet?.successValue || 'success';
        $('agent-col-agent').value = agent?.sheet?.colAgent || '';

        updateModeVisibility();
        updateSheetVisibility();
        $('btn-delete-agent').hidden = !isEdit;
        showModal('modal-agent');
        setTimeout(() => $('agent-name').focus(), 50);
    }

    function updateModeVisibility() {
        const mode = $('agent-mode').value;
        $('webhook-trigger-wrap').hidden = mode !== 'trigger';
        $('webhook-toggle-wrap').hidden = mode !== 'toggle';
        $('mode-hint-trigger').hidden = mode !== 'trigger';
        $('mode-hint-toggle').hidden = mode !== 'toggle';
    }

    function updateSheetVisibility() {
        const mode = $('agent-sheet-mode').value;
        $('sheet-csv-wrap').hidden = mode !== 'csv';
        $('sheet-api-wrap').hidden = mode !== 'api';
        $('sheet-columns-wrap').hidden = mode === 'none';
        updateSheetUrlStatus();
    }

    function updateSheetUrlStatus() {
        const el = $('sheet-url-status');
        if (!el) return;
        const mode = $('agent-sheet-mode').value;
        const url = ($('agent-sheet-csv').value || '').trim();
        if (mode !== 'csv' || !url) { el.hidden = true; return; }

        const isPub = /\/pub\b.*output=csv/i.test(url) || /\/spreadsheets\/d\/e\//.test(url);
        const info = extractSheetInfo(url);

        el.hidden = false;
        el.style.padding = '8px 10px';
        el.style.borderRadius = '6px';
        el.style.marginTop = '6px';
        if (!info) {
            el.style.background = 'color-mix(in srgb, var(--danger) 15%, transparent)';
            el.style.color = 'var(--danger)';
            el.innerHTML = '✕ Nuoroda neatpažinta. Patikrinkite formatą.';
        } else if (isPub) {
            el.style.background = 'color-mix(in srgb, var(--warning) 15%, transparent)';
            el.style.color = 'var(--warning)';
            el.innerHTML = '⚠ <strong>Paskelbta CSV nuoroda</strong> — Google cache'+'ina iki 5 min, todėl skaičiai gali atsilikti. Realiam laikui naudokite įprastą share URL (<code>/d/{ID}/edit?usp=sharing</code>).';
        } else {
            el.style.background = 'color-mix(in srgb, var(--success) 15%, transparent)';
            el.style.color = 'var(--success)';
            el.innerHTML = '✓ <strong>Real-time gviz endpointas</strong> — duomenys atnaujinami iškart, be cache vėlavimo.';
        }
    }

    function collectAgentForm() {
        const id = $('agent-id').value || uid();
        const name = $('agent-name').value.trim();
        if (!name) { toast('Įveskite agento pavadinimą', 'warning'); $('agent-name').focus(); return null; }

        const mode = $('agent-mode').value;
        const triggerUrl = $('agent-webhook-trigger').value.trim();
        const onUrl = $('agent-webhook-on').value.trim();
        const offUrl = $('agent-webhook-off').value.trim();

        if (mode === 'trigger' && !triggerUrl) {
            toast('Įveskite webhook URL', 'warning'); $('agent-webhook-trigger').focus(); return null;
        }
        if (mode === 'toggle' && (!onUrl || !offUrl)) {
            toast('Įveskite ir ON, ir OFF webhook URL', 'warning');
            (!onUrl ? $('agent-webhook-on') : $('agent-webhook-off')).focus();
            return null;
        }

        const existing = getAgent(id);
        return {
            id,
            name,
            icon: $('agent-icon').value.trim() || '🤖',
            description: $('agent-description').value.trim(),
            mode,
            webhook: {
                trigger: triggerUrl,
                on: onUrl,
                off: offUrl,
                method: $('agent-webhook-method').value
            },
            sheet: {
                mode: $('agent-sheet-mode').value,
                csvUrl: $('agent-sheet-csv').value.trim(),
                gid: $('agent-sheet-gid').value.trim() || '0',
                sheetId: $('agent-sheet-id').value.trim(),
                range: $('agent-sheet-range').value.trim() || 'Sheet1!A:D',
                colTimestamp: $('agent-col-timestamp').value.trim() || 'timestamp',
                colStatus: $('agent-col-status').value.trim() || 'status',
                successValue: $('agent-col-success').value.trim() || 'success',
                colAgent: $('agent-col-agent').value.trim()
            },
            active: existing?.active || false,
            status: existing?.status || 'inactive',
            stats: existing?.stats || null,
            statsUpdated: existing?.statsUpdated || null,
            lastToggle: existing?.lastToggle || null,
            createdAt: existing?.createdAt || new Date().toISOString()
        };
    }

    function handleSaveAgent() {
        const agent = collectAgentForm();
        if (!agent) return;
        const isNew = !getAgent(agent.id);
        saveAgent(agent);
        logActivity(agent.id, 'info', `Agentas ${isNew ? 'pridėtas' : 'atnaujintas'}: ${agent.name}`);
        toast(`Agentas ${isNew ? 'pridėtas' : 'atnaujintas'}`, 'success');
        hideModal('modal-agent');
        renderAgents();
        renderStats();
        if (agent.sheet.mode !== 'none') refreshAgentStats(agent.id);
    }

    function handleDeleteAgent() {
        const id = $('agent-id').value;
        const agent = getAgent(id);
        if (!agent) return;
        if (!confirm(`Ar tikrai norite ištrinti agentą „${agent.name}"?`)) return;
        deleteAgent(id);
        logActivity(null, 'warning', `Agentas ištrintas: ${agent.name}`);
        toast(`Agentas ištrintas`, 'success');
        hideModal('modal-agent');
        renderAgents();
        renderStats();
    }

    // -------- Modal: Settings --------
    function openSettingsModal() {
        $('setting-api-key').value = state.settings.apiKey || '';
        $('setting-refresh').value = String(state.settings.refreshInterval || 60000);
        $('setting-payload').value = state.settings.payload || '';
        showModal('modal-settings');
    }

    function handleSaveSettings() {
        state.settings.apiKey = $('setting-api-key').value.trim();
        state.settings.refreshInterval = parseInt($('setting-refresh').value, 10) || 0;
        state.settings.payload = $('setting-payload').value;
        saveState();
        startAutoRefresh();
        toast('Nustatymai išsaugoti', 'success');
        hideModal('modal-settings');
    }

    // -------- Auto refresh --------
    function startAutoRefresh() {
        if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
        const interval = state.settings.refreshInterval;
        if (interval && interval > 0) {
            refreshTimer = setInterval(() => refreshAllStats(false), interval);
        }
    }

    // -------- Modal helpers --------
    function showModal(id) { $(id).hidden = false; document.body.style.overflow = 'hidden'; }
    function hideModal(id) { $(id).hidden = true; document.body.style.overflow = ''; }

    // -------- Theme --------
    function applyTheme(theme) {
        document.documentElement.setAttribute('data-theme', theme);
        state.settings.theme = theme;
        saveState();
    }

    function toggleTheme() {
        const next = state.settings.theme === 'dark' ? 'light' : 'dark';
        applyTheme(next);
    }

    // -------- Import / Export --------
    function exportConfig() {
        const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `agent-control-${new Date().toISOString().slice(0, 10)}.json`;
        a.click();
        URL.revokeObjectURL(url);
        toast('Eksportuota', 'success');
    }

    function importConfig(file) {
        const reader = new FileReader();
        reader.onload = (e) => {
            try {
                const data = JSON.parse(e.target.result);
                if (!data.agents) throw new Error('Netinkamas formatas');
                if (!confirm('Tai pakeis dabartinę konfigūraciją. Tęsti?')) return;
                state = {
                    agents: data.agents || [],
                    activity: data.activity || [],
                    settings: { ...state.settings, ...(data.settings || {}) }
                };
                saveState();
                applyTheme(state.settings.theme || 'dark');
                renderAgents();
                renderStats();
                renderActivity();
                startAutoRefresh();
                toast('Importuota', 'success');
                hideModal('modal-settings');
            } catch (err) {
                toast(`Importo klaida: ${err.message}`, 'error');
            }
        };
        reader.readAsText(file);
    }

    function generateMockData() {
        const eligible = state.agents.filter(a => a.sheet && a.sheet.mode !== 'none');
        if (!eligible.length) {
            toast('Nėra agentų su Sheets integracija — pridėkite arba įjunkite Sheets režimą', 'warning', 4500);
            return;
        }
        const now = Date.now();
        eligible.forEach(a => {
            const total = 15 + Math.floor(Math.random() * 90);
            const success = Math.floor(total * (0.72 + Math.random() * 0.25));
            a.stats = {
                total,
                success,
                successRate: Math.round((success / total) * 100),
                lastRun: new Date(now - Math.floor(Math.random() * 86400000 * 2)).toISOString()
            };
            a.statsUpdated = new Date().toISOString();
            a.status = a.active || a.mode === 'trigger' ? 'active' : 'inactive';
        });
        saveState();
        renderAgents();
        renderStats();
        logActivity(null, 'info', `Sugeneruoti testiniai duomenys (${eligible.length} agent.)`);
        toast(`Sugeneruoti testiniai duomenys (${eligible.length} agent.)`, 'success');
    }

    function resetAll() {
        if (!confirm('Ar tikrai išvalyti VISUS duomenis? Šio veiksmo atšaukti nepavyks.')) return;
        localStorage.removeItem(STORAGE_KEY);
        state = { agents: [], activity: [], settings: { apiKey: '', refreshInterval: 60000, payload: '', theme: 'dark' } };
        applyTheme('dark');
        renderAgents();
        renderStats();
        renderActivity();
        startAutoRefresh();
        hideModal('modal-settings');
        toast('Visi duomenys išvalyti', 'success');
    }

    // -------- Event wiring --------
    function bindEvents() {
        $('btn-add-agent').addEventListener('click', () => openAgentModal());
        $('btn-add-first').addEventListener('click', () => openAgentModal());
        $('btn-settings').addEventListener('click', openSettingsModal);
        $('btn-theme').addEventListener('click', toggleTheme);
        $('btn-refresh').addEventListener('click', () => refreshAllStats(true));
        $('btn-save-agent').addEventListener('click', handleSaveAgent);
        $('btn-delete-agent').addEventListener('click', handleDeleteAgent);
        $('btn-save-settings').addEventListener('click', handleSaveSettings);
        $('btn-clear-feed').addEventListener('click', () => {
            if (!state.activity.length) return;
            if (!confirm('Išvalyti veiklos srautą?')) return;
            state.activity = [];
            saveState();
            renderActivity();
        });

        $('agent-mode').addEventListener('change', updateModeVisibility);
        $('agent-sheet-mode').addEventListener('change', updateSheetVisibility);
        $('agent-sheet-csv').addEventListener('input', updateSheetUrlStatus);

        $('btn-export').addEventListener('click', exportConfig);
        $('btn-import').addEventListener('click', () => $('file-import').click());
        $('file-import').addEventListener('change', (e) => {
            const file = e.target.files[0];
            if (file) importConfig(file);
            e.target.value = '';
        });
        $('btn-mock-data').addEventListener('click', generateMockData);
        $('btn-reset').addEventListener('click', resetAll);

        document.querySelectorAll('.filter-tab').forEach(tab => {
            tab.addEventListener('click', () => {
                document.querySelectorAll('.filter-tab').forEach(t => t.classList.remove('active'));
                tab.classList.add('active');
                currentFilter = tab.dataset.filter;
                renderAgents();
            });
        });

        document.querySelectorAll('[data-close]').forEach(el => {
            el.addEventListener('click', () => hideModal(el.dataset.close));
        });

        document.querySelectorAll('.modal-backdrop').forEach(backdrop => {
            backdrop.addEventListener('click', (e) => {
                if (e.target === backdrop) {
                    backdrop.hidden = true;
                    document.body.style.overflow = '';
                }
            });
        });

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                document.querySelectorAll('.modal-backdrop:not([hidden])').forEach(m => {
                    m.hidden = true;
                    document.body.style.overflow = '';
                });
            }
        });
    }

    // -------- Init --------
    function init() {
        applyTheme(state.settings.theme || 'dark');
        bindEvents();
        renderStats();
        renderAgents();
        renderActivity();
        startAutoRefresh();
        if (state.agents.length) refreshAllStats(false);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
