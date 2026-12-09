// Salary structure from simple formulas. Shared by the server and the browser.
//
// Each component has a formula, e.g.
//   basic: GROSS * 50%      hra: BASIC * 40%      conveyance: 1600
//   special: BALANCE        (whatever is left of the total)
// Names usable in formulas (all components are monthly): GROSS (monthly
// gross), CTC or MCTC (monthly CTC = annual CTC / 12), ACTC (annual CTC), and
// the components listed ABOVE the one being calculated (BASIC, DA, HRA,
// CONVEYANCE, MEDICAL, LTA, SPECIAL, OTHER, GRATUITY). "50% of CTC" also works.
// Functions: MIN, MAX, ROUND(x, d), ROUNDUP(x, d), ROUNDDOWN(x, d) — d as in
// Excel: 0 = whole rupee, -1 = nearest 10, -2 = nearest 100.
//
// Rounding (opts.rounding): components 'nearest' | 'up' | 'down' (to ₹1), and
// the BALANCE component { mode: 'exact' | 'nearest' | 'up' | 'down', to: 1|10|100 }.
//
// GRATUITY is gratuity paid in the salary and recovered the same month, so the
// CTC is gross + employer PF (e.g. GRATUITY = BASIC * 4.81%).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SalaryCalc = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  const COMPONENTS = [
    { key: 'basic', label: 'Basic' },
    { key: 'da', label: 'Dearness Allowance' },
    { key: 'hra', label: 'HRA' },
    { key: 'conveyance', label: 'Conveyance' },
    { key: 'medical', label: 'Medical Allowance' },
    { key: 'lta', label: 'Leave Travel Allowance (LTA)' },
    { key: 'special', label: 'Special Allowance' },
    { key: 'other', label: 'Other Allowance' },
    { key: 'gratuity', label: 'Gratuity Allowance (paid & recovered)' }
  ];
  const DEFAULT_TEMPLATE = { basic: 'GROSS * 50%', da: '0', hra: 'BASIC * 40%', conveyance: '0', medical: '0', lta: 'BASIC * 15.625%', special: 'BALANCE', other: '0', gratuity: '0' };
  // Ready-made templates the user can load and then edit.
  const PRESETS = {
    standard: { label: 'Standard (Basic 50% of gross)', formulas: DEFAULT_TEMPLATE, ctcIncludesGratuity: false },
    ctcBased: {
      label: 'CTC-based — Basic 50% of CTC, HRA 50% of Basic, gratuity paid & recovered',
      formulas: { basic: 'CTC * 50%', da: '0', hra: 'BASIC * 50%', conveyance: '0', medical: '0', lta: 'BASIC * 15.625%', special: 'BALANCE', other: '0', gratuity: 'BASIC * 4.81%' },
      ctcIncludesGratuity: false
    }
  };
  const usesCtc = (f) => /\b(M?CTC|ACTC)\b/i.test(String(f || ''));
  const eps = 1e-9;
  const FUNCS = {
    MIN: Math.min, MAX: Math.max,
    ROUND: (x, d) => { const f = 10 ** (d || 0); return Math.round(x * f) / f; },
    ROUNDUP: (x, d) => { const f = 10 ** (d || 0); return Math.ceil(x * f - eps) / f; },
    ROUNDDOWN: (x, d) => { const f = 10 ** (d || 0); return Math.floor(x * f + eps) / f; }
  };
  const ROUND_MODES = { nearest: Math.round, up: (x) => Math.ceil(x - eps), down: (x) => Math.floor(x + eps) };
  const roundTo = (x, mode, to) => (ROUND_MODES[mode] || Math.round)(x / (to || 1)) * (to || 1);

  function tokenize(src) {
    const out = [];
    const re = /\s*(?:(\d+(?:\.\d+)?|\.\d+)|([A-Za-z_][A-Za-z_0-9]*)|(.))/gy;
    let m;
    const text = String(src);
    re.lastIndex = 0;
    while (re.lastIndex < text.length && (m = re.exec(text))) {
      if (m[1] !== undefined) out.push({ t: 'num', v: Number(m[1]) });
      else if (m[2] !== undefined && m[2].toUpperCase() === 'OF') out.push({ t: 'op', v: '*' }); // "50% of CTC"
      else if (m[2] !== undefined) out.push({ t: 'id', v: m[2].toUpperCase() });
      else if (m[3] !== undefined && m[3].trim()) {
        if (!'+-*/(),%'.includes(m[3])) throw new Error(`"${m[3]}" is not allowed`);
        out.push({ t: 'op', v: m[3] });
      }
    }
    return out;
  }

  // Recursive-descent parser → evaluates directly against `vars`. No eval().
  function evaluate(src, vars) {
    const toks = tokenize(src);
    let i = 0;
    const peek = () => toks[i];
    const eat = (v) => { const t = toks[i]; if (!t || t.v !== v) throw new Error(`expected "${v}"`); i++; };
    function expr() {
      let v = term();
      while (peek() && (peek().v === '+' || peek().v === '-')) { const op = toks[i++].v; const r = term(); v = op === '+' ? v + r : v - r; }
      return v;
    }
    function term() {
      let v = unary();
      while (peek() && (peek().v === '*' || peek().v === '/')) {
        const op = toks[i++].v; const r = unary();
        if (op === '/' && r === 0) throw new Error('division by zero');
        v = op === '*' ? v * r : v / r;
      }
      return v;
    }
    function unary() {
      if (peek() && peek().v === '-') { i++; return -unary(); }
      if (peek() && peek().v === '+') { i++; return unary(); }
      let v = primary();
      while (peek() && peek().v === '%') { i++; v /= 100; }
      return v;
    }
    function primary() {
      const t = toks[i++];
      if (!t) throw new Error('formula ends too early');
      if (t.t === 'num') return t.v;
      if (t.v === '(') { const v = expr(); eat(')'); return v; }
      if (t.t === 'id') {
        if (FUNCS[t.v]) {
          eat('(');
          const args = [expr()];
          while (peek() && peek().v === ',') { i++; args.push(expr()); }
          eat(')');
          return FUNCS[t.v](...args);
        }
        if (!(t.v in vars)) throw new Error(`unknown or not-yet-calculated name ${t.v}`);
        return vars[t.v];
      }
      throw new Error(`unexpected "${t.v}"`);
    }
    if (!toks.length) return 0;
    const v = expr();
    if (i < toks.length) throw new Error(`unexpected "${toks[i].v}"`);
    if (!Number.isFinite(v)) throw new Error('result is not a number');
    return v;
  }

  const isBalance = (f) => /^\s*balance\s*$/i.test(String(f || ''));

  /** Check a template; returns a list of error messages. */
  function validateTemplate(formulas, opts) {
    const errors = [];
    const balances = COMPONENTS.filter((c) => isBalance(formulas[c.key]));
    if (balances.length > 1) errors.push('Only one component can be BALANCE.');
    const vars = { GROSS: 50000, CTC: 60000, MCTC: 60000, ACTC: 720000 };
    for (const c of COMPONENTS) {
      const f = formulas[c.key];
      if (isBalance(f)) continue;
      try { vars[c.key.toUpperCase()] = evaluate(f || '0', vars); } catch (e) { errors.push(`${c.label}: ${e.message}.`); vars[c.key.toUpperCase()] = 0; }
    }
    if (Number(String(formulas.gratuity || '0').trim()) !== 0 && opts && opts.ctcIncludesGratuity) {
      errors.push('Gratuity is set both as a salary component (paid & recovered) and as an employer cost on top of CTC — use one.');
    }
    return errors;
  }

  // Components for a given monthly gross (and annual CTC, when known).
  function fromGross(gross, formulas, ctc, rounding) {
    const r = rounding || {};
    const vars = { GROSS: gross };
    if (ctc) { vars.CTC = ctc / 12; vars.MCTC = ctc / 12; vars.ACTC = ctc; }
    const salary = {};
    let balanceKey = null;
    for (const c of COMPONENTS) {
      const f = formulas[c.key];
      if (isBalance(f)) { balanceKey = c.key; continue; }
      salary[c.key] = Math.max(0, roundTo(evaluate(f || '0', vars), r.components, 1));
      vars[c.key.toUpperCase()] = salary[c.key];
    }
    const used = COMPONENTS.reduce((s, c) => s + (c.key === balanceKey ? 0 : salary[c.key]), 0);
    if (balanceKey) {
      const left = Math.round(gross) - used;
      const b = r.balance || {};
      salary[balanceKey] = !b.mode || b.mode === 'exact' ? left : roundTo(left, b.mode, Number(b.to) || 1);
    }
    return salary;
  }

  // Employer contributions on top of gross, used to go from CTC to gross.
  function employerCost(salary, opts) {
    const gross = COMPONENTS.reduce((s, c) => s + (salary[c.key] || 0), 0) - (salary.gratuity || 0);
    const pfWages = (salary.basic || 0) + (salary.da || 0);
    const pf = opts.pfApplicable === false ? 0 : Math.round((opts.pfOnActual ? pfWages : Math.min(pfWages, opts.pfCeiling || 15000)) * 0.12);
    const esi = opts.esiApplicable !== false && gross <= (opts.esiCeiling || 21000) ? Math.ceil(gross * (opts.esiErRate || 3.25) / 100) : 0;
    const gratuity = opts.ctcIncludesGratuity && !salary.gratuity ? Math.round(pfWages * 0.0481) : 0;
    return { pf, esi, gratuity, total: pf + esi + gratuity };
  }

  // What the employee pays from gross (PT and TDS depend on state/tax and are left out).
  function employeeShare(salary, opts) {
    const gratuity = salary.gratuity || 0;
    const gross = COMPONENTS.reduce((s, c) => s + (salary[c.key] || 0), 0) - gratuity;
    const pfWages = (salary.basic || 0) + (salary.da || 0);
    const pf = opts.pfApplicable === false ? 0 : Math.round((opts.pfOnActual ? pfWages : Math.min(pfWages, opts.pfCeiling || 15000)) * 0.12);
    const esi = opts.esiApplicable !== false && gross <= (opts.esiCeiling || 21000) ? Math.ceil(gross * (opts.esiEeRate || 0.75) / 100) : 0;
    return { pf, esi, gratuity, total: pf + esi + gratuity };
  }

  /**
   * total: monthly gross (totalType 'gross') or annual CTC (totalType 'ctc').
   * Returns { salary, gross, employer, ctcAnnual, errors }.
   */
  function compute({ total, totalType = 'gross', formulas = DEFAULT_TEMPLATE, opts = {} }) {
    const errors = validateTemplate(formulas, opts);
    const empty = (errs) => ({ salary: {}, gross: 0, employer: { pf: 0, esi: 0, gratuity: 0, total: 0 }, employee: { pf: 0, esi: 0, gratuity: 0, total: 0 }, netMonthly: 0, ctcAnnual: 0, errors: errs });
    if (errors.length) return empty(errors);
    total = Number(total) || 0;
    const rounding = opts.rounding;
    let ctc = totalType === 'ctc' ? total : 0;
    let gross;
    if (totalType === 'ctc') {
      // Monthly cost rises with gross, so find the gross by halving the range.
      let lo = 0, hi = total / 12;
      for (let k = 0; k < 60; k++) {
        const mid = (lo + hi) / 2;
        const s = safeFromGross(mid, formulas, ctc);
        const cost = (mid + employerCost(s, opts).total) * 12;
        if (cost > total) hi = mid; else lo = mid;
      }
      // Nearest rupee, as payroll providers round the monthly CTC.
      gross = Math.round(lo);
    } else {
      gross = Math.round(total);
      // Gross given but a formula uses CTC: the CTC is gross + employer
      // contributions, which depend on the components — settle it by repeating.
      if (COMPONENTS.some((c) => usesCtc(formulas[c.key]))) {
        ctc = gross * 12 * 1.1;
        for (let k = 0; k < 50; k++) {
          const s = safeFromGross(gross, formulas, ctc);
          const sum = COMPONENTS.reduce((t, c) => t + (s[c.key] || 0), 0);
          const next = (sum + employerCost(s, opts).total) * 12;
          if (Math.abs(next - ctc) < 0.01) break;
          ctc = next;
        }
      }
    }
    let salary;
    try { salary = fromGross(gross, formulas, ctc, rounding); } catch (e) { return empty([e.message]); }
    // A formula on CTC that is far too big is usually the annual CTC by mistake.
    for (const c of COMPONENTS) {
      if (!isBalance(formulas[c.key]) && usesCtc(formulas[c.key]) && salary[c.key] > gross) {
        errors.push(`${c.label} comes to ₹${salary[c.key]}, more than the whole monthly gross. Components are monthly — use CTC (monthly) e.g. CTC * 50%, not ACTC (annual).`);
      }
    }
    const balanceKey = COMPONENTS.find((c) => isBalance(formulas[c.key]));
    if (balanceKey && salary[balanceKey.key] < 0) errors.push(`The other components add up to more than the total — ${balanceKey.label} would be ₹${salary[balanceKey.key]}.`);
    const sum = COMPONENTS.reduce((s, c) => s + (salary[c.key] || 0), 0);
    if (!balanceKey && totalType === 'gross' && sum !== gross) errors.push(`Components add up to ₹${sum}, not the total ₹${gross}. Set one component to BALANCE.`);
    const employer = employerCost(salary, opts);
    const employee = employeeShare(salary, opts);
    return { salary, gross: sum, employer, employee, netMonthly: sum - employee.total, ctcAnnual: (sum + employer.total) * 12, errors };
  }
  function safeFromGross(g, f, ctc) { try { return fromGross(g, f, ctc); } catch (e) { return {}; } }
  const ROUNDING_OPTIONS = {
    components: [{ value: 'nearest', label: 'Nearest rupee' }, { value: 'up', label: 'Always round up' }, { value: 'down', label: 'Always round down' }],
    balance: [
      { value: 'exact', label: 'Exact balance (no rounding)' },
      { value: 'nearest:10', label: 'Nearest ₹10' }, { value: 'up:10', label: 'Round up to ₹10' }, { value: 'down:10', label: 'Round down to ₹10' },
      { value: 'nearest:100', label: 'Nearest ₹100' }, { value: 'up:100', label: 'Round up to ₹100' }, { value: 'down:100', label: 'Round down to ₹100' }
    ]
  };
  // 'up:10' ⇄ { mode: 'up', to: 10 }
  const balanceFromCode = (code) => { const [mode, to] = String(code || 'exact').split(':'); return mode === 'exact' || !ROUND_MODES[mode] ? { mode: 'exact', to: 1 } : { mode, to: [1, 10, 100].includes(Number(to)) ? Number(to) : 1 }; };
  const balanceCode = (b) => (!b || !b.mode || b.mode === 'exact' ? 'exact' : `${b.mode}:${b.to || 1}`);
  function cleanRounding(r) {
    r = r || {};
    return { components: ROUND_MODES[r.components] ? r.components : 'nearest', balance: balanceFromCode(typeof r.balance === 'string' ? r.balance : balanceCode(r.balance)) };
  }

  // Full picture for a fixed set of components (no formulas).
  function describe(salary, opts = {}) {
    const formulas = {};
    for (const c of COMPONENTS) formulas[c.key] = String(Math.round(Number(salary[c.key]) || 0));
    const total = COMPONENTS.reduce((s, c) => s + (Number(formulas[c.key]) || 0), 0);
    return compute({ total, formulas, opts });
  }

  return { COMPONENTS, DEFAULT_TEMPLATE, PRESETS, ROUNDING_OPTIONS, cleanRounding, balanceCode, usesCtc, evaluate, validateTemplate, compute, describe, isBalance };
}));
