/* Payroll & HR — single-page front end (no build step). */
'use strict';

const state = { companies: [], companyId: localStorage.getItem('payroll.company') || null, meta: null, employees: [], user: null };
const isMaster = () => state.user && state.user.role === 'master';
const isClient = () => state.user && state.user.role === 'client';
const canEdit = () => state.user && state.user.role !== 'client';
const $main = document.getElementById('main');

// ------------------------------------------------------------------ helpers
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else if (k === 'html') el.innerHTML = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  const add = (c) => {
    if (c === null || c === undefined || c === false) return;
    if (Array.isArray(c)) c.forEach(add);
    else el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  };
  children.forEach(add);
  return el;
}

async function api(method, url, body) {
  const headers = { 'X-Requested-With': 'payroll-app' };
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
  if (res.status === 401 && url !== '/api/login') { showLogin(data && data.error); throw new Error(data.error || 'Please log in.'); }
  if (res.status === 403 && data && data.mustChangePassword) { showChangePassword(true); throw new Error(data.error); }
  if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
  return data;
}
const capi = (method, path, body) => api(method, `/api/c/${state.companyId}${path}`, body);
const curl = (path) => `/api/c/${state.companyId}${path}`;

let toastTimer;
function toast(msg, isError) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.className = `show${isError ? ' error' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = ''; }, isError ? 5000 : 2500);
}
const fail = (err) => toast(err.message || String(err), true);

const inr = (n) => '₹' + Math.round(Number(n) || 0).toLocaleString('en-IN');
const num = (n) => Math.round(Number(n) || 0).toLocaleString('en-IN');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (m) => (m ? `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}` : '');
const dmy = (iso) => (iso ? iso.split('-').reverse().join('-') : '');
const todayIso = () => new Date().toISOString().slice(0, 10);
const company = () => state.companies.find((c) => c.id === state.companyId);
const empName = (id) => { const e = state.employees.find((x) => x.id === id); return e ? `${e.name} (${e.code})` : '—'; };
const STATUS_PILL = { draft: 'amber', finalized: 'green', pending: 'amber', approved: 'green', rejected: 'red', cancelled: '', open: 'blue', in_progress: 'amber', resolved: 'green', closed: '' };
const pill = (s, label) => h('span', { class: `pill ${STATUS_PILL[s] || ''}` }, label || String(s).replace('_', ' '));

function getPath(obj, path) { return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj); }
function setPath(obj, path, v) {
  const keys = path.split('.');
  let o = obj;
  keys.slice(0, -1).forEach((k) => { o[k] = o[k] || {}; o = o[k]; });
  o[keys[keys.length - 1]] = v;
}

/** Build form fields from specs; returns { node, read() }. */
function form(specs, values = {}) {
  const inputs = [];
  const field = (s) => {
    const v = getPath(values, s.key);
    const id = `f-${s.key.replace(/\./g, '-')}-${Math.random().toString(36).slice(2, 7)}`;
    let input;
    if (s.type === 'select') {
      input = h('select', { id }, s.options.map((o) => h('option', { value: o.value }, o.label)));
      input.value = v ?? s.default ?? s.options[0]?.value ?? '';
    } else if (s.type === 'checkbox') {
      input = h('input', { id, type: 'checkbox', checked: v ?? s.default ?? false });
    } else if (s.type === 'textarea') {
      input = h('textarea', { id, rows: s.rows || 3, placeholder: s.placeholder || '' }, v ?? '');
    } else {
      input = h('input', { id, type: s.type || 'text', value: v ?? s.default ?? '', placeholder: s.placeholder || '', step: s.type === 'number' ? (s.step || 'any') : null, min: s.min ?? null });
    }
    if (s.onInput) input.addEventListener('input', s.onInput);
    inputs.push({ s, input });
    if (s.type === 'checkbox') return h('div', { class: 'field check' }, input, h('label', { for: id }, s.label), s.help && h('span', { class: 'help' }, s.help));
    return h('div', { class: `field${s.wide ? ' wide' : ''}` }, h('label', { for: id }, s.label + (s.required ? ' *' : '')), input, s.help && h('span', { class: 'help' }, s.help));
  };
  const node = h('div', { class: 'form-grid' }, specs.map(field));
  return {
    node,
    inputs,
    read() {
      const out = {};
      for (const { s, input } of inputs) {
        let v = s.type === 'checkbox' ? input.checked : input.value;
        if (s.type === 'number') v = v === '' ? (s.blankAs ?? 0) : Number(v);
        setPath(out, s.key, v);
      }
      return out;
    }
  };
}

function modal({ title, body, actions = [], left = [], narrow, readOnly }) {
  if (readOnly) {
    body.querySelectorAll('input, select, textarea, button').forEach((el) => { el.disabled = true; });
    body.prepend(h('div', { class: 'readonly-note' }, 'View only — your login cannot change this.'));
    actions = actions.filter((a) => a.keepReadOnly); left = left.filter((a) => a.keepReadOnly);
  }
  const root = document.getElementById('modal-root');
  // Never lose typed work by accident: clicking outside does nothing, and once
  // something has been typed, Esc / × / Cancel ask before discarding it.
  let dirty = false;
  body.addEventListener('input', () => { dirty = true; });
  body.addEventListener('change', () => { dirty = true; });
  const close = () => { backdrop.remove(); document.removeEventListener('keydown', esc); };
  const tryClose = () => { if (!dirty || readOnly || window.confirm('Discard what you have entered?')) close(); };
  const esc = (e) => { if (e.key === 'Escape' && root.lastElementChild === backdrop) tryClose(); };
  const btn = (a) => h('button', { class: a.cls || '', onclick: async (e) => {
    const b = e.currentTarget; b.disabled = true;
    try { if ((await a.onClick(close)) !== false && a.close !== false) close(); } catch (err) { fail(err); } finally { b.disabled = false; }
  } }, a.label);
  const backdrop = h('div', { class: 'modal-backdrop' },
    h('div', { class: `modal${narrow ? ' narrow' : ''}` },
      h('div', { class: 'modal-head' }, h('h2', {}, title), h('button', { class: 'x', onclick: tryClose, 'aria-label': 'Close' }, '×')),
      h('div', { class: 'modal-body' }, body),
      h('div', { class: 'modal-foot' }, left.map(btn), h('div', { class: 'right' }, h('button', { onclick: tryClose }, actions.length ? 'Cancel' : 'Close'), actions.map(btn)))));
  root.appendChild(backdrop);
  document.addEventListener('keydown', esc);
  const first = backdrop.querySelector('input, select, textarea');
  if (first) first.focus();
  return close;
}

function confirmBox(message, onYes, label = 'Delete') {
  modal({ title: 'Please confirm', narrow: true, body: h('p', {}, message), actions: [{ label, cls: 'btn-danger', onClick: onYes }] });
}

function table(cols, rows, { onRow, empty = 'Nothing here yet.', foot } = {}) {
  if (!rows.length) return h('div', { class: 'empty' }, empty);
  return h('div', { class: 'table-wrap' }, h('table', {},
    h('thead', {}, h('tr', {}, cols.map((c) => h('th', { class: c.num ? 'num' : '' }, c.label)))),
    h('tbody', {}, rows.map((r) => h('tr', { class: onRow ? 'click' : '', onclick: onRow ? () => onRow(r) : null },
      cols.map((c) => h('td', { class: c.num ? 'num' : '' }, c.render ? c.render(r) : (c.num ? num(r[c.key]) : r[c.key] ?? '')))))),
    foot && h('tfoot', {}, h('tr', {}, cols.map((c) => h('td', { class: c.num ? 'num' : '' }, foot[c.key] ?? ''))))));
}

const pageHead = (title, sub, ...tools) => h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, title), sub && h('div', { class: 'sub' }, sub)), h('div', { class: 'toolbar' }, tools));
const empOptions = (list = state.employees, blank) => [...(blank ? [{ value: '', label: blank }] : []), ...list.map((e) => ({ value: e.id, label: `${e.name} (${e.code})${e.exitDate ? ' — exited' : ''}` }))];
// Income-tax Act, 2025 from April 2026; the 1961 Act's references for earlier months.
const lawFor = (month) => ((month || state.meta.newActFrom) >= state.meta.newActFrom ? state.meta.taxLaw.new : state.meta.taxLaw.old);
const isConsultantEmp = (e) => !!e && e.engagementType === 'consultant';
const isActive = (e) => !e.exitDate || e.exitDate >= todayIso();
const monthlyGross = (e) => state.meta.fixedComponents.reduce((s, c) => s + (Number((e.salary || {})[c.key]) || 0), 0);

// ------------------------------------------------------------------ routing
const PAGES = {};
async function loadCompanies() {
  state.companies = await api('GET', '/api/companies');
  if (!state.companies.some((c) => c.id === state.companyId)) state.companyId = state.companies[0]?.id || null;
  const sel = document.getElementById('company-select');
  sel.innerHTML = '';
  state.companies.forEach((c) => sel.appendChild(h('option', { value: c.id }, c.name)));
  sel.value = state.companyId || '';
  if (state.companyId) localStorage.setItem('payroll.company', state.companyId);
}
async function loadEmployees() {
  state.employees = state.companyId ? await capi('GET', '/employees') : [];
  state.employees.sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }));
}

async function render() {
  let [page, arg] = (location.hash.replace(/^#\/?/, '') || (isEmployee() ? 'my' : 'dashboard')).split('/');
  if (isEmployee() && page !== 'my') { location.hash = '#/my'; return; }
  document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.page === page));
  const navLink = document.querySelector(`#nav a[data-page="${page}"]`);
  if (navLink && navLink.hidden) { location.hash = '#/dashboard'; return; }
  if (page === 'users' || page === 'audit') {
    try { $main.replaceChildren(await PAGES[page](arg)); } catch (err) { $main.replaceChildren(h('div', { class: 'notice' }, err.message)); }
    return;
  }
  if (!state.companyId) { $main.replaceChildren(isMaster() ? welcome() : h('div', { class: 'welcome' }, h('h1', {}, 'No company yet'), h('p', { class: 'muted' }, 'Your login has not been given access to any company. Ask the master admin to assign one.'))); return; }
  $main.replaceChildren(h('div', { class: 'empty' }, 'Loading…'));
  try {
    if (!isEmployee()) await loadEmployees();
    const node = await (PAGES[page] || PAGES.dashboard)(arg);
    $main.replaceChildren(node);
  } catch (err) {
    $main.replaceChildren(h('div', { class: 'notice' }, err.message));
  }
}
const go = (hash) => { if (location.hash === hash) render(); else location.hash = hash; };

document.querySelectorAll('#nav a').forEach((a) => a.addEventListener('click', () => go(`#/${a.dataset.page}`)));
document.getElementById('company-select').addEventListener('change', (e) => {
  state.companyId = e.target.value;
  localStorage.setItem('payroll.company', state.companyId);
  render();
});
window.addEventListener('hashchange', render);

// ------------------------------------------------------------------ companies
const companySpecs = () => [
  { key: 'name', label: 'Company / trade name', required: true },
  { key: 'legalName', label: 'Legal name' },
  { key: 'address', label: 'Registered address', type: 'textarea', wide: true, rows: 2 },
  { key: 'state', label: 'State' },
  { key: 'pan', label: 'PAN' },
  { key: 'tan', label: 'TAN', help: 'Needed for TDS returns (Form 138 for salary, Form 140 for fees — earlier 24Q / 26Q)' },
  { key: 'gstin', label: 'GSTIN' },
  { key: 'cin', label: 'CIN / LLPIN' }
];

function welcome() {
  const f = form(companySpecs().slice(0, 4));
  return h('div', { class: 'welcome' },
    h('h1', {}, 'Welcome — add your first company'),
    h('p', { class: 'muted' }, 'You can manage any number of companies. Each has its own employees, payroll, PF/ESI registrations and HR desk.'),
    h('div', { class: 'card', style: 'text-align:left' }, f.node,
      h('div', { style: 'margin-top:14px' }, h('button', { class: 'btn-primary', onclick: async () => {
        try { const c = await api('POST', '/api/companies', f.read()); state.companyId = c.id; await loadCompanies(); go('#/company'); } catch (e) { fail(e); }
      } }, 'Create company'))));
}

function newCompanyModal() {
  const f = form(companySpecs());
  modal({ title: 'Add company', body: f.node, actions: [{ label: 'Create', cls: 'btn-primary', onClick: async () => {
    const c = await api('POST', '/api/companies', f.read());
    state.companyId = c.id; await loadCompanies(); toast('Company created — now fill in its statutory settings.'); go('#/company');
  } }] });
}

PAGES.companies = async () => {
  await loadCompanies();
  return h('div', {}, pageHead(isMaster() ? 'All Companies' : 'My Companies', `${state.companies.length} compan${state.companies.length === 1 ? 'y' : 'ies'}`, isMaster() && h('button', { class: 'btn-primary', onclick: newCompanyModal }, '+ Add company')),
    h('div', { class: 'card' }, table([
      { label: 'Company', render: (c) => h('strong', {}, c.name) },
      { label: 'State', key: 'state' },
      { label: 'PF Code', key: 'pfCode' },
      { label: 'ESI Code', key: 'esiCode' },
      { label: 'Active employees', key: 'employeeCount', num: true },
      { label: '', render: (c) => c.id === state.companyId ? pill('finalized', 'current') : h('button', { class: 'btn-sm', onclick: (e) => { e.stopPropagation(); state.companyId = c.id; localStorage.setItem('payroll.company', c.id); document.getElementById('company-select').value = c.id; go('#/dashboard'); } }, 'Switch') }
    ], state.companies)));
};

PAGES.company = async () => {
  const c = company();
  const ptOpts = state.meta.ptStates.map((s) => ({ value: s.code, label: s.label }));
  const general = form(companySpecs(), c);
  const statutory = form([
    { key: 'pfCode', label: 'PF establishment code', placeholder: 'e.g. MHBAN0012345000' },
    { key: 'esiCode', label: 'ESI employer code (17 digits)' },
    { key: 'ptRegNo', label: 'PT registration no.' },
    { key: 'lwfRegNo', label: 'LWF registration no.' },
    { key: 'payDaysBasis', label: 'Salary proration basis', type: 'select', options: [{ value: 'calendar', label: 'Calendar days in month' }, { value: 'fixed30', label: 'Fixed 30 days' }, { value: 'fixed26', label: 'Fixed 26 days' }] },
    { key: 'pfRestrictToCeiling', label: 'Restrict PF to the wage ceiling', type: 'checkbox', help: '₹15,000 till Sep 2026, ₹25,000 from Oct 2026 — see Setup → Statutory Limits. Can be overridden per employee.' },
    { key: 'pfEmployerOnCeiling', label: 'Employer share on ceiling only', type: 'checkbox', help: 'When an employee contributes on actual wages, cap the employer 12% at the ceiling.' },
    { key: 'pfIncludeAllowances', label: 'Include allowances (except HRA) in PF wages', type: 'checkbox', help: 'Per SC ruling (2019) for universally paid allowances.' },
    { key: 'labourCodeWageRule', label: 'Apply Labour Code 50% wage rule', type: 'checkbox', help: 'If Basic+DA is under 50% of pay, the shortfall is added to PF wages. Check with your consultant.' },
    { key: 'ptState', label: 'Professional Tax state', type: 'select', options: ptOpts },
    { key: 'ptCustomSlabs', label: 'Custom PT slabs', placeholder: '10000:0, 15000:150, *:200', help: 'Used when state is "Custom". Monthly gross up to : PT amount.' },
    { key: 'lwfEmployee', label: 'LWF — employee (₹)', type: 'number' },
    { key: 'lwfEmployer', label: 'LWF — employer (₹)', type: 'number' },
    { key: 'lwfMonths', label: 'LWF deduction months', placeholder: '6,12', help: 'Month numbers, e.g. 6,12 for June & December.' },
    { key: 'tds194jOnReimbursement', label: 'Consultants: deduct TDS (Sec 393(1)) on reimbursements too', type: 'checkbox', help: 'Off = TDS only on the fee; reimbursements of actual bills are paid in full. CBDT guidance has treated reimbursements as part of fees — tick if your tax advisor prefers that.' },
    { key: 'signatory', label: 'Signatory name (letters)' },
    { key: 'signatoryTitle', label: 'Signatory title' }
  ], c);

  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const offs = DAYS.map((d, i) => h('label', { style: 'margin-right:12px;color:var(--text)' }, h('input', { type: 'checkbox', 'data-dow': i, checked: (c.weeklyOffs || [0]).includes(i) }), ' ', d));
  const offsNode = h('div', {}, offs);

  let leaveTypes = JSON.parse(JSON.stringify(c.leaveTypes || []));
  const ltWrap = h('div');
  const drawLt = () => ltWrap.replaceChildren(h('table', {},
    h('thead', {}, h('tr', {}, ['Code', 'Name', 'Annual quota (days)', 'Paid?', ''].map((x) => h('th', {}, x)))),
    h('tbody', {}, leaveTypes.map((t, i) => h('tr', {},
      h('td', {}, h('input', { value: t.code, style: 'width:70px', oninput: (e) => { t.code = e.target.value; } })),
      h('td', {}, h('input', { value: t.name, oninput: (e) => { t.name = e.target.value; } })),
      h('td', {}, h('input', { type: 'number', value: t.quota, style: 'width:90px', oninput: (e) => { t.quota = Number(e.target.value); } })),
      h('td', {}, h('input', { type: 'checkbox', checked: t.paid, onchange: (e) => { t.paid = e.target.checked; } })),
      h('td', {}, h('button', { class: 'btn-sm btn-danger', onclick: () => { leaveTypes.splice(i, 1); drawLt(); } }, 'Remove')))))),
  h('button', { class: 'btn-sm', style: 'margin-top:8px', onclick: () => { leaveTypes.push({ code: '', name: '', quota: 0, paid: true }); drawLt(); } }, '+ Leave type'));
  drawLt();

  // Salary formulas (company default; can be changed per employee in salary setup).
  const tpl = { ...state.meta.defaultSalaryTemplate, ...(c.salaryTemplate || {}) };
  const tplForm = form([
    ...state.meta.fixedComponents.map((x) => ({ key: x.key, label: x.label })),
    { key: 'ctcIncludesGratuity', label: 'CTC includes gratuity (4.81% of Basic+DA)', type: 'checkbox', help: 'Used when a salary is entered as annual CTC. Employer PF and ESI are always included.' },
    { key: 'roundComponents', label: 'Rounding of Basic, HRA, LTA etc.', type: 'select', options: window.SalaryCalc.ROUNDING_OPTIONS.components },
    { key: 'roundBalance', label: 'Rounding of the BALANCE component (Special Allowance)', type: 'select', options: window.SalaryCalc.ROUNDING_OPTIONS.balance, help: 'Rounding the balance moves the gross / CTC by that small amount.' }
  ], { ...tpl, ctcIncludesGratuity: !!c.ctcIncludesGratuity, roundComponents: (c.salaryRounding || {}).components || 'nearest', roundBalance: window.SalaryCalc.balanceCode((c.salaryRounding || {}).balance) });
  const sampleIn = h('input', { type: 'number', value: 40000, style: 'width:140px' });
  const sampleType = h('select', { onchange: (e) => { sampleIn.value = e.target.value === 'ctc' ? 2300000 : 40000; drawSample(); } }, h('option', { value: 'gross' }, 'monthly gross'), h('option', { value: 'ctc' }, 'annual CTC'));
  const sampleOut = h('div');
  const readTpl = () => { const v = tplForm.read(); const t = {}; for (const x of state.meta.fixedComponents) t[x.key] = v[x.key]; return { t, g: v.ctcIncludesGratuity, r: window.SalaryCalc.cleanRounding({ components: v.roundComponents, balance: v.roundBalance }) }; };
  const drawSample = () => { const { t, g, r } = readTpl(); sampleOut.replaceChildren(salaryBreakup(window.SalaryCalc.compute({ total: sampleIn.value, totalType: sampleType.value, formulas: t, opts: { pfCeiling: 25000, pfOnActual: c.pfRestrictToCeiling === false, ctcIncludesGratuity: g, rounding: r } }))); };
  tplForm.node.addEventListener('input', drawSample); tplForm.node.addEventListener('change', drawSample); sampleIn.addEventListener('input', drawSample); setTimeout(drawSample);
  // Ready-made templates: fill the boxes, then edit and save as usual.
  const presetSel = h('select', { onchange: (e) => {
    const p = window.SalaryCalc.PRESETS[e.target.value];
    if (!p) return;
    for (const { s: spec, input } of tplForm.inputs) {
      if (spec.key === 'ctcIncludesGratuity') input.checked = !!p.ctcIncludesGratuity;
      else if (spec.key in p.formulas) input.value = p.formulas[spec.key];
    }
    if (Object.values(p.formulas).some(window.SalaryCalc.usesCtc)) { sampleType.value = 'ctc'; sampleIn.value = 2300000; }
    e.target.value = '';
    drawSample();
    toast('Template loaded — check the boxes, then Save settings.');
  } }, h('option', { value: '' }, 'Load a ready-made template…'), Object.entries(window.SalaryCalc.PRESETS).map(([k, p]) => h('option', { value: k }, p.label)));
  const docSettings = form([
    { key: 'email', label: 'HR email (replies go here)', type: 'email' },
    { key: 'phone', label: 'HR phone' },
    { key: 'docCc', label: 'Always CC these emails on documents', wide: true, placeholder: 'hr@company.com, manager@company.com' }
  ], c);

  const save = async () => {
    try {
      const { t, g, r } = readTpl();
      const body = { ...general.read(), ...statutory.read(), ...docSettings.read(), salaryTemplate: t, ctcIncludesGratuity: g, salaryRounding: r, leaveTypes, weeklyOffs: offs.map((l) => l.querySelector('input')).filter((i) => i.checked).map((i) => Number(i.dataset.dow)) };
      await api('PUT', `/api/companies/${c.id}`, body);
      await loadCompanies(); toast('Company settings saved.');
    } catch (e) { fail(e); }
  };

  return h('div', {}, pageHead('Company Settings', c.name, h('button', { class: 'btn-primary', onclick: save }, 'Save settings')),
    h('div', { class: 'card' }, h('h2', {}, 'Company details'), general.node),
    h('div', { class: 'card' }, h('h2', {}, 'Statutory & payroll settings'), statutory.node),
    h('div', { class: 'card' }, h('h2', {}, 'Salary formulas'),
      h('p', { class: 'help' }, 'How a total salary is split into components for this company. Write CTC * 50% (or 50% of CTC) for half the monthly CTC, GROSS * 50% for half the gross, BASIC * 40% for 40% of Basic, a plain number for a fixed amount, and BALANCE for the component that takes whatever is left. All components are monthly, so CTC here is the monthly CTC (annual ÷ 12); ACTC is the annual figure. MIN(), MAX(), ROUND(x, d), ROUNDUP(x, d) and ROUNDDOWN(x, d) also work (d = -1 for nearest ₹10, -2 for ₹100). Gratuity Allowance is paid in the salary and deducted again the same month (e.g. BASIC * 4.81%), so CTC = gross + employer PF — leave it 0 if you use "CTC includes gratuity" instead. Each employee can have their own formulas in their salary setup.'),
      h('div', { class: 'toolbar', style: 'margin-bottom:10px' }, presetSel),
      tplForm.node, h('div', { class: 'toolbar', style: 'margin:10px 0' }, h('span', {}, 'Try it with a'), sampleType, h('span', {}, 'of ₹'), sampleIn), sampleOut),
    h('div', { class: 'card' }, h('h2', {}, 'Documents & email'), h('p', { class: 'help' }, 'Used when sending joining and exit documents to employees.'), docSettings.node),
    h('div', { class: 'card' }, h('h2', {}, 'Weekly offs'), h('p', { class: 'help' }, 'Weekly offs and holidays are skipped when counting leave days.'), offsNode),
    h('div', { class: 'card' }, h('h2', {}, 'Leave policy'), h('p', { class: 'help' }, 'Unpaid leave types (Paid unchecked) are deducted as Loss of Pay in payroll automatically.'), ltWrap),
    isMaster() && h('div', { class: 'card' }, h('h2', {}, 'Danger zone'),
      h('button', { class: 'btn-danger', onclick: () => confirmBox(`Delete ${c.name} and ALL its employees, payroll runs and HR records? This cannot be undone.`, async () => {
        await api('DELETE', `/api/companies/${c.id}`); state.companyId = null; await loadCompanies(); toast('Company deleted.'); go('#/dashboard');
      }) }, 'Delete this company')));
};

