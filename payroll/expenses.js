// Reimbursement claims: read the text recognised from a receipt / UPI
// screenshot, suggest amount, date, merchant and expense category, and learn
// from every approved claim so the same merchant is recognised next time.
// Pure functions — no I/O — so the rules are unit-testable.

// Categories, with the ledger the accountant would usually book them to.
const CATEGORIES = [
  { key: 'local_conveyance', label: 'Local conveyance (cab / auto / metro)', ledger: 'Conveyance Expenses' },
  { key: 'travel', label: 'Travel — outstation (air / rail / bus)', ledger: 'Travelling Expenses' },
  { key: 'accommodation', label: 'Hotel / accommodation', ledger: 'Travelling Expenses' },
  { key: 'fuel', label: 'Fuel', ledger: 'Vehicle Running Expenses' },
  { key: 'food', label: 'Food & meals', ledger: 'Staff Welfare Expenses' },
  { key: 'client_entertainment', label: 'Client meeting / entertainment', ledger: 'Business Promotion Expenses' },
  { key: 'mobile_internet', label: 'Mobile & internet', ledger: 'Telephone & Internet Expenses' },
  { key: 'office_supplies', label: 'Office supplies & stationery', ledger: 'Printing & Stationery' },
  { key: 'courier', label: 'Courier & postage', ledger: 'Postage & Courier' },
  { key: 'repairs', label: 'Repairs & maintenance', ledger: 'Repairs & Maintenance' },
  { key: 'medical', label: 'Medical', ledger: 'Staff Welfare Expenses' },
  { key: 'training', label: 'Training, books & courses', ledger: 'Training Expenses' },
  { key: 'other', label: 'Other', ledger: 'Miscellaneous Expenses' }
];
const CATEGORY_KEYS = CATEGORIES.map((c) => c.key);
const categoryOf = (key) => CATEGORIES.find((c) => c.key === key) || CATEGORIES[CATEGORIES.length - 1];

// Built-in keyword rules, used when nothing has been learned yet.
const RULES = [
  ['local_conveyance', /\b(uber|ola|rapido|meru|blu ?smart|namma yatri|auto ?rickshaw|cab ride|metro|dmrc|bmrcl|mmrda|parking|toll|fastag)\b/i],
  ['travel', /\b(irctc|indigo|air ?india|vistara|akasa|spicejet|makemytrip|goibibo|cleartrip|ixigo|redbus|abhibus|pnr|boarding pass|flight|train ticket|e-?ticket|bus ticket)\b/i],
  ['accommodation', /\b(hotel|oyo|treebo|fabhotels?|lodge|guest ?house|resort|room night|check-?in|check-?out|airbnb)\b/i],
  ['fuel', /\b(petrol|diesel|fuel|hpcl|bpcl|iocl|indian oil|bharat petroleum|hindustan petroleum|shell|nayara|reliance bp|jio-?bp|cng|litres?|ltrs?)\b/i],
  ['client_entertainment', /\b(client meeting|business meeting|entertainment|gift)\b/i],
  ['food', /\b(swiggy|zomato|eatsure|restaurant|cafe|caf[eé]|dhaba|hotel food|canteen|meals?|lunch|dinner|breakfast|starbucks|mcdonald|domino|kfc|pizza|biryani|thali|dosa|idli|paneer|roti|naan|snacks|sweets|chai|tea|coffee|bakery|food)\b/i],
  ['mobile_internet', /\b(airtel|jio|vodafone|vi postpaid|\bvi\b|bsnl|act fibernet|hathway|broadband|recharge|postpaid|prepaid|data pack|wifi|internet bill)\b/i],
  ['courier', /\b(courier|dtdc|blue ?dart|delhivery|india post|speed post|professional couriers|shiprocket|dunzo|porter|ecom express|xpressbees)\b/i],
  ['office_supplies', /\b(stationery|stationary|printer|cartridge|toner|paper|xerox|photocopy|print(ing)?|pen drive|office supplies|a4)\b/i],
  ['repairs', /\b(repair|service charge|servicing|maintenance|spare parts?|plumber|electrician|carpenter)\b/i],
  ['medical', /\b(pharmacy|medical|chemist|apollo|medplus|netmeds|1mg|pharmeasy|hospital|clinic|diagnostic|lab test|doctor)\b/i],
  ['training', /\b(udemy|coursera|course|training|seminar|workshop|book ?store|books?|exam fee|certification)\b/i]
];

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n) => String(n).padStart(2, '0');

