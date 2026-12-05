// Salary structure from simple formulas. Shared by the server and the browser.
//
// Each component has a formula, e.g.
//   basic: GROSS * 50%      hra: BASIC * 40%      conveyance: 1600
//   special: BALANCE        (whatever is left of the total)
// Names usable in formulas: GROSS (monthly gross), CTC (annual CTC), and the
// components listed ABOVE the one being calculated (BASIC, DA, HRA,
// CONVEYANCE, MEDICAL, LTA, SPECIAL, OTHER). Functions: MIN, MAX, ROUND.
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
    { key: 'other', label: 'Other Allowance' }
  ];
  const DEFAULT_TEMPLATE = { basic: 'GROSS * 50%', da: '0', hra: 'BASIC * 40%', conveyance: '0', medical: '0', lta: 'BASIC * 15.625%', special: 'BALANCE', other: '0' };
  const FUNCS = { MIN: Math.min, MAX: Math.max, ROUND: (x, d) => { const f = 10 ** (d || 0); return Math.round(x * f) / f; } };

  function tokenize(src) {
    const out = [];
    const re = /\s*(?:(\d+(?:\.\d+)?|\.\d+)|([A-Za-z_][A-Za-z_0-9]*)|(.))/gy;
    let m;
    const text = String(src);
    re.lastIndex = 0;
    while (re.lastIndex < text.length && (m = re.exec(text))) {
      if (m[1] !== undefined) out.push({ t: 'num', v: Number(m[1]) });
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
  function validateTemplate(formulas) {
    const errors = [];
    const balances = COMPONENTS.filter((c) => isBalance(formulas[c.key]));
    if (balances.length > 1) errors.push('Only one component can be BALANCE.');
    const vars = { GROSS: 50000, CTC: 600000 };
    for (const c of COMPONENTS) {
      const f = formulas[c.key];
      if (isBalance(f)) continue;
      try { vars[c.key.toUpperCase()] = evaluate(f || '0', vars); } catch (e) { errors.push(`${c.label}: ${e.message}.`); vars[c.key.toUpperCase()] = 0; }
    }
    return errors;
  }

  // Components for a given monthly gross.
  function fromGross(gross, formulas) {
    const vars = { GROSS: gross, CTC: 0 };
    const salary = {};
    let balanceKey = null;
    for (const c of COMPONENTS) {
      const f = formulas[c.key];
      if (isBalance(f)) { balanceKey = c.key; continue; }
      salary[c.key] = Math.max(0, Math.round(evaluate(f || '0', vars)));
      vars[c.key.toUpperCase()] = salary[c.key];
    }
    const used = COMPONENTS.reduce((s, c) => s + (c.key === balanceKey ? 0 : salary[c.key]), 0);
    if (balanceKey) salary[balanceKey] = Math.round(gross) - used;
    return salary;
  }

  // Employer contributions on top of gross, used to go from CTC to gross.
  function employerCost(salary, opts) {
    const gross = COMPONENTS.reduce((s, c) => s + (salary[c.key] || 0), 0);
    const pfWages = (salary.basic || 0) + (salary.da || 0);
    const pf = opts.pfApplicable === false ? 0 : Math.round((opts.pfOnActual ? pfWages : Math.min(pfWages, opts.pfCeiling || 15000)) * 0.12);
    const esi = opts.esiApplicable !== false && gross <= (opts.esiCeiling || 21000) ? Math.ceil(gross * (opts.esiErRate || 3.25) / 100) : 0;
    const gratuity = opts.ctcIncludesGratuity ? Math.round(pfWages * 0.0481) : 0;
    return { pf, esi, gratuity, total: pf + esi + gratuity };
  }

  // What the employee pays from gross (PT and TDS depend on state/tax and are left out).
  function employeeShare(salary, opts) {
    const gross = COMPONENTS.reduce((s, c) => s + (salary[c.key] || 0), 0);
    const pfWages = (salary.basic || 0) + (salary.da || 0);
    const pf = opts.pfApplicable === false ? 0 : Math.round((opts.pfOnActual ? pfWages : Math.min(pfWages, opts.pfCeiling || 15000)) * 0.12);
    const esi = opts.esiApplicable !== false && gross <= (opts.esiCeiling || 21000) ? Math.ceil(gross * (opts.esiEeRate || 0.75) / 100) : 0;
    return { pf, esi, total: pf + esi };
  }

  /**
   * total: monthly gross (totalType 'gross') or annual CTC (totalType 'ctc').
   * Returns { salary, gross, employer, ctcAnnual, errors }.
   */
  function compute({ total, totalType = 'gross', formulas = DEFAULT_TEMPLATE, opts = {} }) {
    const errors = validateTemplate(formulas);
    if (errors.length) return { salary: {}, gross: 0, employer: { pf: 0, esi: 0, gratuity: 0, total: 0 }, employee: { pf: 0, esi: 0, total: 0 }, netMonthly: 0, ctcAnnual: 0, errors };
    total = Number(total) || 0;
    let gross;
    if (totalType === 'ctc') {
      // Monthly cost rises with gross, so find the gross by halving the range.
      let lo = 0, hi = total / 12;
      for (let k = 0; k < 60; k++) {
        const mid = (lo + hi) / 2;
        const s = safeFromGross(mid, formulas);
        const cost = (mid + employerCost(s, opts).total) * 12;
        if (cost > total) hi = mid; else lo = mid;
      }
      gross = Math.floor(lo);
    } else gross = Math.round(total);
    let salary;
    try { salary = fromGross(gross, formulas); } catch (e) { return { salary: {}, gross: 0, employer: { pf: 0, esi: 0, gratuity: 0, total: 0 }, ctcAnnual: 0, errors: [e.message] }; }
    const balanceKey = COMPONENTS.find((c) => isBalance(formulas[c.key]));
    if (balanceKey && salary[balanceKey.key] < 0) errors.push(`The other components add up to more than the total — ${balanceKey.label} would be ₹${salary[balanceKey.key]}.`);
    const sum = COMPONENTS.reduce((s, c) => s + (salary[c.key] || 0), 0);
    if (!balanceKey && totalType === 'gross' && sum !== gross) errors.push(`Components add up to ₹${sum}, not the total ₹${gross}. Set one component to BALANCE.`);
    const employer = employerCost(salary, opts);
    const employee = employeeShare(salary, opts);
    return { salary, gross: sum, employer, employee, netMonthly: sum - employee.total, ctcAnnual: (sum + employer.total) * 12, errors };
  }
  function safeFromGross(g, f) { try { return fromGross(g, f); } catch (e) { return {}; } }

  // Full picture for a fixed set of components (no formulas).
  function describe(salary, opts = {}) {
    const formulas = {};
    for (const c of COMPONENTS) formulas[c.key] = String(Math.round(Number(salary[c.key]) || 0));
    const total = COMPONENTS.reduce((s, c) => s + (Number(formulas[c.key]) || 0), 0);
    return compute({ total, formulas, opts });
  }

  return { COMPONENTS, DEFAULT_TEMPLATE, evaluate, validateTemplate, compute, describe, isBalance };
}));