// ------------------------------------------------------------------ dashboard
PAGES.dashboard = async () => {
  const d = await capi('GET', '/dashboard');
  const c = company();
  const tile = (k, v) => h('div', { class: 'tile' }, h('div', { class: 'k' }, k), h('div', { class: 'v' }, v));
  const lr = d.lastRun;
  const missing = [!c.pfCode && 'PF establishment code', !c.esiCode && 'ESI employer code', !c.tan && 'TAN', c.ptState === 'NONE' && 'Professional Tax state (if applicable)'].filter(Boolean);
  return h('div', {},
    pageHead('Dashboard', c.name,
      !canEdit() ? null : d.draftRun ? h('button', { onclick: () => go(`#/payroll/${d.draftRun.id}`) }, `Continue ${monthLabel(d.draftRun.month)} payroll`) : h('button', { class: 'btn-primary', onclick: () => go('#/payroll') }, 'Run payroll')),
    missing.length && canEdit() ? h('div', { class: 'notice' }, `Complete company setup: ${missing.join(', ')}. `, h('a', { href: '#/company' }, 'Open settings')) : null,
    h('div', { class: 'tiles' },
      tile('Active employees', d.counts.employees), tile('PF members', d.counts.pfMembers), tile('ESI members', d.counts.esiMembers),
      tile('Monthly gross (fixed)', inr(d.counts.monthlyCtc)), tile('Pending leave', d.counts.pendingLeaves), tile('Open tickets', d.counts.openTickets),
      d.counts.claimsToApprove ? h('a', { class: 'tile', href: '#/claims', style: 'text-decoration:none;color:inherit;border-color:#fcd34d' }, h('div', { class: 'k' }, canEdit() ? 'Claims to check & approve' : 'Claims waiting for HR'), h('div', { class: 'v' }, d.counts.claimsToApprove)) : null),
    h('div', { class: 'grid two' },
      h('div', { class: 'card' }, h('h2', {}, lr ? `Last payroll — ${monthLabel(lr.month)}` : 'Last payroll'),
        lr ? h('div', { class: 'kv' },
          h('div', {}, 'Employees'), h('div', {}, lr.totals.employees),
          h('div', {}, 'Gross'), h('div', {}, inr(lr.totals.gross)),
          h('div', {}, 'Deductions'), h('div', {}, inr(lr.totals.deductions)),
          h('div', {}, 'Net pay'), h('div', {}, inr(lr.totals.net)),
          h('div', {}, 'PF challan'), h('div', {}, inr(lr.challan.total)),
          h('div', {}, 'ESI challan'), h('div', {}, inr(lr.esiSummary.total)),
          h('div', { class: 'total' }, 'Cost to company'), h('div', { class: 'total' }, inr(lr.totals.employerCost))) : h('div', { class: 'empty' }, 'No finalized payroll yet.')),
      h('div', { class: 'card' }, h('h2', {}, 'Compliance calendar (this month)'),
        h('ul', { class: 'plain' }, d.dueDates.map((x) => h('li', {}, h('span', {}, x.what), h('strong', {}, dmy(x.due)))))),
      h('div', { class: 'card' }, h('h2', {}, 'Announcements'),
        d.announcements.length ? h('ul', { class: 'plain' }, d.announcements.map((a) => h('li', {}, h('span', {}, a.pinned ? '📌 ' : '', a.title), h('span', { class: 'muted' }, dmy((a.createdAt || '').slice(0, 10)))))) : h('div', { class: 'empty' }, 'None.')),
      h('div', { class: 'card' }, h('h2', {}, 'Upcoming holidays & celebrations'),
        h('ul', { class: 'plain' },
          d.upcomingHolidays.map((x) => h('li', {}, h('span', {}, x.name), h('span', { class: 'muted' }, dmy(x.date)))),
          d.birthdays.map((b) => h('li', {}, h('span', {}, `🎂 ${b.name}`), h('span', { class: 'muted' }, b.date.split('-').reverse().join('-')))),
          d.anniversaries.map((a) => h('li', {}, h('span', {}, `🎉 ${a.name}`), h('span', { class: 'muted' }, `${a.years} yr${a.years > 1 ? 's' : ''}`)))),
        !d.upcomingHolidays.length && !d.birthdays.length && !d.anniversaries.length ? h('div', { class: 'empty' }, 'Nothing coming up.') : null)));
};

// ------------------------------------------------------------------ employees
function employeeModal(emp, kind) {
  const c = company();
  const isNew = !emp;
  emp = emp || { engagementType: kind === 'consultant' ? 'consultant' : 'employee', pfApplicable: true, esiApplicable: true, ptApplicable: true, lwfApplicable: true, epsEligible: true, taxRegime: 'new', gender: 'M', salary: {}, leaveOpening: {} };
  const opts = (k) => [{ value: '', label: '—' }, ...state.meta.employeeOptions[k].map((x) => ({ value: x, label: x }))];
  const ptOpts = [{ value: '', label: `Company default (${(state.meta.ptStates.find((s) => s.code === c.ptState) || {}).label || 'None'})` }, ...state.meta.ptStates.map((s) => ({ value: s.code, label: s.label }))];
  const personal = form([
    { key: 'code', label: 'Employee code', required: true },
    { key: 'name', label: 'Full name', required: true },
    { key: 'gender', label: 'Gender', type: 'select', options: [{ value: 'M', label: 'Male' }, { value: 'F', label: 'Female' }, { value: 'O', label: 'Other' }] },
    { key: 'dob', label: 'Date of birth', type: 'date' },
    { key: 'fatherName', label: "Father's name" },
    { key: 'motherName', label: "Mother's name" },
    { key: 'maritalStatus', label: 'Marital status', type: 'select', options: opts('maritalStatus') },
    { key: 'spouseName', label: "Spouse's name" },
    { key: 'bloodGroup', label: 'Blood group', type: 'select', options: opts('bloodGroup') },
    { key: 'religion', label: 'Religion', type: 'select', options: opts('religion') },
    { key: 'category', label: 'Category (caste)', type: 'select', options: opts('category'), help: 'General or reserved (OBC / SC / ST / EWS)' },
    { key: 'phone', label: 'Mobile' },
    { key: 'email', label: 'Email', type: 'email' },
    { key: 'aadhaar', label: 'Aadhaar' },
    { key: 'pan', label: 'PAN' },
    { key: 'address', label: 'Current address', type: 'textarea', wide: true, rows: 2 },
    { key: 'permanentAddress', label: 'Permanent address', type: 'textarea', wide: true, rows: 2 },
    { key: 'permanentSameAsCurrent', label: 'Permanent address is the same as current', type: 'checkbox' }
  ], { ...emp, permanentSameAsCurrent: !!emp.address && emp.address === emp.permanentAddress });
  {
    const same = personal.inputs.find((x) => x.s.key === 'permanentSameAsCurrent').input;
    const cur = personal.inputs.find((x) => x.s.key === 'address').input;
    const perm = personal.inputs.find((x) => x.s.key === 'permanentAddress').input;
    const sync = () => { if (same.checked) perm.value = cur.value; perm.disabled = same.checked; };
    same.addEventListener('change', sync); cur.addEventListener('input', sync); sync();
  }
  const engagement = form([
    { key: 'engagementType', label: 'Type of person', type: 'select', wide: true, options: [
      { value: 'employee', label: 'Employee — paid salary (TDS u/s 392 of the Income-tax Act 2025, old 192; PF / ESI / PT apply)' },
      { value: 'consultant', label: 'Consultant — paid professional fees (TDS u/s 393(1) of the Income-tax Act 2025, old 194J; no PF / ESI / PT)' }] }
  ], { engagementType: emp.engagementType || 'employee' });
  const consultant = form([
    { key: 'monthlyFee', label: 'Monthly professional fee (₹)', type: 'number', min: 0, help: canSalary() ? 'Before GST. Changes are kept in a history.' : 'Only logins with salary rights can change the fee.' },
    { key: 'tds194jType', label: 'TDS category (rate)', type: 'select', options: [
      { value: 'professional', label: 'Professional services — Sec 393(1) (old 194J(b)), 10%' },
      { value: 'technical', label: 'Technical services / call centre — Sec 393(1) (old 194J(a)), 2%' }] },
    { key: 'lowerTdsRate', label: 'Lower TDS rate % (Sec 395(1) certificate)', type: 'number', min: 0, blankAs: '', help: 'Leave blank unless the consultant has given a lower / nil deduction certificate (Form 128; earlier Sec 197 / Form 13).' },
    { key: 'gstPercent', label: 'GST charged by the consultant', type: 'select', options: [{ value: '0', label: 'Not registered / no GST' }, { value: '18', label: '18%' }, { value: '12', label: '12%' }, { value: '5', label: '5%' }] },
    { key: 'gstin', label: "Consultant's GSTIN" },
    { key: 'natureOfService', label: 'Nature of service (shown on the fee statement)', placeholder: 'Professional / Consultancy' },
    { key: 'feeEngagement', label: 'Engagement type', type: 'select', options: ['Retainer', 'Project', 'Assignment', 'Hourly'].map((v) => ({ value: v, label: v })) },
    { key: 'billingBasis', label: 'Billing basis', type: 'select', options: ['Monthly', 'Quarterly', 'Milestone', 'Hourly'].map((v) => ({ value: v, label: v })) },
    { key: 'feeProrate', label: 'Reduce the fee for part months / days absent', type: 'checkbox', help: 'Untick to pay the full monthly fee for any month the contract is running.' }
  ], { ...emp, monthlyFee: emp.monthlyFee || '', tds194jType: emp.tds194jType || 'professional', lowerTdsRate: emp.lowerTdsRate ?? '', gstPercent: String(emp.gstPercent || 0), feeProrate: emp.feeProrate !== false, natureOfService: emp.natureOfService || '', feeEngagement: emp.feeEngagement || 'Retainer', billingBasis: emp.billingBasis || 'Monthly' });
  if (!canSalary()) consultant.inputs.find((x) => x.s.key === 'monthlyFee').input.disabled = true;
  const job = form([
    { key: 'designation', label: 'Designation' },
    { key: 'department', label: 'Department' },
    { key: 'location', label: 'Work location' },
    { key: 'manager', label: 'Reporting manager' },
    { key: 'doj', label: 'Date of joining', type: 'date', required: true },
    { key: 'exitDate', label: 'Exit / last working date', type: 'date' },
    { key: 'exitReason', label: 'Exit reason', type: 'select', options: ['', 'Resignation', 'Termination', 'Retirement', 'Death', 'Absconding', 'Contract end'].map((x) => ({ value: x, label: x || '—' })) }
  ], emp);
  const statutory = form([
    { key: 'pfApplicable', label: 'PF applicable', type: 'checkbox' },
    { key: 'uan', label: 'UAN (12 digits)' },
    { key: 'pfNumber', label: 'PF member ID' },
    { key: 'pfJoinDate', label: 'EPF joining date', type: 'date', help: 'Blank = same as date of joining' },
    { key: 'pfOnActual', label: 'PF on actual wages (above ceiling)', type: 'checkbox' },
    { key: 'epsEligible', label: 'EPS (pension) member', type: 'checkbox', help: 'Untick for excluded members. EPS stops automatically at 58.' },
    { key: 'vpfPercent', label: 'Voluntary PF %', type: 'number' },
    { key: 'esiApplicable', label: 'ESI applicable', type: 'checkbox', help: 'Covered while gross ≤ ₹21,000' },
    { key: 'esiNumber', label: 'ESI IP number (10 digits)' },
    { key: 'esiJoinDate', label: 'ESI joining date', type: 'date', help: 'Blank = same as date of joining' },
    { key: 'esiContinueCover', label: 'Keep ESI till contribution period ends', type: 'checkbox', help: 'Tick when pay crosses ₹21,000 mid-period (Apr–Sep / Oct–Mar).' },
    { key: 'disabled', label: 'Person with disability', type: 'checkbox', help: 'ESI ceiling ₹25,000' },
    { key: 'ptApplicable', label: 'Professional Tax applicable', type: 'checkbox' },
    { key: 'ptState', label: 'PT state', type: 'select', options: ptOpts },
    { key: 'lwfApplicable', label: 'LWF applicable', type: 'checkbox' },
    { key: 'taxRegime', label: 'Income-tax regime', type: 'select', options: [{ value: 'new', label: 'New regime — Sec 202 (old 115BAC)' }, { value: 'old', label: 'Old regime (opted out of Sec 202)' }] },
    { key: 'taxDeductions', label: 'Old-regime deductions / yr (₹)', type: 'number', help: 'Chapter VIII deductions (old 80C, 80D etc.), HRA exemption — used for the TDS estimate' },
    { key: 'tdsMonthly', label: 'Fixed TDS per month (₹)', type: 'number', min: 0, blankAs: '', help: 'Blank = the app estimates TDS. Enter the figure from your tax working to deduct that every month (a figure typed in a payroll run still wins).' }
  ], emp);

  // Fixed monthly deductions, e.g. health insurance — deducted every month.
  const recurring = JSON.parse(JSON.stringify(emp.recurringDeductions || []));
  const recWrap = h('div');
  const drawRecurring = () => {
    recWrap.replaceChildren(recurring.length ? h('div', { class: 'table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, ['Deduction', 'Amount per month (₹)', ''].map((x) => h('th', {}, x)))),
      h('tbody', {}, recurring.map((d, i) => h('tr', {},
        h('td', {}, h('input', { value: d.label || '', placeholder: 'e.g. Health insurance', style: 'width:240px', oninput: (e) => { d.label = e.target.value; } })),
        h('td', {}, h('input', { type: 'number', min: 0, value: d.amount || '', style: 'width:140px', oninput: (e) => { d.amount = e.target.value; } })),
        h('td', {}, h('button', { class: 'btn-sm btn-danger', type: 'button', onclick: () => { recurring.splice(i, 1); drawRecurring(); } }, 'Remove'))))))) : h('p', { class: 'help' }, 'None. Add things like health insurance premium or canteen that are deducted every month.'),
    h('button', { class: 'btn-sm', type: 'button', style: 'margin-top:8px', onclick: () => { recurring.push({ label: '', amount: '' }); drawRecurring(); } }, '+ Add deduction'));
  };
  drawRecurring();
  const reimb = form([
    { key: 'reimbursementAllowed', label: 'Can claim reimbursements', type: 'checkbox', help: 'Lets this employee (or HR on their behalf) submit expense claims.' },
    { key: 'reimbursementLimit', label: 'Monthly claim limit (₹)', type: 'number', help: 'Optional. Claims above it are flagged, not blocked. 0 = no limit.' }
  ], emp);
  const bank = form([
    { key: 'bankName', label: 'Bank name' },
    { key: 'bankAccount', label: 'Account number' },
    { key: 'bankIfsc', label: 'IFSC' }
  ], emp);
  // Salary: new employees get the editor (salary rights only); existing ones show the
  // current structure with a button to the salary setup (revisions with effective date).
  let newSalary = null;
  let salaryNode;
  if (isNew) {
    if (canSalary()) {
      newSalary = salaryEditor({ template: { ...state.meta.defaultSalaryTemplate, ...(c.salaryTemplate || {}) }, opts: empCalc(emp, { pfOnActual: c.pfRestrictToCeiling === false, ctcIncludesGratuity: !!c.ctcIncludesGratuity, rounding: window.SalaryCalc.cleanRounding(c.salaryRounding) }) });
      salaryNode = h('div', {}, h('p', { class: 'help' }, 'Applies from the date of joining. Later changes are made as revisions with an effective date.'), newSalary.node);
    } else salaryNode = h('p', { class: 'help' }, 'Salary is set by a login with salary rights (master, or staff given the right in Users & Logins) after the employee is added.');
  } else {
    const g = monthlyGross(emp);
    salaryNode = h('div', {},
      g ? salaryBreakup({ salary: emp.salary || {} }, { calc: empCalc(emp, { ctcIncludesGratuity: !!c.ctcIncludesGratuity }) }) : h('p', { class: 'help' }, 'No salary set yet.'),
      h('button', { class: 'btn-sm', type: 'button', style: 'margin-top:8px', onclick: () => salaryModal(emp, () => { document.querySelectorAll('.modal-backdrop').forEach((m) => m.remove()); render(); }) },
        canSalary() ? (g ? 'Revise salary / history…' : 'Set salary…') : 'Salary history…'),
      g ? [' ', h('a', { class: 'btn btn-sm', target: '_blank', href: curl(`/employees/${emp.id}/salary-structure.pdf`) }, 'Salary structure PDF'),
        canEdit() ? [' ', h('button', { class: 'btn-sm', type: 'button', onclick: () => docsModal(emp, 'custom', ['salary_structure']).catch(fail) }, '✉ Email salary structure')] : null] : null);
  }
  const leaveOpening = form((c.leaveTypes || []).filter((t) => t.paid).map((t) => ({ key: `leaveOpening.${t.code}`, label: `${t.name} opening balance`, type: 'number' })), emp);

  // Nominees (PF Form 2 / ESI / gratuity): any number of rows, shares must total 100%.
  const nominees = JSON.parse(JSON.stringify(emp.nominees || []));
  const nomWrap = h('div');
  const shareNote = h('span', { class: 'help' });
  const relOpts = ['', ...state.meta.employeeOptions.relationship];
  const updateShare = () => {
    const t = nominees.reduce((a, n) => a + (Number(n.sharePercent) || 0), 0);
    shareNote.textContent = nominees.length ? `Total share: ${t}%${Math.abs(t - 100) > 0.001 ? ' — should add up to 100%' : ' ✓'}` : 'No nominee added yet.';
    shareNote.style.color = nominees.length && Math.abs(t - 100) > 0.001 ? 'var(--warn)' : '';
  };
  const drawNominees = () => {
    const cell = (n, key, attrs = {}) => h('input', { value: n[key] ?? '', ...attrs, oninput: (e) => { n[key] = e.target.value; if (key === 'sharePercent') updateShare(); } });
    nomWrap.replaceChildren(nominees.length ? h('div', { class: 'table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, ['Name', 'Relationship', 'Date of birth', 'Share %', 'Mobile', 'Address', ''].map((x) => h('th', {}, x)))),
      h('tbody', {}, nominees.map((n, i) => h('tr', {},
        h('td', {}, cell(n, 'name', { style: 'width:150px' })),
        h('td', {}, (() => { const sel = h('select', { onchange: (e) => { n.relationship = e.target.value; } }, relOpts.map((r) => h('option', { value: r }, r || '—'))); sel.value = n.relationship || ''; return sel; })()),
        h('td', {}, cell(n, 'dob', { type: 'date' })),
        h('td', {}, cell(n, 'sharePercent', { type: 'number', min: 0, max: 100, style: 'width:70px' })),
        h('td', {}, cell(n, 'phone', { style: 'width:110px' })),
        h('td', {}, cell(n, 'address', { style: 'width:170px' })),
        h('td', {}, h('button', { class: 'btn-sm btn-danger', type: 'button', onclick: () => { nominees.splice(i, 1); drawNominees(); } }, 'Remove'))))))) : '',
    h('div', { class: 'toolbar', style: 'margin-top:8px' },
      h('button', { class: 'btn-sm', type: 'button', onclick: () => { nominees.push({ name: '', relationship: '', dob: '', sharePercent: nominees.length ? 0 : 100, phone: '', address: '' }); drawNominees(); } }, '+ Add nominee'), shareNote));
    updateShare();
  };
  drawNominees();

  const salaryFs = h('fieldset', {}, h('legend', {}, 'Salary structure'), salaryNode);
  const statutoryFs = h('fieldset', {}, h('legend', {}, 'Statutory (PF / ESI / PT / Tax)'), statutory.node);
  const consultantFs = h('fieldset', {}, h('legend', {}, 'Consultancy fee & TDS u/s 393(1) (old 194J)'), consultant.node,
    h('p', { class: 'help' }, 'TDS is deducted at the rate above (20% if PAN is missing — Sec 397(2), old 206AA) once the tax year\'s fees cross ₹50,000, with catch-up for earlier months. Approved reimbursements are paid with the fee. The monthly document is a Fee Statement instead of a payslip.'));
  const typeSel = engagement.inputs[0].input;
  const showType = () => { const c = typeSel.value === 'consultant'; salaryFs.hidden = c; statutoryFs.hidden = c; consultantFs.hidden = !c; };
  typeSel.addEventListener('change', showType); showType();
  const body = h('div', {},
    h('fieldset', {}, h('legend', {}, 'Type'), engagement.node),
    h('fieldset', {}, h('legend', {}, 'Personal'), personal.node),
    h('fieldset', {}, h('legend', {}, 'Employment'), job.node),
    salaryFs, consultantFs, statutoryFs,
    h('fieldset', {}, h('legend', {}, 'Fixed monthly deductions'), recWrap),
    h('fieldset', {}, h('legend', {}, 'Reimbursements'), reimb.node),
    h('fieldset', {}, h('legend', {}, 'Nominees (PF / ESI / gratuity)'), nomWrap),
    h('fieldset', {}, h('legend', {}, 'Bank'), bank.node),
    h('fieldset', {}, h('legend', {}, 'Leave opening balances (carried forward)'), leaveOpening.node));

  const read = () => ({ ...engagement.read(), ...(typeSel.value === 'consultant' ? (() => { const v = consultant.read(); if (!canSalary()) delete v.monthlyFee; return v; })() : {}), ...personal.read(), ...job.read(), ...statutory.read(), ...bank.read(), ...reimb.read(), ...leaveOpening.read(), nominees, recurringDeductions: recurring.map((d) => ({ label: String(d.label || '').trim(), amount: Number(d.amount) || 0 })).filter((d) => d.label || d.amount), ...(newSalary ? { salarySetup: newSalary.read() } : {}) });
  modal({
    title: isNew ? (kind === 'consultant' ? 'Add consultant' : 'Add employee') : `${emp.name} (${emp.code})`,
    body,
    readOnly: !canEdit(),
    left: isNew ? [] : [
      { label: 'Delete', cls: 'btn-danger', onClick: () => confirmBox(`Delete ${emp.name}? Prefer setting an exit date for anyone who has been paid.`, async () => { await capi('DELETE', `/employees/${emp.id}`); toast('Employee deleted.'); render(); }), close: true },
      { label: 'Documents on file…', keepReadOnly: true, onClick: () => { filesModal(emp).catch(fail); return false; }, close: false },
      ...(canEdit() ? [{ label: 'Send documents…', onClick: () => { docsModal(emp).catch(fail); return false; }, close: false }] : [])],
    actions: [{ label: isNew ? (typeSel.value === 'consultant' ? 'Add consultant' : 'Add employee') : 'Save', cls: 'btn-primary', onClick: async () => {
      const v = read();
      if (newSalary && (v.engagementType === 'consultant' || (v.salarySetup.mode === 'formula' && !Number(v.salarySetup.total)))) delete v.salarySetup;
      const saved = isNew ? await capi('POST', '/employees', v) : await capi('PUT', `/employees/${emp.id}`, v);
      toast('Employee saved.'); await render();
      // Offer the joining pack for a new joiner, and the exit pack once an exit date is set.
      if (isNew) offerDocs(saved, 'joining', `${saved.name} added. Send the offer letter, appointment letter and NDA now?`);
      else if (saved.exitDate && !emp.exitDate) offerDocs(saved, 'exit', `Exit date set for ${saved.name}. Send the relieving letter, experience certificate, exit undertaking and F&F statement now?`);
    } }]
  });
}