function validDate(y, m, d) {
  if (y < 100) y += 2000;
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 2000 || y > 2100) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

function extractDate(text) {
  const t = text.replace(/,/g, ' ');
  let m;
  // 12 Nov 2026 / 12-Nov-26 / 12th November, 2026
  const re1 = /\b(\d{1,2})(?:st|nd|rd|th)?[\s\-/.]*(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*[\s\-/.']*(\d{2,4})\b/gi;
  while ((m = re1.exec(t))) { const d = validDate(Number(m[3]), MONTHS[m[2].toLowerCase()], Number(m[1])); if (d) return d; }
  // Nov 12, 2026
  const re2 = /\b(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?\s+(\d{4})\b/gi;
  while ((m = re2.exec(t))) { const d = validDate(Number(m[3]), MONTHS[m[1].toLowerCase()], Number(m[2])); if (d) return d; }
  // 2026-11-12
  const re3 = /\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/g;
  while ((m = re3.exec(t))) { const d = validDate(Number(m[1]), Number(m[2]), Number(m[3])); if (d) return d; }
  // 12/11/2026 or 12-11-26 (Indian day-first)
  const re4 = /\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\b/g;
  while ((m = re4.exec(t))) { const d = validDate(Number(m[3]), Number(m[2]), Number(m[1])); if (d) return d; }
  return null;
}

// OCR often turns ₹ into %, 2, Z, X or F — accept those just before a number.
const NUM = '(\\d{1,3}(?:,\\d{2,3})+(?:\\.\\d{1,2})?|\\d+(?:\\.\\d{1,2})?)';
const toNum = (s) => Number(String(s).replace(/,/g, ''));

function extractAmount(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const plausible = (n) => n > 0 && n < 10000000;
  // 1. Lines that state the total / amount paid (or the number on the next line).
  const KEY = /(grand\s*total|total\s*(amount|payable|paid)?|net\s*(amount|payable)|amount\s*(paid|payable)?|paid|bill\s*amount|you\s*paid|debited|fare|to\s*pay)/i;
  const SKIP = /(sub\s*total|tax|gst|cgst|sgst|igst|discount|saved|savings|tip|round\s*off|balance|cashback|items?:?\s*\d)/i;
  let best = null;
  lines.forEach((line, i) => {
    if (!KEY.test(line) || SKIP.test(line)) return;
    const nums = [...line.matchAll(new RegExp(NUM, 'g'))].map((m) => toNum(m[1])).filter(plausible);
    const next = lines[i + 1] && !KEY.test(lines[i + 1]) ? [...lines[i + 1].matchAll(new RegExp(NUM, 'g'))].map((m) => toNum(m[1])).filter(plausible) : [];
    const cand = nums.length ? nums[nums.length - 1] : next[0];
    const weight = /grand|net|amount\s*paid|you\s*paid|total\s*(amount|payable)/i.test(line) ? 3 : /total/i.test(line) ? 2 : 1;
    if (cand && (!best || weight > best.weight || (weight === best.weight && cand > best.value))) best = { value: cand, weight };
  });
  if (best) return best.value;
  // 2. Numbers with a currency marker (₹, Rs, INR, or OCR look-alikes).
  const cur = [...text.matchAll(new RegExp(`(?:₹|rs\\.?|inr|[%z])\\s*${NUM}`, 'gi'))].map((m) => toNum(m[1])).filter(plausible);
  if (cur.length) return Math.max(...cur);
  // 3. A big standalone amount on its own line (UPI apps show "₹250" large).
  const solo = lines.map((l) => l.replace(/^[^\d]{0,2}/, '')).filter((l) => new RegExp(`^${NUM}$`).test(l)).map(toNum)
    .filter((n) => plausible(n) && !(n >= 1e9));
  if (solo.length) return solo[0];
  return null;
}

function extractUpiRef(text) {
  const m = text.match(/(?:utr|upi\s*(?:ref(?:erence)?|transaction)\s*(?:no|id|number)?|transaction\s*(?:id|no|ref)|ref(?:erence)?\s*(?:no|id))[\s.:#-]*([A-Z0-9]{10,25})/i);
  if (m && /\d{6,}/.test(m[1])) return m[1].toUpperCase();
  const twelve = text.match(/\b\d{12}\b/);
  return twelve ? twelve[0] : null;
}

function extractGstin(text) {
  const m = text.toUpperCase().replace(/O(?=\d)/g, '0').match(/\b\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/);
  return m ? m[0] : null;
}

const NOISE_LINE = /^(tax\s*invoice|invoice|receipt|bill|cash\s*memo|original|duplicate|payment\s*(successful|completed|done)|paid\s*successfully|transaction\s*(successful|details)|completed|success(ful)?|upi|google\s*pay|phonepe|paytm|bhim|gpay|amazon\s*pay|share|done|view details|thank\s*you.*|welcome.*|\W*)$/i;

function cleanName(s) {
  return s.replace(/[|_*~`"]/g, ' ').replace(/\s+/g, ' ').replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9.)]+$/g, '').trim();
}

function extractMerchant(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  // UPI screenshots: "Paid to X", "To: X", "Payment to X", "Sent to X".
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(?:paid\s*to|payment\s*to|sent\s*to|to\b|merchant|payee)\s*[:\-]?\s*(.*)$/i);
    if (m) {
      const name = cleanName(m[1] || lines[i + 1] || '');
      if (name && /[a-z]{3,}/i.test(name) && !/^\d/.test(name)) return name.slice(0, 80);
    }
  }
  // Bills: the first line that reads like a name.
  for (const line of lines.slice(0, 8)) {
    if (NOISE_LINE.test(line)) continue;
    if (/\d{3,}|@|www\.|https?:|gstin|ph(one)?[:.]|mob|date|time|^\d/i.test(line)) continue;
    const name = cleanName(line);
    if (name.replace(/[^a-z]/gi, '').length >= 4) return name.slice(0, 80);
  }
  return null;
}

// "Uber India Systems Pvt. Ltd." and "UBER" → "uber"
const STOP = new Set(['pvt', 'private', 'ltd', 'limited', 'llp', 'india', 'the', 'and', 'co', 'company', 'services', 'service', 'systems', 'technologies', 'tech', 'enterprises', 'store', 'stores', 'mart', 'shop', 'm', 's', 'ms', 'and']);
function merchantKey(name) {
  if (!name) return '';
  const words = name.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w && !STOP.has(w));
  return words.slice(0, 3).join(' ');
}

// Distinctive words of a receipt, used to recognise a similar screenshot again.
const TOKEN_STOP = new Set(['total', 'amount', 'paid', 'date', 'time', 'bill', 'invoice', 'receipt', 'thank', 'thanks', 'visit', 'again', 'payment', 'successful', 'transaction', 'upi', 'from', 'with', 'your', 'this', 'that', 'have', 'will', 'qty', 'rate', 'price', 'item', 'items', 'cash', 'card', 'gstin', 'cgst', 'sgst', 'igst', 'tax', 'subtotal', 'round', 'india', 'ltd', 'pvt', 'limited', 'number', 'details', 'bank', 'account', 'debited', 'credited', 'completed', 'share', 'done']);
function tokensOf(text) {
  const out = new Set();
  for (const w of String(text || '').toLowerCase().match(/[a-z]{4,}/g) || []) if (!TOKEN_STOP.has(w)) out.add(w);
  return [...out].slice(0, 40);
}

function ruleCategory(text) {
  // Most distinct matching words wins ("Hotel ..." bill listing thali and dosa = food).
  let best = null, bestN = 0;
  for (const [key, re] of RULES) {
    const words = new Set((text.match(new RegExp(re.source, 'gi')) || []).map((w) => w.toLowerCase()));
    if (words.size > bestN) { best = key; bestN = words.size; }
  }
  return best;
}

/**
 * Suggest claim details from OCR text, using what the company has learned.
 * memory: [{ merchantKey, merchantName, category, purposes: {employeeId: text}, purpose, tokens, count }]
 */
function analyse(ocrText, memory = [], employeeId = null) {
  const text = String(ocrText || '');
  const merchant = extractMerchant(text);
  const key = merchantKey(merchant);
  const out = {
    amount: extractAmount(text), date: extractDate(text), merchant, merchantKey: key,
    upiRef: extractUpiRef(text), gstin: extractGstin(text),
    category: null, purpose: '', source: null, confidence: 'low', note: ''
  };
  // 1. Same merchant approved before.
  let hit = key ? memory.find((m) => m.merchantKey === key) : null;
  // 1b. A vendor approved before whose name appears anywhere on the receipt.
  if (!hit) {
    const flat = ` ${text.toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `;
    hit = memory.filter((m) => m.merchantKey && m.merchantKey.length >= 3 && flat.includes(` ${m.merchantKey} `))
      .sort((a, b) => b.merchantKey.length - a.merchantKey.length)[0] || null;
    if (hit) { out.merchant = hit.merchantName || out.merchant; out.merchantKey = hit.merchantKey; }
  }
  if (hit) out.note = `Recognised ${hit.merchantName || merchant} from ${hit.count} earlier approved claim${hit.count > 1 ? 's' : ''}.`;
  // 2. A screenshot that looks like an earlier approved one.
  if (!hit) {
    const toks = new Set(tokensOf(text));
    let bestScore = 0;
    for (const m of memory) {
      if (!m.tokens || !m.tokens.length || !toks.size) continue;
      const overlap = m.tokens.filter((t) => toks.has(t)).length;
      const score = overlap / Math.min(toks.size, m.tokens.length);
      if (overlap >= 3 && score > bestScore) { bestScore = score; if (score >= 0.5) hit = m; }
    }
    if (hit) out.note = `Looks like earlier claims for ${hit.merchantName || 'this vendor'}.`;
  }
  if (hit) {
    out.category = hit.category;
    out.purpose = (employeeId && hit.purposes && hit.purposes[employeeId]) || hit.purpose || '';
    if (!out.merchant && hit.merchantName) { out.merchant = hit.merchantName; out.merchantKey = hit.merchantKey; }
    out.source = 'learned';
    out.confidence = 'high';
    return out;
  }
  // 3. Built-in keyword rules.
  const rule = ruleCategory(`${merchant || ''}\n${text}`);
  if (rule) { out.category = rule; out.source = 'rules'; out.confidence = 'medium'; out.note = 'Category guessed from the words on the receipt — please check.'; }
  else { out.category = 'other'; out.source = 'none'; out.note = 'Could not tell the expense type — please choose it.'; }
  return out;
}

/** Fold an approved claim into the company's memory (returns the new memory array). */
function learn(memory, claim) {
  const key = claim.merchantKey || merchantKey(claim.merchant);
  const toks = tokensOf(claim.ocrText);
  if (!key && toks.length < 3) return memory;
  const next = memory.slice();
  let rec = key ? next.find((m) => m.merchantKey === key) : null;
  if (!rec) {
    rec = { merchantKey: key, merchantName: claim.merchant || '', category: claim.category, purpose: '', purposes: {}, tokens: [], count: 0 };
    next.push(rec);
  }
  rec.category = claim.category; // latest decision wins, so corrections stick
  if (claim.merchant) rec.merchantName = claim.merchant;
  if (claim.purpose) { rec.purpose = claim.purpose; rec.purposes = { ...(rec.purposes || {}), [claim.employeeId]: claim.purpose }; }
  rec.tokens = [...new Set([...(rec.tokens || []), ...toks])].slice(-60);
  rec.count = (rec.count || 0) + 1;
  rec.lastUsed = new Date().toISOString();
  return next;
}

module.exports = {
  CATEGORIES, CATEGORY_KEYS, categoryOf,
  extractAmount, extractDate, extractMerchant, extractUpiRef, extractGstin, merchantKey, tokensOf,
  ruleCategory, analyse, learn
};