function offerDocs(emp, pack, message) {
  modal({ title: pack === 'exit' ? 'Exit documents' : 'Joining documents', narrow: true, body: h('p', {}, message),
    actions: [{ label: 'Yes, prepare documents', cls: 'btn-primary', onClick: () => { docsModal(emp, pack).catch(fail); } }] });
}

function importModal() {
  const ta = h('textarea', { rows: 10, placeholder: 'Paste CSV here, or choose a file…' });
  const file = h('input', { type: 'file', accept: '.csv,text/csv', onchange: async (e) => { ta.value = await e.target.files[0].text(); } });
  modal({
    title: 'Import employees from CSV',
    body: h('div', {}, h('p', {}, 'Download the ', h('a', { href: curl('/employees/import-template.csv') }, 'template'), ' (dates as YYYY-MM-DD or DD-MM-YYYY; Y/N for PF/ESI/PT). Existing codes are skipped.'), file, h('div', { style: 'margin-top:10px' }, ta)),
    actions: [{ label: 'Import', cls: 'btn-primary', onClick: async () => {
      const r = await capi('POST', '/employees/import', { csv: ta.value });
      toast(`Imported ${r.imported} employee(s).`);
      if (r.errors.length) modal({ title: 'Some rows were skipped', body: h('ul', {}, r.errors.map((e) => h('li', {}, e))) });
      render();
    } }]
  });
}

PAGES.employees = async () => {
  let filter = 'active', q = '', kind = '';
  const listWrap = h('div');
  const draw = () => {
    const rows = state.employees.filter((e) => (filter === 'all' || (filter === 'active') === isActive(e)) &&
      (!kind || (kind === 'consultant') === isConsultantEmp(e)) &&
      (!q || `${e.name} ${e.code} ${e.department || ''} ${e.designation || ''}`.toLowerCase().includes(q)));
    listWrap.replaceChildren(table([
      { label: 'Code', key: 'code' },
      { label: 'Name', render: (e) => h('strong', {}, e.name) },
      { label: 'Designation', key: 'designation' },
      { label: 'Department', key: 'department' },
      { label: 'Type', render: (e) => (isConsultantEmp(e) ? pill('pending', 'Consultant · 393(1)') : pill('open', 'Salaried · 392')) },
      { label: 'Joined', render: (e) => dmy(e.doj) },
      { label: 'Monthly pay', num: true, render: (e) => num(isConsultantEmp(e) ? e.monthlyFee || 0 : monthlyGross(e)) },
      { label: 'PF', render: (e) => (isConsultantEmp(e) ? '—' : e.pfApplicable ? (e.uan ? pill('approved', 'UAN') : pill('pending', 'no UAN')) : '—') },
      { label: 'ESI', render: (e) => (isConsultantEmp(e) ? '—' : e.esiApplicable ? (monthlyGross(e) <= 21000 || e.esiContinueCover ? pill('approved', 'covered') : pill('', 'above limit')) : '—') },
      { label: 'Status', render: (e) => (isActive(e) ? pill('approved', 'active') : pill('', `exited ${dmy(e.exitDate)}`)) }
    ], rows, { onRow: (e) => employeeModal(e), empty: state.employees.length ? 'No employees match.' : 'No employees yet — add one or import a CSV.' }));
  };
  draw();
  const search = h('input', { placeholder: 'Search name, code, department…', oninput: (e) => { q = e.target.value.toLowerCase(); draw(); } });
  const sel = h('select', { onchange: (e) => { filter = e.target.value; draw(); } }, h('option', { value: 'active' }, 'Active'), h('option', { value: 'exited' }, 'Exited'), h('option', { value: 'all' }, 'All'));
  const kindSel = h('select', { onchange: (e) => { kind = e.target.value; draw(); } }, h('option', { value: '' }, 'Salaried & consultants'), h('option', { value: 'employee' }, 'Salaried (TDS Sec 392)'), h('option', { value: 'consultant' }, 'Consultants (TDS Sec 393(1))'));
  return h('div', {}, pageHead('Employees', `${state.employees.filter(isActive).length} active`, search, sel, kindSel,
    h('a', { class: 'btn', href: curl('/employees/export.csv') }, 'Download employee master'),
    canEdit() && h('button', { onclick: importModal }, 'Import CSV'), canEdit() && h('button', { onclick: () => employeeModal(null, 'consultant') }, '+ Add consultant'), canEdit() && h('button', { class: 'btn-primary', onclick: () => employeeModal() }, '+ Add employee')),
  h('div', { class: 'card' }, listWrap));
};

// ------------------------------------------------------------------ payroll
PAGES.payroll = async (runId) => {
  if (runId) return runPage(runId);
  const runs = await capi('GET', '/runs');
  const monthIn = h('input', { type: 'month', value: new Date().toISOString().slice(0, 7) });
  const create = async () => {
    try { const r = await capi('POST', '/runs', { month: monthIn.value }); go(`#/payroll/${r.id}`); } catch (e) { fail(e); }
  };
  return h('div', {}, pageHead('Payroll Runs', canEdit() ? 'One run per month. Finalize to lock it and record loan recoveries.' : 'Monthly payroll processed for your company.', canEdit() && monthIn, canEdit() && h('button', { class: 'btn-primary', onclick: create }, 'Start payroll')),
    h('div', { class: 'card' }, table([
      { label: 'Month', render: (r) => h('strong', {}, monthLabel(r.month)) },
      { label: 'Status', render: (r) => pill(r.status) },
      { label: 'Employees', num: true, render: (r) => r.totals.employees },
      { label: 'Gross', num: true, render: (r) => num(r.totals.gross) },
      { label: 'Deductions', num: true, render: (r) => num(r.totals.deductions) },
      { label: 'Net pay', num: true, render: (r) => num(r.totals.net) },
      { label: 'PF challan', num: true, render: (r) => num(r.challan.total) },
      { label: 'ESI', num: true, render: (r) => num(r.esiSummary.total) },
      { label: 'CTC', num: true, render: (r) => num(r.totals.employerCost) }
    ], runs, { onRow: (r) => go(`#/payroll/${r.id}`), empty: 'No payroll runs yet. Pick a month and click Start payroll.' })));
};

const INPUT_COLS = [
  { key: 'lopDays', label: 'LOP days' }, { key: 'arrears', label: 'Arrears (Basic/DA)' }, { key: 'arrearsOther', label: 'Arrears (allow.)' }, { key: 'overtime', label: 'Overtime' },
  { key: 'incentive', label: 'Incentive' }, { key: 'bonus', label: 'Bonus' }, { key: 'reimbursement', label: 'Reimb.' },
  { key: 'loanRecovery', label: 'Loan EMI' }, { key: 'otherDeduction', label: 'Other ded.' }, { key: 'tdsOverride', label: 'TDS' }
];

function consultantDetail(run, row) {
  const x = row.result, c = x.consultancy;
  const line = (k, v) => [h('div', {}, k), h('div', {}, inr(v))];
  const reimb = x.earnings.reimbursement || 0;
  modal({
    title: `${row.emp.name} — ${monthLabel(run.month)} (consultant)`,
    body: h('div', {},
      x.warnings.length ? h('div', { class: 'notice' }, x.warnings.join(' ')) : null,
      h('p', { class: 'muted' }, `${c.typeLabel} · Days on contract ${x.paidDays}/${x.daysInMonth}`),
      h('div', { class: 'grid two' },
        h('div', {}, h('h3', {}, 'Fee'), h('div', { class: 'kv' },
          line('Professional fee', c.fee), c.extraFee ? line('Additional fee', c.extraFee) : null, x.gst ? line(`GST @ ${x.gstPercent}%`, x.gst) : null,
          h('div', { class: 'total' }, 'Total fee'), h('div', { class: 'total' }, inr(c.fee + c.extraFee + x.gst)),
          reimb ? line('Reimbursements', reimb) : null)),
        h('div', {}, h('h3', {}, `TDS u/s ${lawFor(run.month).fees} & deductions`), h('div', { class: 'kv' },
          line(`TDS @ ${c.rate}% on ₹${num(c.base)}`, x.deductions.tds),
          line(`Fees earlier this ${lawFor(run.month).year}`, c.fyBaseBefore), line(`TDS earlier this ${lawFor(run.month).year}`, c.fyTdsBefore),
          x.deductions.loan ? line('Loan / advance', x.deductions.loan) : null,
          (x.recurringLines || []).map((d) => line(d.label, d.amount)),
          x.deductions.other ? line('Other', x.deductions.other) : null,
          h('div', { class: 'total' }, reimb ? 'Total payable (incl. reimbursements)' : 'Net payable'), h('div', { class: 'total' }, inr(x.net)))))),
    left: canEdit() ? [{ label: '✉ Email this statement', keepReadOnly: true, onClick: () => { payslipEmailModal(run, [row.employeeId]).catch(fail); return false; }, close: false }] : [],
    actions: [
      { label: '⬇ Download', keepReadOnly: true, onClick: () => { downloadPayslip(run, [row.employeeId]); return false; }, close: false },
      { label: 'Open fee statement', cls: 'btn-primary', keepReadOnly: true, onClick: () => { window.open(curl(`/runs/${run.id}/payslips.pdf?employee=${row.employeeId}`), '_blank'); } }]
  });
}

function rowDetail(run, row) {
  if (row.result.kind === 'consultant') return consultantDetail(run, row);
  const x = row.result;
  const line = (k, v) => [h('div', {}, k), h('div', {}, inr(v))];
  const reimb = x.earnings.reimbursement || 0;
  const earn = [...state.meta.fixedComponents, ...state.meta.variableEarnings].filter((c) => c.key !== 'reimbursement' && x.earnings[c.key]).flatMap((c) => line(c.label, x.earnings[c.key]));
  modal({
    title: `${row.emp.name} — ${monthLabel(run.month)}`,
    body: h('div', {},
      x.warnings.length ? h('div', { class: 'notice' }, x.warnings.join(' ')) : null,
      h('p', { class: 'muted' }, `Days in month ${x.daysInMonth} · On rolls ${x.onRollsDays} · LOP ${x.lopDays} · Paid ${x.paidDays}`),
      h('div', { class: 'grid two' },
        h('div', {}, h('h3', {}, 'Earnings'), h('div', { class: 'kv' }, earn, h('div', { class: 'total' }, 'Gross'), h('div', { class: 'total' }, inr(x.gross - reimb)))),
        h('div', {}, h('h3', {}, 'Deductions'), h('div', { class: 'kv' },
          line('PF (12%)', x.deductions.pf), line('VPF', x.deductions.vpf), line('ESI (0.75%)', x.deductions.esi), line(`Prof. Tax (${x.ptState})`, x.deductions.pt),
          line('LWF', x.deductions.lwf), line(x.tdsFixed != null ? `TDS (fixed monthly; estimate ${inr(x.tdsEstimate)})` : `TDS (estimate ${inr(x.tdsEstimate)})`, x.deductions.tds), line('Loan / advance', x.deductions.loan),
          x.deductions.gratuity ? line('Gratuity (recovered)', x.deductions.gratuity) : null,
          (x.recurringLines || []).map((d) => line(d.label, d.amount)),
          line('Other', x.deductions.other),
          h('div', { class: 'total' }, 'Net salary'), h('div', { class: 'total' }, inr(x.net - reimb)),
          reimb ? [h('div', {}, 'Reimbursements'), h('div', {}, inr(reimb))] : null,
          reimb ? [h('div', { class: 'total' }, 'Grand total'), h('div', { class: 'total' }, inr(x.net))] : null)),
        h('div', {}, h('h3', {}, 'PF'), h('div', { class: 'kv' },
          line('PF wages (actual)', x.pf.wages), line('EPF wages', x.pf.epfWages), line('EPS wages', x.pf.epsWages), line('EDLI wages', x.pf.edliWages),
          line('Employee PF (12%)', x.deductions.pf), line('Employer EPS (8.33%)', x.pf.eps), line('Employer EPF (3.67%)', x.pf.employerEpf), line('EDLI (0.5%)', x.pf.edli))),
        h('div', {}, h('h3', {}, 'ESI & employer cost'), h('div', { class: 'kv' },
          line('ESI wages', x.esi.wages), line('Employer ESI (3.25%)', x.esi.employer), line('Employer LWF', x.lwf.employer),
          x.ctcMonthly !== undefined ? [h('div', { class: 'total' }, 'Monthly CTC (gross + employer PF / ESI)'), h('div', { class: 'total' }, inr(x.ctcMonthly))] : null,
          h('div', {}, 'Total employer cost (incl. EDLI, LWF)'), h('div', {}, inr(x.employerCost - reimb)))))),
    left: canEdit() ? [{ label: '✉ Email this payslip', keepReadOnly: true, onClick: () => { payslipEmailModal(run, [row.employeeId]).catch(fail); return false; }, close: false }] : [],
    actions: [
      { label: '⬇ Download', keepReadOnly: true, onClick: () => { downloadPayslip(run, [row.employeeId]); return false; }, close: false },
      { label: 'Open payslip PDF', cls: 'btn-primary', keepReadOnly: true, onClick: () => { window.open(curl(`/runs/${run.id}/payslips.pdf?employee=${row.employeeId}`), '_blank'); } }]
  });
}

// Save payslip PDF(s): one person → their PDF; several → a ZIP of separate PDFs.
function downloadPayslip(run, ids, asZip) {
  const q = ids && ids.length ? `?employee=${ids.join(',')}&download=1` : '?download=1';
  const a = h('a', { href: curl(`/runs/${run.id}/payslips.${asZip || (ids && ids.length > 1) ? 'zip' : 'pdf'}${q}`), download: '' });
  document.body.append(a); a.click(); a.remove();
}

async function runPage(runId) {
  const run = await capi('GET', `/runs/${runId}`);
  const locked = run.status !== 'draft' || !canEdit();
  const changes = {};
  const saveBtn = h('button', { class: 'btn-primary', disabled: true, onclick: async () => {
    try { await capi('PUT', `/runs/${run.id}`, { inputs: changes }); toast('Saved and recalculated.'); render(); } catch (e) { fail(e); }
  } }, 'Save & recalculate');

  const cell = (row, key) => {
    const auto = (key === 'lopDays' && !row.input.lopManual) || (key === 'loanRecovery' && !row.input.loanManual) || (key === 'reimbursement' && !row.input.reimbManual) || ((key === 'arrears' || key === 'arrearsOther') && row.input.arrearsAuto && !row.input.arrearsManual);
    const val = row.input[key];
    return h('input', {
      type: 'number', min: 0, step: key === 'lopDays' ? 0.5 : 1, disabled: locked,
      value: key === 'tdsOverride' ? (val === undefined || val === '' ? '' : val) : (val || ''),
      placeholder: key === 'tdsOverride' ? String(row.result.tdsFixed ?? row.result.tdsEstimate) : '0',
      title: auto ? (key.startsWith('arrears') ? `Auto: salary revision arrears for ${(row.arrearsDetail || []).map((d) => monthLabel(d.month)).join(', ')}. Editing overrides it.` : 'Auto-filled (from approved unpaid leave / active loans / approved expense claims). Editing overrides it.') : (key === 'tdsOverride' ? (row.result.tdsFixed != null ? 'Blank = fixed monthly TDS from employee details' : 'Blank = auto estimate') : ''),
      oninput: (e) => { changes[row.employeeId] = { ...(changes[row.employeeId] || {}), [key]: e.target.value }; e.target.classList.add('changed'); saveBtn.disabled = false; }
    });
  };

  const T = run.totals;
  const grid = h('div', { class: 'table-wrap' }, h('table', { class: 'run-grid' },
    h('thead', {}, h('tr', {}, h('th', {}, 'Employee'), h('th', { class: 'num' }, 'Paid days'), INPUT_COLS.map((c) => h('th', { class: 'num' }, c.label)), ['Gross', 'PF', 'ESI', 'PT', 'TDS', 'Deductions', 'Net pay'].map((x) => h('th', { class: 'num' }, x)), h('th', {}, ''))),
    h('tbody', {}, run.rows.map((row) => h('tr', {},
      h('td', {}, h('button', { class: 'linklike', onclick: () => rowDetail(run, row) }, row.emp.name), h('div', { class: 'help', style: 'white-space:nowrap' }, row.emp.code, ' ',
        row.result.kind === 'consultant' ? h('span', { class: 'pill pending', title: `Consultant — TDS u/s ${lawFor(run.month).fees}` }, lawFor(run.month).fees) : null,
        row.offRolls ? h('span', { class: 'pill', title: 'Not on the rolls this month — only reimbursements are paid' }, 'claims only') : null, ' ', row.result.warnings.length ? h('span', { class: 'warn-icon', title: row.result.warnings.join('\n') }, '⚠') : '', ' ',
        h('button', { class: 'btn-sm', title: 'Download payslip', onclick: () => downloadPayslip(run, [row.employeeId]) }, '⬇'),
        canEdit() ? [' ', h('button', { class: 'btn-sm', title: row.emp.email ? `Email payslip to ${row.emp.email}` : 'No email in employee details', onclick: () => payslipEmailModal(run, [row.employeeId]).catch(fail) }, '✉')] : null)),
      h('td', { class: 'num' }, `${row.result.paidDays}/${row.result.daysInMonth}`),
      INPUT_COLS.map((c) => h('td', { class: 'num' }, cell(row, c.key))),
      h('td', { class: 'num' }, num(row.result.gross)), h('td', { class: 'num' }, num(row.result.deductions.pf + row.result.deductions.vpf)),
      h('td', { class: 'num' }, num(row.result.deductions.esi)), h('td', { class: 'num' }, num(row.result.deductions.pt)), h('td', { class: 'num' }, num(row.result.deductions.tds)),
      h('td', { class: 'num' }, num(row.result.totalDeductions)), h('td', { class: 'num' }, h('strong', {}, num(row.result.net))),
      h('td', {}, !locked && (row.input.lopManual || row.input.loanManual || row.input.reimbManual || row.input.arrearsManual) ? h('button', { class: 'btn-sm', title: 'Reset LOP / loan EMI / reimbursements to automatic', onclick: async () => { await capi('PUT', `/runs/${run.id}`, { inputs: { [row.employeeId]: { resetAuto: true } } }); render(); } }, '↺ auto') : '')))),
    h('tfoot', {}, h('tr', {}, h('td', {}, `Total (${T.employees})`), h('td', {}), INPUT_COLS.map(() => h('td', {})),
      [T.gross, T.pfEmployee + T.vpf, T.esiEmployee, T.pt, T.tds, T.deductions, T.net].map((v) => h('td', { class: 'num' }, num(v))), h('td', {})))));

  const dl = (file, label) => h('a', { class: 'btn btn-sm', href: curl(`/runs/${run.id}/export/${file}`) }, label);
  const actions = !canEdit() ? [] : locked
    ? [!isMaster() ? h('span', { class: 'help' }, 'Finalized — only the master login can reopen it.') : h('button', { onclick: () => confirmBox('Reopen this payroll for editing? Loan recoveries recorded at finalization will be reversed until you finalize again.', async () => { await capi('POST', `/runs/${run.id}/reopen`); render(); }, 'Reopen') }, 'Reopen')]
    : [saveBtn,
      h('button', { class: 'btn-danger', onclick: () => confirmBox(`Delete the ${monthLabel(run.month)} draft payroll?`, async () => { await capi('DELETE', `/runs/${run.id}`); go('#/payroll'); }) }, 'Delete draft'),
      h('button', { onclick: () => {
        if (!saveBtn.disabled) return toast('Save your changes first.', true);
        confirmBox(`Finalize ${monthLabel(run.month)} payroll? It will be locked and loan EMIs recorded.`, async () => { await capi('POST', `/runs/${run.id}/finalize`); toast('Payroll finalized.'); render(); }, 'Finalize');
      } }, 'Finalize ✓')];

  return h('div', {},
    pageHead(`Payroll — ${monthLabel(run.month)}`, h('span', {}, pill(run.status), ' ', run.status !== 'draft' ? `Finalized ${dmy((run.finalizedAt || '').slice(0, 10))}` : !canEdit() ? 'Draft — still being prepared, figures may change.' : 'Draft — figures refresh from employee master, approved leave and loans each time you open it.'),
      h('button', { onclick: () => go('#/payroll') }, '← All runs'), ...actions),
    h('div', { class: 'tiles' },
      [['Gross', T.gross], ['Net pay', T.net], ['PF challan', run.challan.total], ['ESI challan', run.esiSummary.total], ['Prof. Tax', T.pt],
        ...(T.tds194j || T.consultants ? [[`TDS ${lawFor(run.month).salary} (salary)`, T.tds192 ?? T.tds], [`TDS ${lawFor(run.month).fees} (consultants)`, T.tds194j]] : [['TDS', T.tds]]),
        ...(T.reimbursement ? [['Reimbursements', T.reimbursement]] : []), ['Cost to company', T.employerCost]]
        .map(([k, v]) => h('div', { class: 'tile' }, h('div', { class: 'k' }, k), h('div', { class: 'v' }, inr(v))))),
    h('div', { class: 'card' }, h('div', { class: 'toolbar', style: 'margin-bottom:12px' },
      h('a', { class: 'btn btn-sm', target: '_blank', href: curl(`/runs/${run.id}/payslips.pdf`) }, '📄 All payslips (one PDF)'),
      h('button', { class: 'btn-sm', title: 'One PDF file per employee, in a ZIP', onclick: () => downloadPayslip(run, null, true) }, '⬇ Separate payslips (ZIP)'),
      canEdit() ? h('button', { class: 'btn-sm', onclick: () => payslipEmailModal(run).catch(fail) }, '✉ Email payslips to employees') : null,
      canEdit() ? h('button', { class: 'btn-sm', title: 'Payment date and bank UTR / reference, printed on consultant fee statements', onclick: () => paymentModal(run) }, `🏦 Payment date & UTR${run.payment && run.payment.date ? ` (${dmy(run.payment.date)})` : ''}`) : null,
      dl('register.csv', 'Salary register'), T.consultants ? dl('consultants.csv', `Consultancy register (${lawFor(run.month).fees})`) : null, dl('bank.csv', 'Bank transfer sheet'), dl('ecr.txt', 'PF ECR file'), dl('esic.csv', 'ESIC upload'), dl('pt.csv', 'PT report'), dl('tds.csv', T.consultants ? `TDS report (${lawFor(run.month).salary} & ${lawFor(run.month).fees})` : 'TDS report')),
    grid,
    h('p', { class: 'help' }, 'Click an employee for the full breakdown and their payslip; ⬇ downloads one payslip and ✉ emails it to that employee. LOP and Loan EMI fill automatically from approved unpaid leave and active loans; TDS shows the new/old-regime estimate as a placeholder — type a figure to override.')));
}

// Payment date and bank UTR / reference per person (can be filled after finalizing).
function paymentModal(run) {
  const p = run.payment || {};
  const date = h('input', { type: 'date', value: p.date || '' });
  const all = h('input', { placeholder: 'Same reference for everyone (optional)' });
  const refs = run.rows.map((r) => ({ id: r.employeeId, input: h('input', { value: (p.refs || {})[r.employeeId] || '', placeholder: 'UTR / reference no.' }), r }));
  const body = h('div', {},
    h('p', { class: 'help' }, 'Printed in the "Payment Information" box of each consultant fee statement. You can fill this in after the payroll is finalized, once the bank transfer is done.'),
    h('div', { class: 'grid two' }, h('label', {}, 'Payment date', date), h('label', {}, 'Bulk reference', all,
      h('button', { class: 'btn-sm', type: 'button', style: 'margin-top:6px', onclick: () => refs.forEach((x) => { if (!x.input.value) x.input.value = all.value; }) }, 'Fill empty rows'))),
    h('div', { class: 'table-wrap' }, h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Code'), h('th', {}, 'Name'), h('th', { class: 'num' }, 'Net'), h('th', {}, 'UTR / reference'))),
      h('tbody', {}, refs.map((x) => h('tr', {}, h('td', {}, x.r.emp.code), h('td', {}, x.r.emp.name), h('td', { class: 'num' }, inr(x.r.result.net)), h('td', {}, x.input)))))));
  modal({ title: `Payment details — ${monthLabel(run.month)}`, body, actions: [{ label: 'Save', cls: 'btn-primary', onClick: async () => {
    await capi('PUT', `/runs/${run.id}/payment`, { date: date.value, refs: Object.fromEntries(refs.map((x) => [x.id, x.input.value])) });
    toast('Payment details saved.'); render();
  } }] });
}

// ------------------------------------------------------------------ compliance
PAGES.compliance = async (runId) => {
  const runs = await capi('GET', '/runs');
  if (!runs.length) return h('div', {}, pageHead('PF / ESI / PT / TDS'), h('div', { class: 'card empty' }, 'Run a payroll first — challans and return files are generated from it.'));
  const run = await capi('GET', `/runs/${runId || runs[0].id}`);
  const c = company();
  const sel = h('select', { onchange: (e) => go(`#/compliance/${e.target.value}`) }, runs.map((r) => h('option', { value: r.id }, `${monthLabel(r.month)} (${r.status})`)));
  sel.value = run.id;
  const ch = run.challan, es = run.esiSummary;
  const dl = (file, label) => h('a', { class: 'btn btn-sm', href: curl(`/runs/${run.id}/export/${file}`) }, label);
  const kv = (pairs) => h('div', { class: 'kv' }, pairs.map(([k, v, total]) => [h('div', { class: total ? 'total' : '' }, k), h('div', { class: total ? 'total' : '' }, typeof v === 'number' ? inr(v) : v)]));

  const ptByState = {};
  run.rows.forEach((r) => { if (r.result.pt) { const s = r.result.ptState; ptByState[s] = ptByState[s] || { n: 0, amt: 0 }; ptByState[s].n++; ptByState[s].amt += r.result.pt; } });
  const issues = run.rows.flatMap((r) => r.result.warnings.map((w) => ({ name: `${r.emp.name} (${r.emp.code})`, w })));
  const [y, m] = run.month.split('-').map(Number);
  const next = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
  const L = lawFor(run.month);
  const salRows = run.rows.filter((r) => r.result.kind !== 'consultant'), feeRows = run.rows.filter((r) => r.result.kind === 'consultant');
  const tdsSalary = salRows.reduce((s, r) => s + r.result.tds, 0), tdsFees = feeRows.reduce((s, r) => s + r.result.tds, 0);
  const due = (ret) => (m <= 3 ? `Q4 (Jan–Mar) — ${ret} due 31 May` : m <= 6 ? `Q1 (Apr–Jun) — ${ret} due 31 Jul` : m <= 9 ? `Q2 (Jul–Sep) — ${ret} due 31 Oct` : `Q3 (Oct–Dec) — ${ret} due 31 Jan`);

  return h('div', {}, pageHead('Statutory Compliance', `${c.name} · PF code ${c.pfCode || '—'} · ESI code ${c.esiCode || '—'}`, sel),
    run.status === 'draft' ? h('div', { class: 'notice' }, 'This payroll is still a draft — finalize it before filing.') : null,
    issues.length ? h('div', { class: 'notice' }, h('strong', {}, `${issues.length} data issue(s) to fix before filing:`), h('ul', {}, issues.map((i) => h('li', {}, `${i.name}: ${i.w}`)))) : h('div', { class: 'info' }, 'No data issues found for this month.'),
    h('div', { class: 'grid two' },
      h('div', { class: 'card' }, h('h2', {}, `EPF challan — ${monthLabel(run.month)}`), h('p', { class: 'help' }, `Due by 15-${next.slice(5)}-${next.slice(0, 4)}. Upload the ECR on the EPFO unified portal, then pay the TRRN.`),
        kv([['Members', String(ch.members)], ['EPF wages', ch.epfWages], ['EPS wages', ch.epsWages], ['EDLI wages', ch.edliWages],
          ['A/c 1 — EPF (employee share incl. VPF)', ch.ac1Employee], ['A/c 1 — EPF (employer 3.67%)', ch.ac1Employer], ['A/c 2 — Admin charges (0.5%, min ₹500)', ch.ac2],
          ['A/c 10 — EPS (8.33%)', ch.ac10], ['A/c 21 — EDLI (0.5%)', ch.ac21], ['A/c 22 — EDLI admin', ch.ac22], ['Total PF challan', ch.total, true]]),
        h('div', { class: 'toolbar', style: 'margin-top:12px' }, dl('ecr.txt', 'Download ECR (.txt)'))),
      h('div', { class: 'card' }, h('h2', {}, `ESI — ${monthLabel(run.month)}`), h('p', { class: 'help' }, `Due by 15-${next.slice(5)}-${next.slice(0, 4)}. Upload on the ESIC portal (Monthly Contribution → upload).`),
        kv([['Covered employees', String(es.members)], ['ESI wages', es.wages], ['Employee share (0.75%)', es.employee], ['Employer share (3.25%)', es.employer], ['Total ESI challan', es.total, true]]),
        h('div', { class: 'toolbar', style: 'margin-top:12px' }, dl('esic.csv', 'Download ESIC upload'))),
      h('div', { class: 'card' }, h('h2', {}, 'Professional Tax'),
        Object.keys(ptByState).length ? kv([...Object.entries(ptByState).map(([s, v]) => [`${(state.meta.ptStates.find((x) => x.code === s) || {}).label || s} (${v.n} emp)`, v.amt]), ['Total PT', run.totals.pt, true]]) : h('p', { class: 'muted' }, 'No PT deducted this month.'),
        h('div', { class: 'toolbar', style: 'margin-top:12px' }, dl('pt.csv', 'Download PT report'))),
      h('div', { class: 'card' }, h('h2', {}, `TDS on salary (Sec ${L.salary}${L.salaryOld ? `, old ${L.salaryOld}` : ''})`),
        h('p', { class: 'help' }, L.act),
        kv([['Employees with TDS', String(salRows.filter((r) => r.result.tds > 0).length)], ['TDS deducted', tdsSalary, true]]),
        h('p', { class: 'help' }, `Deposit by 07-${next.slice(5)}-${next.slice(0, 4)}${m === 3 ? ' (March: by 30 April)' : ''}. Quarterly return: ${due(L.salaryReturn)}. Annual certificate to employees: ${L.salaryCert}.`),
        h('div', { class: 'toolbar', style: 'margin-top:12px' }, dl('tds.csv', 'Download TDS report'))),
      feeRows.length ? h('div', { class: 'card' }, h('h2', {}, `TDS on consultants' fees (Sec ${L.fees}${L.feesOld ? `, old ${L.feesOld}` : ''})`),
        h('p', { class: 'help' }, L.act),
        kv([['Consultants with TDS', String(feeRows.filter((r) => r.result.tds > 0).length)], ['TDS deducted', tdsFees, true]]),
        h('p', { class: 'help' }, `Deposit by 07-${next.slice(5)}-${next.slice(0, 4)}${m === 3 ? ' (March: by 30 April)' : ''}. Quarterly return: ${due(L.feesReturn)}. Quarterly certificate to consultants: ${L.feesCert}.`),
        h('div', { class: 'toolbar', style: 'margin-top:12px' }, dl('consultants.csv', 'Download consultancy register'))) : null,
      h('div', { class: 'card' }, h('h2', {}, 'Labour Welfare Fund'),
        kv([['Employee contribution', run.totals.lwfEmployee], ['Employer contribution', run.totals.lwfEmployer], ['Total LWF', run.totals.lwfEmployee + run.totals.lwfEmployer, true]]),
        h('p', { class: 'help' }, `Deducted in months: ${c.lwfMonths || '—'} (set in Company Settings).`))));
};

// ------------------------------------------------------------------ loans
PAGES.loans = async () => {
  const loans = await capi('GET', '/loans');
  const rec = (l) => (l.recoveries || []).reduce((s, r) => s + r.amount, 0);
  const edit = (loan) => {
    const f = form([
      { key: 'employeeId', label: 'Employee', type: 'select', options: empOptions(state.employees.filter(isActive)) },
      { key: 'type', label: 'Type', type: 'select', options: ['Loan', 'Salary Advance'].map((x) => ({ value: x, label: x })) },
      { key: 'amount', label: 'Amount (₹)', type: 'number', required: true },
      { key: 'emi', label: 'Monthly EMI (₹)', type: 'number', required: true },
      { key: 'startMonth', label: 'Recovery starts', type: 'month', default: new Date().toISOString().slice(0, 7) },
      { key: 'note', label: 'Note', wide: true }
    ], loan || {});
    modal({ title: loan ? (canEdit() ? 'Edit loan / advance' : 'Loan / advance') : 'New loan / advance', narrow: true, readOnly: !canEdit(),
      body: h('div', {}, f.node, loan && loan.recoveries && loan.recoveries.length ? h('div', {}, h('h3', {}, 'Recovered'), h('ul', { class: 'plain' }, loan.recoveries.map((r) => h('li', {}, monthLabel(r.month), h('strong', {}, inr(r.amount)))))) : null),
      left: loan ? [{ label: 'Delete', cls: 'btn-danger', onClick: async () => { await capi('DELETE', `/loans/${loan.id}`); render(); } }] : [],
      actions: [{ label: 'Save', cls: 'btn-primary', onClick: async () => { if (loan) await capi('PUT', `/loans/${loan.id}`, f.read()); else await capi('POST', '/loans', f.read()); toast('Saved.'); render(); } }] });
  };
  return h('div', {}, pageHead('Loans & Advances', 'EMIs are deducted automatically in payroll and recorded when the run is finalized.', canEdit() && h('button', { class: 'btn-primary', onclick: () => edit() }, '+ New loan / advance')),
    h('div', { class: 'card' }, table([
      { label: 'Employee', render: (l) => empName(l.employeeId) },
      { label: 'Type', key: 'type' },
      { label: 'Amount', num: true, key: 'amount' },
      { label: 'EMI', num: true, key: 'emi' },
      { label: 'Starts', render: (l) => monthLabel(l.startMonth) },
      { label: 'Recovered', num: true, render: (l) => num(rec(l)) },
      { label: 'Outstanding', num: true, render: (l) => h('strong', {}, num(l.amount - rec(l))) },
      { label: 'Status', render: (l) => (l.amount - rec(l) <= 0 ? pill('approved', 'closed') : pill('open', 'active')) }
    ], loans, { onRow: edit, empty: 'No loans or advances.' })));
};

// ------------------------------------------------------------------ leave
PAGES.leave = async () => {
  const c = company();
  const leaves = await capi('GET', '/leaves');
  let filter = 'pending';
  const typeName = (code) => ((c.leaveTypes || []).find((t) => t.code === code) || {}).name || code;
  const listWrap = h('div');
  const act = async (l, action, force) => {
    try { await capi('POST', `/leaves/${l.id}/${action}`, { force }); toast({ approve: 'Leave approved.', reject: 'Leave rejected.', cancel: 'Leave cancelled.' }[action]); render(); } catch (e) {
      if (action === 'approve' && /left but/.test(e.message)) confirmBox(e.message, () => act(l, 'approve', true), 'Approve anyway'); else fail(e);
    }
  };
  const draw = () => listWrap.replaceChildren(table([
    { label: 'Employee', render: (l) => empName(l.employeeId) },
    { label: 'Type', render: (l) => typeName(l.type) },
    { label: 'From', render: (l) => dmy(l.from) },
    { label: 'To', render: (l) => (l.halfDay ? 'half day' : dmy(l.to)) },
    { label: 'Days', num: true, render: (l) => l.days },
    { label: 'Reason', key: 'reason' },
    { label: 'Status', render: (l) => pill(l.status) },
    { label: 'By', render: (l) => l.decidedBy || l.createdBy || '' },
    { label: '', render: (l) => !canEdit() ? '' : h('div', { class: 'toolbar' },
      l.status === 'pending' && h('button', { class: 'btn-sm btn-primary', onclick: () => act(l, 'approve') }, 'Approve'),
      l.status === 'pending' && h('button', { class: 'btn-sm btn-danger', onclick: () => act(l, 'reject') }, 'Reject'),
      l.status === 'approved' && h('button', { class: 'btn-sm', onclick: () => act(l, 'cancel') }, 'Cancel')) }
  ], leaves.filter((l) => filter === 'all' || l.status === filter), { empty: 'No leave applications here.' }));
  draw();

  const apply = () => {
    const f = form([
      { key: 'employeeId', label: 'Employee', type: 'select', options: empOptions(state.employees.filter(isActive)) },
      { key: 'type', label: 'Leave type', type: 'select', options: (c.leaveTypes || []).map((t) => ({ value: t.code, label: `${t.name}${t.paid ? '' : ' (unpaid)'}` })) },
      { key: 'from', label: 'From', type: 'date', default: todayIso() },
      { key: 'to', label: 'To', type: 'date', default: todayIso() },
      { key: 'halfDay', label: 'Half day', type: 'checkbox' },
      { key: 'reason', label: 'Reason', wide: true }
    ]);
    modal({ title: 'Record leave application', narrow: true, body: f.node, actions: [{ label: 'Submit', cls: 'btn-primary', onClick: async () => { await capi('POST', '/leaves', f.read()); toast(canEdit() ? 'Leave recorded — approve it from the list.' : 'Leave request sent for approval.'); render(); } }] });
  };

  const balEmp = h('select', {}, empOptions(state.employees.filter(isActive)).map((o) => h('option', { value: o.value }, o.label)));
  const balYear = h('input', { type: 'number', value: new Date().getFullYear(), style: 'width:90px' });
  const balWrap = h('div');
  const loadBal = async () => {
    if (!balEmp.value) return;
    try {
      const b = await capi('GET', `/employees/${balEmp.value}/leave-balance?year=${balYear.value}`);
      balWrap.replaceChildren(table([{ label: 'Leave type', key: 'name' }, { label: 'Opening', num: true, key: 'opening' }, { label: 'Credited', num: true, key: 'quota' }, { label: 'Used', num: true, key: 'used' }, { label: 'Balance', num: true, render: (x) => (x.balance === null ? '—' : h('strong', {}, x.balance)) }], b));
    } catch (e) { fail(e); }
  };
  balEmp.onchange = loadBal; balYear.onchange = loadBal;
  loadBal();

  const sel = h('select', { onchange: (e) => { filter = e.target.value; draw(); } }, ['pending', 'approved', 'rejected', 'cancelled', 'all'].map((s) => h('option', { value: s }, s[0].toUpperCase() + s.slice(1))));
  return h('div', {}, pageHead('Leave Management', `${leaves.filter((l) => l.status === 'pending').length} pending`, sel, h('button', { class: 'btn-primary', onclick: apply }, '+ Record leave')),
    h('div', { class: 'card' }, listWrap),
    h('div', { class: 'card' }, h('h2', {}, 'Leave balance'), h('div', { class: 'toolbar', style: 'margin-bottom:10px' }, balEmp, balYear), balWrap));
};

// ------------------------------------------------------------------ helpdesk
const TICKET_STATUS = ['open', 'in_progress', 'resolved', 'closed'];
PAGES.helpdesk = async () => {
  const tickets = (await capi('GET', '/tickets')).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  let filter = 'active';
  const listWrap = h('div');
  const prio = { high: 'red', medium: 'amber', low: '' };
  const draw = () => listWrap.replaceChildren(table([
    { label: 'Subject', render: (t) => h('strong', {}, t.subject) },
    { label: 'Employee', render: (t) => (t.employeeId ? empName(t.employeeId) : '—') },
    { label: 'Category', key: 'category' },
    { label: 'Priority', render: (t) => h('span', { class: `pill ${prio[t.priority] || ''}` }, t.priority) },
    { label: 'Status', render: (t) => pill(t.status) },
    { label: 'Replies', num: true, render: (t) => (t.comments || []).length },
    { label: 'Updated', render: (t) => dmy(t.updatedAt.slice(0, 10)) }
  ], tickets.filter((t) => filter === 'all' || (filter === 'active' ? ['open', 'in_progress'].includes(t.status) : t.status === filter)), { onRow: openTicket, empty: 'No tickets.' }));
  draw();

  function newTicket() {
    const f = form([
      { key: 'employeeId', label: 'Raised by', type: 'select', options: empOptions(state.employees, '— (HR / general)') },
      { key: 'category', label: 'Category', type: 'select', options: ['Payroll', 'PF / UAN', 'ESI', 'Tax / Form 130 (Form 16)', 'Leave & attendance', 'Reimbursement', 'Letters / documents', 'IT / assets', 'Grievance', 'Other'].map((x) => ({ value: x, label: x })) },
      { key: 'priority', label: 'Priority', type: 'select', default: 'medium', options: ['low', 'medium', 'high'].map((x) => ({ value: x, label: x })) },
      { key: 'subject', label: 'Subject', required: true, wide: true },
      { key: 'description', label: 'Details', type: 'textarea', wide: true, rows: 4 }
    ]);
    modal({ title: 'New helpdesk ticket', body: f.node, actions: [{ label: 'Create ticket', cls: 'btn-primary', onClick: async () => { await capi('POST', '/tickets', f.read()); toast('Ticket created.'); render(); } }] });
  }

  function openTicket(t) {
    const status = h('select', { disabled: !canEdit() }, TICKET_STATUS.map((s) => h('option', { value: s }, s.replace('_', ' '))));
    status.value = t.status;
    const reply = h('textarea', { rows: 3, placeholder: 'Write a reply / resolution note…' });
    modal({
      title: t.subject,
      body: h('div', {},
        h('p', { class: 'muted' }, `${t.category} · ${t.employeeId ? empName(t.employeeId) : 'General'} · raised ${dmy(t.createdAt.slice(0, 10))}${t.createdBy ? ` by ${t.createdBy}` : ''}`),
        t.description ? h('p', { style: 'white-space:pre-wrap' }, t.description) : null,
        h('div', { class: 'thread' }, (t.comments || []).map((cm) => h('div', {}, h('div', { class: 'meta' }, `${cm.by} · ${new Date(cm.at).toLocaleString('en-IN')}`), h('p', {}, cm.text)))),
        h('div', { class: 'field' }, h('label', {}, 'Status'), status),
        h('div', { class: 'field', style: 'margin-top:10px' }, h('label', {}, 'Reply'), reply)),
      left: canEdit() ? [{ label: 'Delete', cls: 'btn-danger', onClick: async () => { await capi('DELETE', `/tickets/${t.id}`); render(); } }] : [],
      actions: [{ label: 'Save', cls: 'btn-primary', onClick: async () => {
        if (reply.value.trim()) await capi('POST', `/tickets/${t.id}/comments`, { text: reply.value });
        if (canEdit() && status.value !== t.status) await capi('PUT', `/tickets/${t.id}`, { status: status.value });
        toast('Ticket updated.'); render();
      } }]
    });
  }

  const sel = h('select', { onchange: (e) => { filter = e.target.value; draw(); } }, [['active', 'Open & in progress'], ['resolved', 'Resolved'], ['closed', 'Closed'], ['all', 'All']].map(([v, l]) => h('option', { value: v }, l)));
  return h('div', {}, pageHead('HR Helpdesk', 'Employee queries on salary, PF, tax, leave and more.', sel, h('button', { class: 'btn-primary', onclick: newTicket }, '+ New ticket')), h('div', { class: 'card' }, listWrap));
};

// ------------------------------------------------------------------ notices & holidays
PAGES.notices = async () => {
  const [anns, hols] = await Promise.all([capi('GET', '/announcements'), capi('GET', '/holidays')]);
  anns.sort((a, b) => (b.pinned - a.pinned) || b.createdAt.localeCompare(a.createdAt));
  hols.sort((a, b) => a.date.localeCompare(b.date));
  const editAnn = (a) => {
    const f = form([{ key: 'title', label: 'Title', required: true, wide: true }, { key: 'body', label: 'Message', type: 'textarea', wide: true, rows: 5 }, { key: 'pinned', label: 'Pin to top', type: 'checkbox' }], a || {});
    modal({ title: a ? (canEdit() ? 'Edit announcement' : a.title) : 'New announcement', body: f.node, readOnly: !canEdit(),
      left: a ? [{ label: 'Delete', cls: 'btn-danger', onClick: async () => { await capi('DELETE', `/announcements/${a.id}`); render(); } }] : [],
      actions: [{ label: 'Publish', cls: 'btn-primary', onClick: async () => { if (a) await capi('PUT', `/announcements/${a.id}`, f.read()); else await capi('POST', '/announcements', f.read()); render(); } }] });
  };
  const addHol = () => {
    const f = form([{ key: 'date', label: 'Date', type: 'date', required: true }, { key: 'name', label: 'Holiday', required: true }, { key: 'optional', label: 'Optional / restricted holiday', type: 'checkbox' }]);
    modal({ title: 'Add holiday', narrow: true, body: f.node, actions: [{ label: 'Add', cls: 'btn-primary', onClick: async () => { await capi('POST', '/holidays', f.read()); render(); } }] });
  };
  const addNational = async () => {
    const y = prompt('Add national holidays for which year?', String(new Date().getFullYear()));
    if (!/^\d{4}$/.test(y || '')) return;
    const list = [[`${y}-01-26`, 'Republic Day'], [`${y}-05-01`, 'Labour Day / Maharashtra Day'], [`${y}-08-15`, 'Independence Day'], [`${y}-10-02`, 'Gandhi Jayanti']];
    for (const [date, name] of list) if (!hols.some((x) => x.date === date)) await capi('POST', '/holidays', { date, name });
    toast('National holidays added. Add festival holidays for your state as needed.'); render();
  };
  return h('div', {}, pageHead('Notices & Holidays', ''),
    h('div', { class: 'grid two' },
      h('div', { class: 'card' }, h('div', { class: 'page-head' }, h('h2', {}, 'Announcements'), canEdit() && h('button', { class: 'btn-primary btn-sm', onclick: () => editAnn() }, '+ New')),
        anns.length ? anns.map((a) => h('div', { class: 'thread', style: 'cursor:pointer', onclick: () => editAnn(a) },
          h('div', { class: 'meta' }, a.pinned ? '📌 Pinned · ' : '', dmy(a.createdAt.slice(0, 10))), h('strong', {}, a.title), h('p', {}, a.body))) : h('div', { class: 'empty' }, 'No announcements.')),
      h('div', { class: 'card' }, h('div', { class: 'page-head' }, h('h2', {}, 'Holiday calendar'), canEdit() && h('div', { class: 'toolbar' }, h('button', { class: 'btn-sm', onclick: addNational }, '+ National holidays'), h('button', { class: 'btn-primary btn-sm', onclick: addHol }, '+ Holiday'))),
        table([{ label: 'Date', render: (x) => dmy(x.date) }, { label: 'Day', render: (x) => new Date(`${x.date}T00:00:00`).toLocaleDateString('en-IN', { weekday: 'short' }) }, { label: 'Holiday', render: (x) => [x.name, x.optional ? ' (optional)' : ''] },
          { label: '', render: (x) => !canEdit() ? '' : h('button', { class: 'btn-sm btn-danger', onclick: async () => { await capi('DELETE', `/holidays/${x.id}`); render(); } }, 'Remove') }], hols, { empty: 'No holidays added.' }))));
};

// ------------------------------------------------------------------ letters & F&F
PAGES.letters = async () => {
  const c = company();
  const types = state.meta.letterTypes;
  const empSel = h('select', {}, empOptions().map((o) => h('option', { value: o.value }, o.label)));
  const typeSel = h('select', {}, types.map((t) => h('option', { value: t.key }, t.title)));
  const gen = h('div', { class: 'card' }, h('h2', {}, 'Generate a letter'),
    h('div', { class: 'toolbar' }, empSel, typeSel, h('button', { class: 'btn-primary', onclick: () => { if (!empSel.value) return toast('Add an employee first.', true); window.open(curl(`/letters/${typeSel.value}/${empSel.value}.pdf`), '_blank'); } }, 'Open PDF')),
    h('p', { class: 'help' }, 'Offer and appointment letters include a salary-structure annexure. Experience and relieving letters use the exit date on the employee record.'));

  // Template editor
  const tplType = h('select', {}, types.map((t) => h('option', { value: t.key }, t.title)));
  const tplTitle = h('input', { style: 'width:100%' });
  const tplBody = h('textarea', { rows: 16, style: 'font-family:ui-monospace,monospace;font-size:12.5px' });
  const loadTpl = () => {
    const t = (c.letterTemplates || {})[tplType.value] || state.meta.defaultTemplates[tplType.value];
    tplTitle.value = t.title; tplBody.value = t.body;
  };
  tplType.onchange = loadTpl; loadTpl();
  const saveTpl = async (reset) => {
    const lt = { ...(c.letterTemplates || {}) };
    if (reset) delete lt[tplType.value]; else lt[tplType.value] = { title: tplTitle.value, body: tplBody.value };
    try { await api('PUT', `/api/companies/${c.id}`, { letterTemplates: lt }); await loadCompanies(); toast(reset ? 'Template reset to default.' : 'Template saved.'); render(); } catch (e) { fail(e); }
  };
  const tpl = h('div', { class: 'card' }, h('h2', {}, 'Letter templates'),
    h('div', { class: 'toolbar', style: 'margin-bottom:10px' }, tplType, h('button', { class: 'btn-primary btn-sm', onclick: () => saveTpl(false) }, 'Save template'), h('button', { class: 'btn-sm', onclick: () => saveTpl(true) }, 'Reset to default')),
    h('div', { class: 'field' }, h('label', {}, 'Title'), tplTitle), h('div', { class: 'field', style: 'margin-top:8px' }, h('label', {}, 'Body'), tplBody),
    h('p', { class: 'help' }, 'Placeholders: ', ['name', 'code', 'designation', 'department', 'doj', 'exitDate', 'address', 'monthlyGross', 'ctcAnnual', 'ctcWords', 'companyName', 'companyAddress', 'today', 'signatory', 'signatoryTitle'].map((p) => [h('code', {}, `{{${p}}}`), ' '])));

  // F&F
  const fnfForm = form([
    { key: 'employeeId', label: 'Employee', type: 'select', options: empOptions() },
    { key: 'lastWorkingDay', label: 'Last working day', type: 'date', help: 'Blank = exit date on record' },
    { key: 'elBalance', label: 'EL balance to encash', type: 'number', blankAs: '', help: 'Blank = current EL balance' },
    { key: 'noticeShortfallDays', label: 'Notice shortfall (days)', type: 'number' },
    { key: 'otherPayable', label: 'Other payable (₹)', type: 'number', help: 'Salary for final month, bonus, etc.' },
    { key: 'otherRecoverable', label: 'Other recoverable (₹)', type: 'number' }
  ]);
  const fnfOut = h('div');
  const fnfQuery = () => { const v = fnfForm.read(); const { employeeId, ...rest } = v; return [employeeId, new URLSearchParams(Object.entries(rest).filter(([, x]) => x !== '' && x !== 0).map(([k, x]) => [k, String(x)])).toString()]; };
  const calc = async () => {
    const [eid, qs] = fnfQuery();
    if (!eid) return toast('Choose an employee.', true);
    try {
      const f = await capi('GET', `/fnf/${eid}?${qs}`);
      fnfOut.replaceChildren(h('div', { class: 'kv', style: 'margin-top:14px;max-width:520px' },
        [[`Service`, `${f.serviceYears} yrs (${f.serviceDays} days)`], [`Gratuity (${f.gratuityEligible ? `${f.gratuityYears} yrs` : 'not eligible'})`, inr(f.gratuity)], [`Leave encashment (${f.elBalance} days)`, inr(f.leaveEncashment)],
          ['Other payable', inr(f.otherPayable)], ['Notice recovery', `− ${inr(f.noticeRecovery)}`], ['Loan outstanding', `− ${inr(f.loanOutstanding)}`], ['Other recoverable', `− ${inr(f.otherRecoverable)}`]]
          .flatMap(([k, v]) => [h('div', {}, k), h('div', {}, v)]),
        h('div', { class: 'total' }, 'Net settlement'), h('div', { class: 'total' }, inr(f.netSettlement))),
      h('div', { style: 'margin-top:12px' }, h('a', { class: 'btn btn-primary', target: '_blank', href: curl(`/fnf/${eid}.pdf?${qs}`) }, 'Open F&F statement PDF')));
    } catch (e) { fail(e); }
  };
  const fnf = h('div', { class: 'card' }, h('h2', {}, 'Full & Final settlement'), fnfForm.node, h('div', { style: 'margin-top:12px' }, h('button', { class: 'btn-primary', onclick: calc }, 'Calculate')), fnfOut,
    h('p', { class: 'help' }, 'Gratuity = 15/26 × last Basic+DA × completed years (≥ 6 months rounds up), payable after ~5 years, capped at ₹20 lakh. Leave encashment = EL days × (Basic+DA)/26.'));

  return h('div', {}, pageHead('Letters & Full and Final', c.name), gen, fnf, canEdit() && tpl);
};

// ------------------------------------------------------------------ boot
// ------------------------------------------------------------------ statutory limits
const canSalary = () => !!(state.user && state.user.canEditSalary);

PAGES.limits = async () => {
  const data = await api('GET', '/api/statutory');
  const fields = data.fields;
  let rows = JSON.parse(JSON.stringify(data.rows)).sort((a, b) => b.from.localeCompare(a.from));
  const wrap = h('div');
  const editable = isMaster();
  const draw = () => wrap.replaceChildren(h('div', { class: 'table-wrap' }, h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Applies from (wage month)'), fields.map((f) => h('th', { class: 'num', style: 'min-width:90px' }, f.label)), h('th', {}, 'Note / notification'), editable ? h('th', {}) : null)),
    h('tbody', {}, rows.map((r, i) => h('tr', {},
      h('td', {}, editable ? h('input', { type: 'month', value: r.from, oninput: (e) => { r.from = e.target.value; } }) : monthLabel(r.from)),
      fields.map((f) => h('td', { class: 'num' }, editable ? h('input', { type: 'number', step: 'any', value: r[f.key], style: 'width:90px', oninput: (e) => { r[f.key] = e.target.value; } }) : num(r[f.key]))),
      h('td', {}, editable ? h('input', { value: r.note || '', style: 'min-width:220px', oninput: (e) => { r.note = e.target.value; } }) : (r.note || '')),
      editable ? h('td', {}, rows.length > 1 ? h('button', { class: 'btn-sm btn-danger', onclick: () => { rows.splice(i, 1); draw(); } }, 'Remove') : null) : null))))));
  draw();
  const addRow = () => {
    const latest = rows[0] || data.defaults[data.defaults.length - 1];
    const d = new Date(); const next = `${d.getFullYear()}-${String(d.getMonth() + 2 > 12 ? 1 : d.getMonth() + 2).padStart(2, '0')}`;
    rows.unshift({ ...latest, from: d.getMonth() === 11 ? `${d.getFullYear() + 1}-01` : next, note: '' });
    draw();
  };
  const save = async () => { try { await api('PUT', '/api/statutory', { rows }); toast('Statutory limits saved. Draft payrolls use them when reopened.'); render(); } catch (e) { fail(e); } };
  return h('div', {},
    pageHead('Statutory Limits', 'PF / ESI ceilings and rates, by wage month',
      editable && h('button', { onclick: addRow }, '+ New limits from a month'),
      editable && data.customised && h('button', { onclick: () => confirmBox('Go back to the built-in limits? Your edits to this table will be lost.', async () => { await api('DELETE', '/api/statutory'); render(); }, 'Reset') }, 'Reset to built-in'),
      editable && h('button', { class: 'btn-primary', onclick: save }, 'Save')),
    h('div', { class: 'info' }, 'When the government changes a limit, add a row from the wage month it applies to — earlier months keep the old figures, so past payrolls and arrears stay correct. ',
      'The EPF wage ceiling became ₹25,000 by notification S.O. 5109(E) dated 17-Sep-2026; it is set here from wage month October 2026. Change the month if your PF consultant advises otherwise.'),
    !editable && h('p', { class: 'help' }, 'Only the master login can change these.'),
    h('div', { class: 'card' }, wrap));
};

// ------------------------------------------------------------------ salary setup & revisions
// Salary structure table: earnings → gross; employer PF/ESI (part of CTC) → CTC;
// employee PF/ESI deducted → take-home. `calc` = options when only components are known.
function salaryBreakup(result, { calc } = {}) {
  if (!result) return h('div');
  if (result.errors && result.errors.length) return h('div', { class: 'notice' }, result.errors.join(' '));
  if (!result.employer || !result.employee) result = window.SalaryCalc.describe(result.salary || {}, calc || {});
  const tr = (label, m, opts = {}) => h('tr', { class: opts.cls || '' },
    h('td', { style: opts.indent ? 'padding-left:22px' : '' }, opts.bold ? h('strong', {}, label) : label),
    h('td', { class: 'num' }, opts.bold ? h('strong', {}, num(m)) : num(m)),
    h('td', { class: 'num' }, opts.bold ? h('strong', {}, num(m * 12)) : num(m * 12)));
  const head = (label) => h('tr', {}, h('td', { colspan: 3, style: 'background:#f6f7f9;font-weight:600;color:var(--muted);font-size:12px' }, label));
  const comps = state.meta.fixedComponents.filter((c) => result.salary[c.key]);
  const er = result.employer, ee = result.employee;
  const ctcMonthly = result.gross + er.total;
  return h('div', { class: 'table-wrap' }, h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Component'), h('th', { class: 'num' }, 'Monthly'), h('th', { class: 'num' }, 'Annual'))),
    h('tbody', {},
      head('Earnings'),
      comps.map((c) => tr(c.label, result.salary[c.key], { indent: true })),
      tr('Gross salary', result.gross, { bold: true }),
      head('Employer contributions (part of CTC, not paid in hand)'),
      tr('PF — employer share (12%)', er.pf, { indent: true }),
      er.esi ? tr('ESI — employer share', er.esi, { indent: true }) : null,
      er.gratuity ? tr('Gratuity provision (4.81%)', er.gratuity, { indent: true }) : null,
      tr('Cost to company (CTC)', ctcMonthly, { bold: true }),
      head('Deducted from salary'),
      tr('PF — employee share (12%)', ee.pf, { indent: true }),
      ee.esi ? tr('ESI — employee share (0.75%)', ee.esi, { indent: true }) : null,
      ee.gratuity ? tr('Gratuity (monthly, recovered)', ee.gratuity, { indent: true }) : null,
      tr('Take-home before PT / TDS', result.netMonthly, { bold: true }))));
}
const empCalc = (emp, extra = {}) => ({ pfCeiling: 25000, pfApplicable: emp.pfApplicable !== false, esiApplicable: emp.esiApplicable !== false, pfOnActual: !!emp.pfOnActual, ...extra });

// The editor used both for a new employee and for a revision.
function salaryEditor({ template, opts, start = {}, withDate }) {
  const comps = state.meta.fixedComponents;
  const formulas = { ...template, ...(start.formulas || {}) };
  const base = form([
    ...(withDate ? [{ key: 'effectiveFrom', label: 'Effective from', type: 'date', required: true, help: 'The date the new salary applies from. An earlier date creates arrears automatically in the next payroll.' }] : []),
    { key: 'mode', label: 'How to set it', type: 'select', options: [{ value: 'formula', label: 'Total amount + formulas' }, { value: 'manual', label: 'Enter each component' }] },
    { key: 'totalType', label: 'Total is', type: 'select', options: [{ value: 'gross', label: 'Monthly gross salary' }, { value: 'ctc', label: 'Annual CTC' }] },
    { key: 'total', label: 'Total amount (₹)', type: 'number' },
    { key: 'roundComponents', label: 'Round Basic, HRA etc.', type: 'select', options: window.SalaryCalc.ROUNDING_OPTIONS.components },
    { key: 'roundBalance', label: 'Round the balance (Special Allowance)', type: 'select', options: window.SalaryCalc.ROUNDING_OPTIONS.balance },
    ...(withDate ? [{ key: 'note', label: 'Reason / note', placeholder: 'e.g. Annual increment 2027', wide: true }] : [])
  ], {
    mode: 'formula',
    // CTC-based formulas: start with "Annual CTC" as the total.
    totalType: Object.values(formulas).some(window.SalaryCalc.usesCtc) ? 'ctc' : 'gross',
    ...start,
    roundComponents: ((start.rounding || opts.rounding) || {}).components || 'nearest',
    roundBalance: window.SalaryCalc.balanceCode(((start.rounding || opts.rounding) || {}).balance)
  });
  const fInputs = {}, mInputs = {};
  const preview = h('div');
  const formulaGrid = h('div', { class: 'form-grid' }, comps.map((c) => {
    fInputs[c.key] = h('input', { value: formulas[c.key] || '0', oninput: () => update() });
    return h('div', { class: 'field' }, h('label', {}, c.label), fInputs[c.key]);
  }));
  const manualGrid = h('div', { class: 'form-grid' }, comps.map((c) => {
    mInputs[c.key] = h('input', { type: 'number', value: (start.salary || {})[c.key] || '', oninput: () => update() });
    return h('div', { class: 'field' }, h('label', {}, `${c.label} (monthly)`), mInputs[c.key]);
  }));
  const fHelp = h('p', { class: 'help' }, 'Formulas: 50% of CTC is written CTC * 50% (CTC = monthly CTC, annual ÷ 12 — works whether you enter annual CTC or monthly gross). Also GROSS, ACTC (annual CTC), any component above (BASIC, DA, HRA…), MIN(), MAX(), ROUND(), ROUNDUP(), ROUNDDOWN(). BALANCE = whatever is left of the total. Defaults come from Company Settings → Salary formulas.');
  const field = (k) => base.inputs.find((x) => x.s.key === k).input;
  const read = () => {
    const v = base.read();
    const out = { ...v, formulas: {}, salary: {}, rounding: window.SalaryCalc.cleanRounding({ components: v.roundComponents, balance: v.roundBalance }) };
    delete out.roundComponents; delete out.roundBalance;
    for (const c of comps) { out.formulas[c.key] = fInputs[c.key].value; out.salary[c.key] = Number(mInputs[c.key].value) || 0; }
    return out;
  };
  const compute = () => {
    const v = read();
    if (v.mode === 'manual') return window.SalaryCalc.compute({ total: Object.values(v.salary).reduce((a, b) => a + b, 0), formulas: Object.fromEntries(comps.map((c) => [c.key, String(v.salary[c.key])])), opts });
    if (!Number(v.total)) return null;
    return window.SalaryCalc.compute({ total: v.total, totalType: v.totalType, formulas: v.formulas, opts: { ...opts, rounding: v.rounding } });
  };
  function update() {
    const manual = field('mode').value === 'manual';
    formulaWrap.hidden = manual; manualGrid.hidden = !manual;
    for (const k of ['totalType', 'total', 'roundComponents', 'roundBalance']) field(k).closest('.field').hidden = manual;
    preview.replaceChildren(salaryBreakup(compute()));
  }
  const formulaWrap = h('div', {}, h('h3', {}, 'Formulas'), fHelp, formulaGrid);
  ['mode', 'totalType', 'total', 'roundComponents', 'roundBalance'].forEach((k) => { field(k).addEventListener('input', update); field(k).addEventListener('change', update); });
  const node = h('div', {}, base.node, formulaWrap, manualGrid, h('h3', {}, 'Resulting structure'), preview);
  setTimeout(update);
  return { node, read, compute };
}

async function salaryModal(emp, onChange) {
  const d = await capi('GET', `/employees/${emp.id}/salary`);
  const latest = d.revisions[0];
  const history = table([
    { label: 'Effective from', render: (r) => (r.effectiveFrom ? dmy(r.effectiveFrom) : '—') },
    { label: 'Monthly gross', num: true, render: (r) => num(r.gross) },
    { label: 'Annual CTC', num: true, render: (r) => (r.ctcAnnual ? num(r.ctcAnnual) : '—') },
    { label: 'How', render: (r) => (r.mode === 'manual' ? 'Components' : `${r.totalType === 'ctc' ? 'CTC' : 'Gross'} + formulas`) },
    { label: 'Note', key: 'note' },
    { label: 'By', render: (r) => [r.by || '', r.at ? h('div', { class: 'help' }, dmy(r.at.slice(0, 10))) : null] },
    { label: '', render: (r) => (d.canEdit && r.id !== 'legacy' && d.revisions.length > 1 ? h('button', { class: 'btn-sm btn-danger', onclick: (e) => { e.stopPropagation(); confirmBox(`Delete the salary w.e.f. ${dmy(r.effectiveFrom)}? Draft payrolls will be recalculated.`, async () => { await capi('DELETE', `/employees/${emp.id}/salary-revisions/${r.id}`); toast('Deleted.'); onChange && onChange(); }); } }, 'Delete') : '') }
  ], d.revisions, { onRow: (r) => modal({ title: `Salary w.e.f. ${dmy(r.effectiveFrom)}`, narrow: true, body: salaryBreakup({ salary: r.salary }, { calc: d.opts }) }), empty: 'No salary set yet.' });
  const current = h('div', {}, h('h3', {}, 'Current structure'), salaryBreakup({ salary: d.current }, { calc: d.opts }));
  if (!d.canEdit) {
    modal({ title: `Salary — ${emp.name}`, body: h('div', {}, h('div', { class: 'readonly-note' }, 'View only — only logins with salary rights (set by the master in Users & Logins) can change salaries.'), current, h('h3', {}, 'History'), history) });
    return;
  }
  const nextMonth = (() => { const t = new Date(); return new Date(Date.UTC(t.getFullYear(), t.getMonth() + 1, 1)).toISOString().slice(0, 10); })();
  const ed = salaryEditor({
    template: d.template, opts: d.opts, withDate: true,
    start: { effectiveFrom: latest ? nextMonth : emp.doj, mode: latest && latest.mode === 'manual' ? 'manual' : 'formula', ...(latest && latest.totalType ? { totalType: latest.totalType } : {}), total: latest ? latest.total : '', formulas: (latest && latest.formulas) || {}, rounding: latest && latest.rounding, salary: d.current }
  });
  modal({
    title: `Salary — ${emp.name} (${emp.code})`,
    body: h('div', { class: 'grid two' },
      h('div', {}, h('h3', {}, latest ? 'Revise salary' : 'Set salary'), ed.node),
      h('div', {}, current, h('h3', {}, 'History'), history)),
    actions: [{ label: 'Save salary', cls: 'btn-primary', onClick: async () => {
      const r = ed.compute();
      if (r && r.errors.length) throw new Error(r.errors.join(' '));
      await capi('POST', `/employees/${emp.id}/salary-revisions`, ed.read());
      toast('Salary saved.'); onChange && onChange();
    } }]
  });
}

// ------------------------------------------------------------------ joining / exit documents
async function docsModal(emp, packKey, preselect) {
  const d = await capi('GET', `/employees/${emp.id}/documents`);
  let pack = packKey || (emp.exitDate ? 'exit' : 'joining');
  const box = h('div');
  const draw = () => {
    const p = d.packs[pack];
    const docBoxes = p.docs.map((doc) => {
      const checked = pack !== 'custom' || (preselect || []).includes(doc.key);
      const cb = h('input', { type: 'checkbox', checked, value: doc.key, onchange: () => { fnfBox.hidden = !docBoxes.some((x) => x.cb.checked && x.cb.value === 'fnf'); } });
      const href = doc.key === 'fnf' ? curl(`/fnf/${emp.id}.pdf`) : doc.key === 'salary_structure' ? curl(`/employees/${emp.id}/salary-structure.pdf`)
        : doc.upload ? curl(`/employees/${emp.id}/files/${doc.docId}`) : curl(`/letters/${doc.key}/${emp.id}.pdf`);
      return { cb, node: h('label', { style: 'display:flex;gap:8px;align-items:center;color:var(--text);margin-bottom:6px' }, cb, doc.title, h('a', { href, target: '_blank', class: 'help' }, 'preview')) };
    });
    const f = form([
      { key: 'to', label: pack === 'custom' ? 'To (employee or anyone else)' : 'Employee email', type: 'email' },
      { key: 'cc', label: 'CC (comma separated)', help: 'Default CC comes from Company Settings → Documents & email.' },
      { key: 'whatsapp', label: 'WhatsApp number', help: '10-digit mobile' },
      { key: 'subject', label: 'Email subject', wide: true },
      { key: 'message', label: 'Message', type: 'textarea', rows: 7, wide: true }
    ], { to: d.to, cc: d.cc, whatsapp: d.whatsapp, subject: d.subjects[pack], message: d.messages[pack] });
    const fnf = form([
      { key: 'lastWorkingDay', label: 'Last working day', type: 'date' },
      { key: 'noticeShortfallDays', label: 'Notice shortfall (days)', type: 'number' },
      { key: 'otherPayable', label: 'Other payable (₹)', type: 'number', help: 'Salary for the last month, bonus, etc.' },
      { key: 'otherRecoverable', label: 'Other recoverable (₹)', type: 'number' }
    ], { lastWorkingDay: emp.exitDate });
    const fnfBox = h('fieldset', { hidden: !docBoxes.some((x) => x.cb.checked && x.cb.value === 'fnf') }, h('legend', {}, 'Full & final figures'), fnf.node);
    box.replaceChildren(...[
      pack === 'exit' && !emp.exitDate ? h('div', { class: 'notice' }, 'Set the exit / last working date on the employee first.') : null,
      h('fieldset', {}, h('legend', {}, 'Documents'), docBoxes.map((x) => x.node)),
      fnfBox,
      h('fieldset', {}, h('legend', {}, 'Send to'), f.node,
        h('p', { class: 'help' }, d.emailConfigured
          ? 'The email is sent from the app with the PDFs attached and the CC marked. WhatsApp opens with the message and a secure download link — press Send there.'
          : 'Email sending is not set up yet, so your email app will open with To, CC, subject and a secure download link filled in (attach nothing — the link has the PDFs). WhatsApp opens with the message and link — press Send there.')),
      d.log.length ? h('fieldset', {}, h('legend', {}, 'Sent earlier'), h('ul', { class: 'help' }, d.log.slice(0, 8).map((l) => h('li', {}, `${dmy(l.at.slice(0, 10))} — ${l.docs.join(', ')} — ${l.emailSent ? `emailed to ${l.to}${l.cc ? ` (cc ${l.cc})` : ''}` : 'link created'}${l.whatsapp ? ' · WhatsApp' : ''} · by ${l.by}`)))) : null].filter(Boolean));
    box.read = () => ({ pack, docs: docBoxes.filter((x) => x.cb.checked).map((x) => x.cb.value), ...f.read(), fnf: fnf.read() });
  };
  const packSel = h('select', { onchange: (e) => { pack = e.target.value; draw(); } }, Object.entries(d.packs).map(([k, p]) => h('option', { value: k }, p.title)));
  packSel.value = pack;
  draw();
  modal({
    title: `Send documents — ${emp.name}`,
    body: h('div', {}, h('div', { class: 'field', style: 'max-width:260px' }, h('label', {}, 'Which documents'), packSel), box),
    actions: [{ label: 'Send', cls: 'btn-primary', onClick: async () => {
      const r = await capi('POST', `/employees/${emp.id}/documents/send`, box.read());
      const copy = h('button', { class: 'btn-sm', onclick: async () => { try { await navigator.clipboard.writeText(r.link); toast('Link copied.'); } catch (e) { toast('Copy the link from the box.'); } } }, 'Copy link');
      modal({
        title: 'Documents ready', narrow: true,
        body: h('div', {},
          r.emailSent ? h('div', { class: 'info' }, '✓ Email sent with the documents attached.') : null,
          r.emailError ? h('div', { class: 'notice' }, `Email could not be sent: ${r.emailError}`) : null,
          h('p', {}, 'Secure download link (valid 30 days):'), h('input', { value: r.link, readonly: true, style: 'width:100%' }), h('div', { style: 'margin-top:6px' }, copy),
          h('div', { class: 'toolbar', style: 'margin-top:14px' },
            r.waUrl ? h('a', { class: 'btn btn-primary', href: r.waUrl, target: '_blank', rel: 'noopener' }, 'Open WhatsApp') : null,
            r.mailtoUrl ? h('a', { class: 'btn', href: r.mailtoUrl }, 'Open in my email app') : null))
      });
    } }]
  });
}

// ------------------------------------------------------------------ documents on file (Aadhaar, PAN, photo…)
const STAGE_LABEL = { joining: 'Joining', exit: 'Exit', other: 'Other' };
const kb = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

// Phone photos can be large: shrink images over 1.5 MB, keep PDFs as they are.
async function fileToDataUrl(file) {
  const asDataUrl = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(new Error('Could not read the file.')); r.readAsDataURL(blob); });
  if (!/^image\/(jpeg|png|webp)$/.test(file.type) || file.size < 1.5 * 1048576) return asDataUrl(file);
  const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('That image could not be opened.')); i.src = URL.createObjectURL(file); });
  const scale = Math.min(1, 2400 / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement('canvas');
  c.width = Math.round(img.naturalWidth * scale); c.height = Math.round(img.naturalHeight * scale);
  const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height); ctx.drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.88);
}

async function filesModal(emp) {
  const types = state.meta.fileTypes;
  const listWrap = h('div');
  const fileUrl = (d, dl) => curl(`/employees/${emp.id}/files/${d.id}${dl ? '?download=1' : ''}`);
  const draw = async () => {
    const list = await capi('GET', `/employees/${emp.id}/files`);
    const groups = ['joining', 'exit', 'other'].map((st) => [st, list.filter((d) => d.stage === st)]).filter(([, l]) => l.length);
    listWrap.replaceChildren(...(groups.length ? groups.map(([st, l]) => h('div', { style: 'margin-bottom:14px' },
      h('h3', {}, `${STAGE_LABEL[st]} documents (${l.length})`),
      h('div', { class: 'table-wrap' }, h('table', {}, h('tbody', {}, l.map((d) => h('tr', {},
        h('td', { style: 'width:56px' }, /^image\//.test(d.mime) ? h('img', { src: fileUrl(d), loading: 'lazy', style: 'width:44px;height:44px;object-fit:cover;border-radius:6px;border:1px solid var(--border)' }) : h('span', { class: 'pill' }, 'PDF')),
        h('td', {}, h('strong', {}, d.label), d.note && d.note !== d.label ? h('div', { class: 'help' }, d.note) : null),
        h('td', { class: 'help' }, `${kb(d.size)} · ${dmy(d.at.slice(0, 10))} · ${d.by}`),
        h('td', { style: 'white-space:nowrap;text-align:right' },
          h('a', { class: 'btn btn-sm', href: fileUrl(d), target: '_blank' }, 'View'), ' ',
          h('a', { class: 'btn btn-sm', href: fileUrl(d, true) }, 'Download'), ' ',
          canEdit() ? h('button', { class: 'btn-sm btn-danger', onclick: () => confirmBox(`Delete ${d.label}?`, async () => { await capi('DELETE', `/employees/${emp.id}/files/${d.id}`); toast('Deleted.'); draw(); }) }, 'Delete') : null)))))),
      h('a', { class: 'btn btn-sm', style: 'margin-top:6px', href: curl(`/employees/${emp.id}/files.zip?stage=${st}`) }, `⬇ All ${STAGE_LABEL[st].toLowerCase()} documents (ZIP)`)))
      : [h('div', { class: 'empty' }, 'No documents on file yet.')]));
  };

  let upload = null;
  if (canEdit()) {
    const typeSel = h('select', {}, types.map((t) => h('option', { value: t.key }, `${t.label} — ${STAGE_LABEL[t.stage]}`)));
    const stageSel = h('select', {}, Object.entries(STAGE_LABEL).map(([k, v]) => h('option', { value: k }, v)));
    stageSel.value = types[0].stage;
    typeSel.onchange = () => { stageSel.value = (types.find((t) => t.key === typeSel.value) || {}).stage || 'other'; };
    const note = h('input', { placeholder: 'Optional — e.g. "B.Com marksheet"' });
    const fileIn = h('input', { type: 'file', accept: 'image/*,application/pdf', multiple: true });
    const status = h('span', { class: 'help' });
    const btn = h('button', { class: 'btn-primary', onclick: async () => {
      const files = [...fileIn.files];
      if (!files.length) return toast('Choose a file first.', true);
      btn.disabled = true;
      try {
        for (const [i, f] of files.entries()) {
          status.textContent = `Uploading ${i + 1} of ${files.length}…`;
          await capi('POST', `/employees/${emp.id}/files`, { type: typeSel.value, stage: stageSel.value, note: note.value, fileName: f.name, data: await fileToDataUrl(f) });
        }
        toast(files.length > 1 ? `${files.length} files uploaded.` : 'Uploaded.');
        fileIn.value = ''; note.value = ''; status.textContent = '';
        await draw();
      } catch (e) { fail(e); status.textContent = ''; } finally { btn.disabled = false; }
    } }, 'Upload');
    upload = h('fieldset', {}, h('legend', {}, 'Add a document'),
      h('div', { class: 'form-grid' },
        h('div', { class: 'field' }, h('label', {}, 'Document'), typeSel),
        h('div', { class: 'field' }, h('label', {}, 'Kept under'), stageSel),
        h('div', { class: 'field wide' }, h('label', {}, 'Note'), note),
        h('div', { class: 'field wide' }, h('label', {}, 'File (PDF or photo, up to 10 MB; on a phone you can take a photo)'), fileIn)),
      h('div', { class: 'toolbar', style: 'margin-top:8px' }, btn, status));
  }
  await draw();
  modal({
    title: `Documents on file — ${emp.name} (${emp.code})`,
    body: h('div', {}, upload, h('div', { class: 'toolbar', style: 'margin:10px 0' },
      h('a', { class: 'btn btn-sm', href: curl(`/employees/${emp.id}/files.zip`) }, '⬇ Download everything (ZIP)'),
      canEdit() ? h('button', { class: 'btn-sm', onclick: () => docsModal(emp, 'custom').catch(fail) }, '✉ Email documents…') : null), listWrap)
  });
}

// ------------------------------------------------------------------ email payslips to all employees
async function payslipEmailModal(run, onlyIds) {
  let opts = { password: null, resend: false };
  const body = h('div');
  let selected = null;
  let poll = null;
  const load = async () => {
    const q = new URLSearchParams({ ...(opts.password ? { password: opts.password } : {}), ...(opts.resend ? { resend: '1' } : {}) });
    const d = await capi('GET', `/runs/${run.id}/payslip-email?${q}`);
    opts.password = d.password;
    selected = new Set(d.rows.filter((r) => r.ready && (!onlyIds || onlyIds.includes(r.employeeId))).map((r) => r.employeeId));
    const boxes = new Map();
    const pwSel = h('select', { onchange: (e) => { opts.password = e.target.value; load().catch(fail); } }, d.passwords.map((p) => h('option', { value: p.key }, p.label)));
    pwSel.value = d.password;
    const resend = h('input', { type: 'checkbox', checked: opts.resend, onchange: (e) => { opts.resend = e.target.checked; load().catch(fail); } });
    const subject = h('input', { value: `Payslip for ${monthLabel(run.month)} — ${company().name}`, style: 'width:100%' });
    const message = h('textarea', { rows: 4, style: 'width:100%' }, `Dear {name},\n\nPlease find attached your payslip for ${monthLabel(run.month)}.`);
    const count = h('strong');
    const updateCount = () => { count.textContent = `${selected.size} employee${selected.size === 1 ? '' : 's'} will get their payslip`; };
    const progress = h('div');
    const job = d.job;
    const showJob = (j) => progress.replaceChildren(j ? h('div', { class: j.running ? 'info' : j.failed ? 'notice' : 'info' },
      j.running ? `Sending… ${j.done} of ${j.total} done (${j.sent} sent${j.failed ? `, ${j.failed} failed` : ''})` : `Finished: ${j.sent} sent${j.failed ? `, ${j.failed} failed — see the list` : ''}.`) : '');
    showJob(job);
    const sendBtn = h('button', { class: 'btn-primary', disabled: !d.finalized || !d.emailConfigured || !d.ready || (job && job.running), onclick: async () => {
      if (!selected.size) return toast('Tick at least one employee.', true);
      confirmBox(`Email payslips for ${monthLabel(run.month)} to ${selected.size} employee(s)? Each person gets only their own payslip.`, async () => {
        sendBtn.disabled = true;
        const j = await capi('POST', `/runs/${run.id}/payslip-email`, { password: opts.password, resend: opts.resend, subject: subject.value, message: message.value, employeeIds: [...selected] });
        showJob(j);
        clearInterval(poll);
        poll = setInterval(async () => {
          if (!document.body.contains(body)) return clearInterval(poll);
          const s = await capi('GET', `/runs/${run.id}/payslip-email?password=${opts.password}`);
          showJob(s.job);
          if (s.job && !s.job.running) { clearInterval(poll); load().catch(fail); }
        }, 1500);
      }, 'Send now');
    } }, '✉ Send payslips');
    body.replaceChildren(...[
      !d.finalized ? h('div', { class: 'notice' }, 'Finalize this payroll first — payslips are only emailed from a finalized payroll, so nobody gets draft figures.') : null,
      !d.emailConfigured ? h('div', { class: 'notice' }, 'Email sending is not set up on the server yet (Brevo key — see the README). Until then you can download the payslips PDF and send it yourself.') : null,
      h('div', { class: 'form-grid' },
        h('div', { class: 'field' }, h('label', {}, 'Protect each PDF with a password'), pwSel),
        h('div', { class: 'field check' }, resend, h('label', {}, 'Also re-send to people already emailed'))),
      h('div', { class: 'field wide' }, h('label', {}, 'Subject'), subject),
      h('div', { class: 'field wide' }, h('label', {}, 'Message ({name} becomes the employee\'s name)'), message),
      h('h3', {}, 'Check before sending'),
      h('p', {}, h('span', { class: 'pill approved' }, `${d.ready} ready`), ' ', d.skipped ? h('span', { class: 'pill pending' }, `${d.skipped} will be skipped`) : null, ' ', count),
      h('div', { class: 'toolbar', style: 'margin-bottom:6px' },
        h('button', { class: 'btn-sm', type: 'button', onclick: () => { for (const [id, cb] of boxes) { cb.checked = true; selected.add(id); } updateCount(); } }, 'Select all ready'),
        h('button', { class: 'btn-sm', type: 'button', onclick: () => { for (const [, cb] of boxes) cb.checked = false; selected.clear(); updateCount(); } }, 'Select none'),
        h('button', { class: 'btn-sm', type: 'button', onclick: () => { if (!selected.size) return toast('Tick at least one employee.', true); downloadPayslip(run, [...selected]); } }, '⬇ Download the ticked payslips')),
      h('div', { class: 'table-wrap', style: 'max-height:380px;overflow:auto' }, h('table', {},
        h('thead', {}, h('tr', {}, ['', 'Code', 'Name', 'Email', 'Net pay', 'Check', 'Last sent'].map((x) => h('th', {}, x)))),
        h('tbody', {}, d.rows.map((r) => h('tr', {},
          h('td', {}, r.ready ? (() => { const cb = h('input', { type: 'checkbox', checked: selected.has(r.employeeId), onchange: (e) => { if (e.target.checked) selected.add(r.employeeId); else selected.delete(r.employeeId); updateCount(); } }); boxes.set(r.employeeId, cb); return cb; })() : ''),
          h('td', {}, r.code), h('td', {}, r.name), h('td', {}, r.email || '—'), h('td', { class: 'num' }, num(r.net)),
          h('td', {}, r.ready ? h('span', { style: 'color:var(--ok, #15803d)' }, '✓ Ready') : h('span', { style: 'color:var(--danger)' }, r.reasons.join('; ')),
            r.notes.length ? h('div', { class: 'help' }, r.notes.join(' ')) : null),
          h('td', { class: 'help' }, r.last ? `${r.last.ok ? '✓' : '✗'} ${dmy(r.last.at.slice(0, 10))}` : '—'))))) ),
      progress,
      h('div', { class: 'toolbar', style: 'margin-top:12px' }, sendBtn)
    ].filter(Boolean));
    updateCount();
  };
  await load();
  modal({ title: `Email payslips — ${monthLabel(run.month)}`, body });
}

// ------------------------------------------------------------------ reimbursements
const isEmployee = () => state.user && state.user.role === 'employee';
const CLAIM_PILL = { submitted: ['pending', 'waiting for approval'], approved: ['open', 'approved — to be paid'], paid: ['approved', 'paid'], rejected: ['rejected', 'rejected'] };
const claimPill = (c) => pill(CLAIM_PILL[c.status][0], CLAIM_PILL[c.status][1]);
const SOURCE_NOTE = { learned: '✓ Recognised from earlier approved claims', rules: 'Guessed from the receipt — please check', none: 'Please fill in the details' };

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) return resolve();
    const s = document.createElement('script'); s.src = src; s.onload = resolve; s.onerror = () => reject(new Error('Could not load the text reader.'));
    document.head.appendChild(s);
  });
}

// OCR runs in the browser (free, nothing leaves the app). One worker, reused.
let ocrWorker = null;
let ocrProgress = () => {};
async function readText(blob, onProgress) {
  ocrProgress = onProgress || (() => {});
  if (!ocrWorker) {
    await loadScript('/vendor/tesseract/tesseract.min.js');
    ocrWorker = await window.Tesseract.createWorker('eng', 1, {
      workerPath: '/vendor/tesseract/worker.min.js', corePath: '/vendor/tesseract-core', langPath: '/vendor/tessdata', gzip: true,
      logger: (m) => { if (m.status === 'recognizing text') ocrProgress(m.progress); }
    });
  }
  const { data } = await ocrWorker.recognize(blob);
  return data.text || '';
}

// Shrink big photos to a sensible JPEG before upload; keep a hash of the original.
async function prepareImage(file) {
  if (!/^image\//.test(file.type)) throw new Error('Choose an image (a screenshot or photo of the bill).');
  const buf = await file.arrayBuffer();
  let hash = null;
  try { hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map((b) => b.toString(16).padStart(2, '0')).join(''); } catch (e) { /* non-HTTPS: server hashes instead */ }
  const img = await new Promise((resolve, reject) => { const i = new Image(); i.onload = () => resolve(i); i.onerror = () => reject(new Error('That image could not be opened.')); i.src = URL.createObjectURL(file); });
  const scale = Math.min(1, 1800 / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(img.naturalWidth * scale); canvas.height = Math.round(img.naturalHeight * scale);
  const ctx = canvas.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height); ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
  const blob = await (await fetch(dataUrl)).blob();
  return { dataUrl, blob, hash, previewUrl: dataUrl };
}

/** Upload → read → suggest → confirm → submit. `self` = employee's own claim. */
function claimUploader({ self, categories, employees, onDone }) {
  let prepared = null, ocrText = '';
  const status = h('div', { class: 'help', style: 'min-height:18px' });
  const preview = h('div');
  const notes = h('div');
  const catOpts = categories.map((c) => ({ value: c.key, label: c.label }));
  const fields = [
    { key: 'amount', label: 'Amount (₹)', type: 'number', required: true },
    { key: 'expenseDate', label: 'Date of expense', type: 'date', required: true },
    { key: 'merchant', label: 'Paid to (vendor)' },
    { key: 'category', label: 'Type of expense', type: 'select', options: catOpts, default: 'other' },
    { key: 'purpose', label: 'What was it for?', wide: true, placeholder: 'e.g. Cab to client office — ABC Ltd' },
    { key: 'gstin', label: 'Vendor GSTIN (if on bill)' },
    { key: 'upiRef', label: 'UPI / transaction ref' }
  ];
  const empSel = self ? null : h('select', {}, employees.map((e) => h('option', { value: e.id }, `${e.name} (${e.code})`)));
  let f = form(fields);
  const formWrap = h('div', { hidden: true }, f.node);
  const submitBtn = h('button', { class: 'btn-primary', disabled: true }, 'Submit claim');
  const fill = (values) => {
    const cur = f.read();
    f = form(fields, { ...cur, ...values });
    formWrap.replaceChildren(f.node);
  };

  const fileInput = h('input', { type: 'file', accept: 'image/*', onchange: async (e) => {
    const file = e.target.files[0]; if (!file) return;
    submitBtn.disabled = true; notes.replaceChildren(); formWrap.hidden = true;
    try {
      status.textContent = 'Preparing image…';
      prepared = await prepareImage(file);
      preview.replaceChildren(h('img', { src: prepared.previewUrl, style: 'max-width:100%;max-height:320px;border:1px solid var(--border);border-radius:8px;margin-top:10px' }));
      status.textContent = 'Reading the screenshot… 0%';
      try { ocrText = await readText(prepared.blob, (p) => { status.textContent = `Reading the screenshot… ${Math.round(p * 100)}%`; }); } catch (err) { ocrText = ''; }
      const employeeId = self ? null : empSel.value;
      const a = await capi('POST', self ? '/my/claims/analyse' : '/claims/analyse', { ocrText, imageHash: prepared.hash, employeeId });
      fill({ amount: a.amount ?? '', expenseDate: a.date || '', merchant: a.merchant || '', category: a.category || 'other', purpose: a.purpose || '', gstin: a.gstin || '', upiRef: a.upiRef || '' });
      formWrap.hidden = false;
      status.textContent = ocrText.trim() ? '' : 'Could not read text from this image — please type the details.';
      notes.replaceChildren(...[
        a.source ? h('div', { class: a.source === 'learned' ? 'info' : 'notice', style: 'margin-top:10px' }, a.source === 'learned' ? `✓ ${a.note}` : (a.note || SOURCE_NOTE[a.source])) : null,
        a.blocks.length ? h('div', { class: 'notice', style: 'border-color:#fecaca;background:#fef2f2;color:var(--danger)' }, h('strong', {}, 'Cannot submit: '), a.blocks.join(' ')) : null,
        a.warnings.length ? h('div', { class: 'notice' }, a.warnings.join(' ')) : null].filter(Boolean));
      submitBtn.disabled = a.blocks.length > 0;
    } catch (err) { status.textContent = ''; fail(err); }
  } });

  submitBtn.onclick = async () => {
    submitBtn.disabled = true;
    try {
      const v = f.read();
      const body = { ...v, image: prepared.dataUrl, imageHash: prepared.hash, ocrText, ...(self ? {} : { employeeId: empSel.value }) };
      const c = await capi('POST', self ? '/my/claims' : '/claims', body);
      toast(`Claim ${c.claimNo} submitted.`);
      onDone && onDone(c);
    } catch (err) { fail(err); submitBtn.disabled = false; }
  };

  return h('div', {},
    empSel && h('div', { class: 'field' }, h('label', {}, 'Employee'), empSel),
    h('div', { class: 'field' }, h('label', {}, 'Screenshot or photo of the bill / UPI payment'), fileInput),
    status, preview, notes, formWrap, h('div', { style: 'margin-top:12px' }, submitBtn));
}

// Employee login: own payslips from finalized payrolls.
PAGES.mypayslips = async () => {
  const list = await capi('GET', '/my/payslips');
  return h('div', {}, pageHead('My Payslips'),
    h('div', { class: 'card' }, list.length ? h('div', { class: 'table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, ['Month', 'Gross', 'Deductions', 'Net pay', ''].map((x, i) => h('th', { class: i && i < 4 ? 'num' : '' }, x)))),
      h('tbody', {}, list.map((p) => h('tr', {},
        h('td', {}, monthLabel(p.month)), h('td', { class: 'num' }, num(p.gross)), h('td', { class: 'num' }, num(p.deductions)), h('td', { class: 'num' }, h('strong', {}, num(p.net))),
        h('td', {}, h('a', { class: 'btn btn-sm', target: '_blank', href: curl(`/my/payslips/${p.runId}.pdf`) }, 'View'), ' ',
          h('a', { class: 'btn btn-sm', href: curl(`/my/payslips/${p.runId}.pdf?download=1`) }, '⬇ Download'))))))) : h('p', { class: 'empty' }, 'No payslips yet — they appear here once HR finalizes the month\'s payroll.')));
};

// Employee self-service page.
PAGES.my = async () => {
  const [info, claims] = await Promise.all([capi('GET', '/my/info'), capi('GET', '/my/claims')]);
  const head = pageHead('My Reimbursements', `${info.name} (${info.code}) · ${info.companyName}`);
  if (!info.reimbursementAllowed) {
    return h('div', {}, head, h('div', { class: 'card' }, h('p', {}, 'Reimbursement claims are not enabled for you. Please contact HR if you need to claim an expense.')),
      claims.length ? h('div', { class: 'card' }, h('h2', {}, 'Earlier claims'), myClaimsTable(claims)) : null);
  }
  const uploader = claimUploader({ self: true, categories: info.categories, onDone: () => render() });
  return h('div', {}, head,
    h('div', { class: 'tiles' },
      h('div', { class: 'tile' }, h('div', { class: 'k' }, 'Claimed this month'), h('div', { class: 'v' }, inr(info.claimedThisMonth))),
      info.reimbursementLimit ? h('div', { class: 'tile' }, h('div', { class: 'k' }, 'Monthly limit'), h('div', { class: 'v' }, inr(info.reimbursementLimit))) : null,
      h('div', { class: 'tile' }, h('div', { class: 'k' }, 'Waiting for approval'), h('div', { class: 'v' }, claims.filter((c) => c.status === 'submitted').length))),
    h('div', { class: 'card' }, h('h2', {}, 'New claim'),
      h('p', { class: 'help' }, 'Upload the screenshot — the amount, date, vendor and type of expense are filled in for you. Check them, say what it was for, and submit.'), uploader),
    h('div', { class: 'card' }, h('h2', {}, 'My claims'), myClaimsTable(claims)));
};

function myClaimsTable(claims) {
  return table([
    { label: 'Claim', key: 'claimNo' },
    { label: 'Date', render: (c) => dmy(c.expenseDate) },
    { label: 'Paid to', key: 'merchant' },
    { label: 'Type', key: 'categoryLabel' },
    { label: 'Amount', num: true, render: (c) => num(c.amount) },
    { label: 'Status', render: (c) => [claimPill(c), c.status === 'paid' ? h('div', { class: 'help' }, c.paidVia === 'payroll' ? `with ${monthLabel(c.paidMonth)} salary` : `on ${dmy(c.paidOn)}`) : null, c.status === 'rejected' && c.remark ? h('div', { class: 'help' }, c.remark) : null] },
    { label: '', render: (c) => (c.status === 'submitted' ? h('button', { class: 'btn-sm btn-danger', onclick: (e) => { e.stopPropagation(); confirmBox(`Withdraw claim ${c.claimNo}?`, async () => { await capi('DELETE', `/my/claims/${c.id}`); render(); }, 'Withdraw'); } }, 'Withdraw') : '') }
  ], claims, { onRow: (c) => modal({ title: `${c.claimNo} — ${inr(c.amount)}`, narrow: true, body: h('div', {}, h('img', { src: curl(`/files/${c.fileId}`), style: 'max-width:100%;border-radius:8px' })) }), empty: 'No claims yet.' });
}

// Review page for master / staff / client.
PAGES.claims = async () => {
  const meta = await capi('GET', '/claims/meta');
  const q = state.claimFilter || (state.claimFilter = { status: 'submitted', from: '', to: '' });
  const params = new URLSearchParams(Object.entries(q).filter(([, v]) => v)).toString();
  const claims = await capi('GET', `/claims?${params}`);
  const statusSel = h('select', { onchange: (e) => { q.status = e.target.value; render(); } },
    [['submitted', 'Waiting for approval'], ['approved', 'Approved — to be paid'], ['paid', 'Paid'], ['rejected', 'Rejected'], ['all', 'All']].map(([v, l]) => h('option', { value: v }, l)));
  statusSel.value = q.status;
  const fromIn = h('input', { type: 'date', value: q.from, onchange: (e) => { q.from = e.target.value; render(); } });
  const toIn = h('input', { type: 'date', value: q.to, onchange: (e) => { q.to = e.target.value; render(); } });
  const expQs = () => new URLSearchParams(Object.entries({ from: q.from, to: q.to, status: ['approved', 'paid', 'all'].includes(q.status) ? q.status : '' }).filter(([, v]) => v)).toString();
  const allowed = state.employees.filter((e) => e.reimbursementAllowed && isActive(e));

  const review = (c) => {
    const f = form([
      { key: 'amount', label: 'Amount (₹)', type: 'number' },
      { key: 'expenseDate', label: 'Date of expense', type: 'date' },
      { key: 'merchant', label: 'Paid to (vendor)' },
      { key: 'category', label: 'Type of expense', type: 'select', options: meta.categories.map((x) => ({ value: x.key, label: `${x.label} → ${x.ledger}` })) },
      { key: 'purpose', label: 'Purpose', wide: true },
      { key: 'gstin', label: 'Vendor GSTIN' },
      { key: 'upiRef', label: 'UPI / transaction ref' },
      { key: 'remark', label: 'Remark (shown to the employee)', wide: true }
    ], c);
    const sug = c.suggestion || {};
    const ocrBox = h('pre', { style: 'white-space:pre-wrap;font-size:11px;background:#f9fafb;padding:8px;border-radius:6px;max-height:200px;overflow:auto', hidden: true });
    const canDecide = canEdit() && ['submitted', 'approved'].includes(c.status);
    // Checklist the approver must tick against the bill before approving.
    const needChecks = canEdit() && c.status === 'submitted';
    const ticks = {};
    const checkNode = needChecks ? h('div', { class: 'card', style: 'padding:10px 12px;margin:8px 0;background:#fffbeb;border-color:#fcd34d' },
      h('strong', {}, 'Before approving, check the bill / screenshot:'),
      [...meta.checks, ...((c.warnings || []).length ? [{ key: 'warningsSeen', label: `I have looked into the warning${c.warnings.length > 1 ? 's' : ''} above` }] : [])].map((k) => {
        const id = `chk-${k.key}-${c.id}`;
        return h('label', { for: id, style: 'display:flex;gap:8px;align-items:flex-start;margin-top:8px;cursor:pointer;font-weight:normal' },
          h('input', { id, type: 'checkbox', style: 'margin-top:3px;flex:none', onchange: (e) => { ticks[k.key] = e.target.checked; } }), h('span', {}, k.label));
      })) : null;
    const checkedNote = c.checks ? h('p', { class: 'help' }, `✓ Bill checked and approved by ${c.checks.by} on ${dmy(c.checks.at.slice(0, 10))}${c.checks.warningsSeen.length ? ' (warnings reviewed)' : ''}.`)
      : c.status === 'submitted' && !canEdit() ? h('p', { class: 'help' }, 'Waiting for HR (master or staff login) to check the bill and approve.') : null;
    modal({
      title: `${c.claimNo} — ${c.employeeName}`,
      body: h('div', { class: 'grid two' },
        h('div', {}, h('a', { href: curl(`/files/${c.fileId}`), target: '_blank' }, h('img', { src: curl(`/files/${c.fileId}`), style: 'max-width:100%;border:1px solid var(--border);border-radius:8px' })),
          h('button', { class: 'btn-sm', style: 'margin-top:8px', onclick: async () => { if (ocrBox.hidden && !ocrBox.textContent) ocrBox.textContent = (await capi('GET', `/claims/${c.id}/ocr`)).ocrText || '(no text read)'; ocrBox.hidden = !ocrBox.hidden; } }, 'Show text read from image'), ocrBox),
        h('div', {},
          h('p', {}, claimPill(c), ' ', h('span', { class: 'help' }, `Submitted by ${c.submittedBy} on ${dmy(c.createdAt.slice(0, 10))}`)),
          sug.source ? h('p', { class: 'help' }, `${SOURCE_NOTE[sug.source] || ''}${sug.amount ? ` · read amount ₹${sug.amount}` : ''}`) : null,
          (c.warnings || []).length ? h('div', { class: 'notice' }, c.warnings.join(' ')) : null,
          f.node, checkedNote, checkNode,
          canEdit() ? h('p', { class: 'help' }, 'Approving teaches the system: next time this vendor appears, the same type of expense and purpose are suggested.') : null)),
      readOnly: !canEdit(),
      left: [
        ...(canEdit() && c.status !== 'paid' ? [{ label: 'Delete', cls: 'btn-danger', onClick: () => confirmBox(`Delete claim ${c.claimNo} and its receipt?`, async () => { await capi('DELETE', `/claims/${c.id}`); render(); }), close: true }] : []),
        ...(canEdit() && ['approved', 'rejected'].includes(c.status) ? [{ label: 'Undo decision', onClick: async () => { await capi('POST', `/claims/${c.id}/undo`); toast('Back to waiting for approval.'); render(); } }] : []),
        ...(canEdit() && c.status === 'approved' ? [{ label: 'Mark paid directly', onClick: async () => { await capi('POST', `/claims/${c.id}/mark-paid`, {}); toast('Marked as paid (outside payroll).'); render(); } }] : [])
      ],
      actions: canDecide ? [
        { label: 'Reject', cls: 'btn-danger', onClick: async () => {
          if (!String(f.read().remark || '').trim()) { toast('Write the reason in the Remark box first — the employee sees it.', true); return false; }
          await capi('POST', `/claims/${c.id}/reject`, { remark: f.read().remark }); toast('Claim rejected.'); render(); } },
        { label: c.status === 'approved' ? 'Save' : 'Checked — Approve', cls: 'btn-primary', onClick: async () => {
          if (needChecks && checkNode.querySelectorAll('input:not(:checked)').length) { toast('Tick every check after looking at the bill, then approve.', true); checkNode.scrollIntoView({ block: 'center' }); return false; }
          await capi('POST', `/claims/${c.id}/approve`, { ...f.read(), checks: ticks }); toast(c.status === 'approved' ? 'Saved.' : 'Approved — it will be paid with the next payroll.'); render(); } }
      ] : []
    });
  };

  const onBehalf = () => {
    if (!allowed.length) return toast('Turn on "Can claim reimbursements" for an employee first (Employees → open employee).', true);
    const closeRef = { close: null };
    const node = claimUploader({ self: false, categories: meta.categories, employees: allowed, onDone: () => { closeRef.close(); render(); } });
    closeRef.close = modal({ title: 'New claim for an employee', body: node });
  };

  const total = claims.reduce((s, c) => s + Number(c.amount), 0);
  return h('div', {},
    pageHead('Reimbursements', `${claims.length} claim${claims.length === 1 ? '' : 's'} · ${inr(total)}`, statusSel, h('span', { class: 'help' }, 'Bill date'), fromIn, h('span', { class: 'help' }, 'to'), toIn,
      canEdit() && h('button', { class: 'btn-primary', onclick: onBehalf }, '+ Claim for employee')),
    h('div', { class: 'card' },
      h('div', { class: 'toolbar', style: 'margin-bottom:12px' },
        h('a', { class: 'btn btn-sm', href: curl(`/claims/export.csv?${expQs()}`) }, '📊 Accountant sheet (Excel)'),
        h('a', { class: 'btn btn-sm', target: '_blank', href: curl(`/claims/receipts.pdf?${expQs()}`) }, '📄 All receipts (PDF)'),
        h('span', { class: 'help' }, 'Exports cover approved and paid claims in the chosen dates (or the selected status).')),
      table([
        { label: '', render: (c) => h('img', { src: curl(`/files/${c.fileId}`), loading: 'lazy', style: 'width:44px;height:44px;object-fit:cover;border-radius:6px;border:1px solid var(--border)' }) },
        { label: 'Claim', render: (c) => h('strong', {}, c.claimNo) },
        { label: 'Employee', key: 'employeeName' },
        { label: 'Bill date', render: (c) => dmy(c.expenseDate) },
        { label: 'Paid to', key: 'merchant' },
        { label: 'Type', key: 'categoryLabel' },
        { label: 'Purpose', key: 'purpose' },
        { label: 'Amount', num: true, render: (c) => num(c.amount) },
        { label: 'Status', render: (c) => [claimPill(c), (c.warnings || []).length ? h('span', { class: 'warn-icon', title: c.warnings.join('\n') }, ' ⚠') : null] }
      ], claims, { onRow: review, empty: 'No claims here.' })));
};

// ------------------------------------------------------------------ login & account
const ROLE_LABEL = { master: 'Master admin', staff: 'Staff', client: 'Client', employee: 'Employee' };

function showLogin(message) {
  state.user = null;
  document.getElementById('shell').hidden = true;
  document.getElementById('modal-root').replaceChildren();
  const user = h('input', { autocomplete: 'username', autocapitalize: 'none', required: true });
  const pass = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  const err = h('div', { class: 'login-err' }, message && message !== 'Please log in.' ? message : '');
  const btn = h('button', { class: 'btn-primary', type: 'submit' }, 'Log in');
  const formEl = h('form', { onsubmit: async (e) => {
    e.preventDefault(); btn.disabled = true; err.textContent = '';
    try { await api('POST', '/api/login', { username: user.value, password: pass.value }); location.reload(); } catch (ex) { err.textContent = ex.message; pass.value = ''; btn.disabled = false; }
  } },
  h('div', { class: 'field' }, h('label', {}, 'Username'), user),
  h('div', { class: 'field' }, h('label', {}, 'Password'), pass), btn, err);
  document.getElementById('login-root').replaceChildren(h('div', { class: 'login-wrap' },
    h('div', { class: 'login-card' }, h('h1', {}, 'Payroll & HR'), h('p', { class: 'muted', style: 'margin:0 0 18px' }, 'Sign in to continue'), formEl)));
  user.focus();
}

function passwordForm(forced) {
  const f = form([
    { key: 'currentPassword', label: forced ? 'Temporary / current password' : 'Current password', type: 'password' },
    { key: 'newPassword', label: 'New password', type: 'password', help: 'At least 8 characters, with letters and numbers.' },
    { key: 'confirm', label: 'Repeat new password', type: 'password' }
  ]);
  f.inputs.forEach(({ s, input }) => input.setAttribute('autocomplete', s.key === 'currentPassword' ? 'current-password' : 'new-password'));
  const submit = async () => {
    const v = f.read();
    if (v.newPassword !== v.confirm) throw new Error('The new passwords do not match.');
    await api('POST', '/api/me/password', { currentPassword: v.currentPassword, newPassword: v.newPassword });
  };
  return { node: f.node, submit };
}

function showChangePassword(forced) {
  if (!forced) {
    const pf = passwordForm(false);
    modal({ title: 'Change password', narrow: true, body: pf.node, actions: [{ label: 'Change password', cls: 'btn-primary', onClick: async () => { await pf.submit(); toast('Password changed. Other devices have been signed out.'); } }] });
    return;
  }
  document.getElementById('shell').hidden = true;
  const pf = passwordForm(true);
  const err = h('div', { class: 'login-err' });
  document.getElementById('login-root').replaceChildren(h('div', { class: 'login-wrap' }, h('div', { class: 'login-card', style: 'max-width:440px' },
    h('h1', {}, 'Set your own password'), h('p', { class: 'muted' }, 'You signed in with a temporary password. Choose a new one to continue.'), pf.node,
    h('button', { class: 'btn-primary', style: 'margin-top:14px', onclick: async () => { err.textContent = ''; try { await pf.submit(); location.reload(); } catch (e) { err.textContent = e.message; } } }, 'Save and continue'),
    h('button', { style: 'margin-top:8px', onclick: logout }, 'Log out'), err)));
}

async function logout() {
  try { await api('POST', '/api/logout'); } catch (e) { /* ignore */ }
  localStorage.removeItem('payroll.company');
  location.hash = '';
  location.reload();
}

function renderUserbox() {
  document.getElementById('userbox').replaceChildren(
    h('div', { class: 'who' }, state.user.name), h('div', { class: 'role' }, ROLE_LABEL[state.user.role]),
    h('button', { class: 'btn-sm', onclick: () => showChangePassword(false) }, 'Change password'),
    h('button', { class: 'btn-sm', onclick: logout }, 'Log out'));
  document.querySelectorAll('#nav a').forEach((a) => { a.hidden = a.dataset.roles ? !a.dataset.roles.split(' ').includes(state.user.role) : isEmployee(); });
  document.querySelectorAll('#nav .nav-group').forEach((g) => { g.hidden = isEmployee(); });
}

// ------------------------------------------------------------------ users (master)
function userModal(u) {
  const isNew = !u;
  u = u || { role: 'staff', allCompanies: true, companyIds: [], active: true };
  const f = form([
    { key: 'name', label: 'Full name', required: true },
    { key: 'username', label: 'Username (for login)', required: true },
    { key: 'email', label: 'Email (optional)', type: 'email' },
    { key: 'role', label: 'Role', type: 'select', options: [
      { value: 'staff', label: 'Staff — runs payroll & HR desk' },
      { value: 'client', label: 'Client — views own company only' },
      { value: 'employee', label: 'Employee — submits own expense claims only' },
      { value: 'master', label: 'Master — full control' }] },
    ...(isNew ? [{ key: 'password', label: 'Temporary password', type: 'text', help: 'They must change it at first login. 8+ chars, letters and numbers.' }] : []),
    { key: 'canEditSalary', label: 'Can set and revise salaries', type: 'checkbox', help: 'Staff only. Everyone else sees salaries as view-only. The master can always.' },
    ...(isNew ? [] : [{ key: 'active', label: 'Login enabled', type: 'checkbox' }])
  ], u);
  const salaryBox = f.inputs.find((x) => x.s.key === 'canEditSalary').input.closest('.field');
  const roleSel = f.inputs.find((x) => x.s.key === 'role').input;
  const allBox = h('input', { type: 'checkbox', checked: !!u.allCompanies });
  const allLabel = h('label', { style: 'color:var(--text);display:flex;gap:6px;align-items:center;margin-bottom:8px' }, allBox, 'All companies (including ones added later)');
  const checks = state.companies.map((c) => h('label', {}, h('input', { type: 'checkbox', value: c.id, checked: (u.companyIds || []).includes(c.id) }), c.name));
  const scope = h('fieldset', {}, h('legend', {}, 'Company access'), allLabel, h('div', { class: 'checks' }, checks));
  // Employee logins: pick company, then the employee.
  const empCompany = h('select', {}, state.companies.map((c) => h('option', { value: c.id }, c.name)));
  const empSel = h('select', {});
  const loadEmps = async (selected) => {
    const list = await api('GET', `/api/c/${empCompany.value}/employees`);
    empSel.replaceChildren(...list.sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true })).map((e) => h('option', { value: e.id }, `${e.name} (${e.code})${e.reimbursementAllowed ? '' : ' — claims not enabled'}`)));
    if (selected) empSel.value = selected;
  };
  if (u.companyIds && u.companyIds[0]) empCompany.value = u.companyIds[0];
  empCompany.onchange = () => loadEmps();
  const empScope = h('fieldset', {}, h('legend', {}, 'Which employee is this?'),
    h('div', { class: 'form-grid' }, h('div', { class: 'field' }, h('label', {}, 'Company'), empCompany), h('div', { class: 'field' }, h('label', {}, 'Employee'), empSel)),
    h('p', { class: 'help' }, 'They will only see their own reimbursement claims.'));
  if (state.companies.length) loadEmps(u.employeeId).catch(fail);
  const sync = () => {
    const r = roleSel.value;
    empScope.hidden = r !== 'employee';
    scope.hidden = r === 'master' || r === 'employee';
    allLabel.hidden = r !== 'staff';
    salaryBox.hidden = r !== 'staff';
    checks.forEach((l) => { l.querySelector('input').disabled = r === 'staff' && allBox.checked; });
  };
  roleSel.addEventListener('change', sync); allBox.addEventListener('change', sync); sync();
  const read = () => {
    const v = { ...f.read(), allCompanies: allBox.checked, companyIds: checks.map((l) => l.querySelector('input')).filter((i) => i.checked).map((i) => i.value) };
    if (v.role === 'employee') { v.employeeId = empSel.value; v.companyIds = [empCompany.value]; }
    return v;
  };

  const left = isNew ? [] : [
    { label: 'Reset password', onClick: () => {
      const pw = form([{ key: 'password', label: 'New temporary password', help: 'They will be asked to change it at next login. All their sessions end now.' }]);
      modal({ title: `Reset password — ${u.name}`, narrow: true, body: pw.node, actions: [{ label: 'Reset', cls: 'btn-primary', onClick: async () => { await api('POST', `/api/users/${u.id}/reset-password`, pw.read()); toast('Password reset. Share the temporary password with them privately.'); } }] });
      return false;
    }, close: false },
    ...(u.id === state.user.id ? [] : [{ label: 'Delete', cls: 'btn-danger', onClick: () => confirmBox(`Delete the login "${u.username}"? (Disabling it keeps their name in the history.)`, async () => { await api('DELETE', `/api/users/${u.id}`); toast('Login deleted.'); render(); }), close: true }])
  ];
  modal({ title: isNew ? 'Add login' : `${u.name} (${u.username})`, narrow: true, body: h('div', {}, f.node, scope, empScope), left,
    actions: [{ label: isNew ? 'Create login' : 'Save', cls: 'btn-primary', onClick: async () => {
      if (isNew) await api('POST', '/api/users', read()); else await api('PUT', `/api/users/${u.id}`, read());
      toast(isNew ? 'Login created. Share the username and temporary password privately.' : 'Saved.');
      if (!isNew && u.id === state.user.id) state.user = await api('GET', '/api/me');
      render();
    } }] });
}

PAGES.users = async () => {
  const users = await api('GET', '/api/users');
  const access = (u) => (u.role === 'master' || u.allCompanies ? 'All companies' : u.companyIds.map((id) => (state.companies.find((c) => c.id === id) || {}).name).filter(Boolean).join(', ') || '—');
  const order = { master: 0, staff: 1, client: 2, employee: 3 };
  users.sort((a, b) => order[a.role] - order[b.role] || a.name.localeCompare(b.name));
  return h('div', {}, pageHead('Users & Logins', 'Who can sign in, and what they can see.', h('button', { class: 'btn-primary', onclick: () => userModal() }, '+ Add login')),
    h('div', { class: 'info' }, h('strong', {}, 'Master'), ' — everything, incl. logins, backups, adding/deleting companies and reopening finalized payroll. ',
      h('strong', {}, 'Staff'), ' — employees, payroll, compliance files and HR desk for their companies. ',
      h('strong', {}, 'Client'), ' — sees only their own company (payroll, payslips, reports), can record leave, raise helpdesk tickets and view expense claims (approval is by master / staff only). ',
      h('strong', {}, 'Employee'), ' — one employee: uploads bill screenshots for reimbursement and tracks them. Turn on "Can claim reimbursements" on the employee first.'),
    h('div', { class: 'card' }, table([
      { label: 'Name', render: (u) => h('strong', {}, u.name, u.id === state.user.id ? ' (you)' : '') },
      { label: 'Username', key: 'username' },
      { label: 'Role', render: (u) => pill(u.role === 'master' ? 'approved' : u.role === 'staff' ? 'open' : u.role === 'client' ? 'pending' : '', ROLE_LABEL[u.role]) },
      { label: 'Companies', render: access },
      { label: 'Status', render: (u) => (!u.active ? pill('rejected', 'disabled') : u.mustChangePassword ? pill('pending', 'awaiting first login') : pill('approved', 'active')) },
      { label: 'Last login', render: (u) => (u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString('en-IN') : 'never') }
    ], users, { onRow: userModal })));
};

// ------------------------------------------------------------------ audit & backup (master)
PAGES.audit = async () => {
  const entries = await api('GET', '/api/audit?limit=500');
  const compName = (id) => (state.companies.find((c) => c.id === id) || {}).name || '';
  const restoreInput = h('input', { type: 'file', hidden: true, accept: '.json,application/json', onchange: async (e) => {
    const file = e.target.files[0]; if (!file) return;
    let backup;
    try { backup = JSON.parse(await file.text()); } catch (err) { return toast('That file is not valid JSON.', true); }
    confirmBox(`Restore the backup from ${backup.exportedAt ? new Date(backup.exportedAt).toLocaleString('en-IN') : 'an unknown date'}? This REPLACES all current companies, employees, payroll and logins with the backup's contents.`, async () => {
      await api('POST', '/api/restore', { backup }); toast('Backup restored.'); setTimeout(() => location.reload(), 800);
    }, 'Restore backup');
    e.target.value = '';
  } });
  return h('div', {}, pageHead('Audit Log & Backup', ''),
    h('div', { class: 'card' }, h('h2', {}, 'Backup'),
      h('p', {}, 'Download a complete copy of all companies, employees, payroll runs, HR records and logins. Keep it somewhere safe and private — it contains salary and identity data.'),
      h('div', { class: 'toolbar' }, h('a', { class: 'btn btn-primary', href: '/api/backup' }, 'Download full backup'),
        h('label', { class: 'btn' }, 'Restore from backup…', restoreInput)),
      h('p', { class: 'help' }, 'Restore replaces everything with the backup file. The hosted database also keeps its own daily backups.')),
    h('div', { class: 'card' }, h('h2', {}, 'Recent activity'), table([
      { label: 'When', render: (e) => new Date(e.at).toLocaleString('en-IN') },
      { label: 'User', render: (e) => [e.username || '—', e.role ? h('span', { class: 'help' }, ` ${e.role}`) : ''] },
      { label: 'Action', render: (e) => (e.action === 'login failed' ? pill('rejected', 'login failed') : e.action) },
      { label: 'Company', render: (e) => compName(e.companyId) },
      { label: 'IP', key: 'ip' }
    ], entries, { empty: 'No activity yet.' })));
};

// ------------------------------------------------------------------ boot
(async () => {
  try {
    state.user = await api('GET', '/api/me');
  } catch (e) { return; } // login / password screen already shown
  if (state.user.mustChangePassword) { showChangePassword(true); return; }
  try {
    document.getElementById('shell').hidden = false;
    document.getElementById('login-root').replaceChildren();
    renderUserbox();
    state.meta = await api('GET', '/api/meta');
    await loadCompanies();
    render();
  } catch (e) { $main.replaceChildren(h('div', { class: 'notice' }, e.message)); }
})();

