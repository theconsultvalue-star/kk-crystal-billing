// Joining and exit document packs, and sending them by email / WhatsApp.
//
// Email goes through Brevo's HTTPS API (free plan, no card) because free
// hosting such as Render blocks normal mail (SMTP) ports. Set on the host:
//   BREVO_API_KEY   — from Brevo → SMTP & API → API keys
//   MAIL_FROM       — a sender address verified in Brevo
//   MAIL_FROM_NAME  — optional display name
// Without them, the app opens the user's own email app instead (mailto:),
// with the same To/CC, subject, message and a secure download link.
//
// WhatsApp: free automatic sending isn't available (Meta charges per business
// message), so the app opens WhatsApp (web or phone) with the message and the
// download link filled in; the HR person presses Send.

const PACKS = {
  joining: { title: 'Joining documents', docs: ['offer', 'appointment', 'nda'] },
  exit: { title: 'Exit documents', docs: ['relieving', 'experience', 'exit_undertaking', 'fnf'] },
  // Any mix: letters, salary structure, F&F and the employee's uploaded documents.
  custom: { title: 'Choose documents', docs: [] }
};
const DOC_TITLES = { fnf: 'Full & Final Settlement Statement', salary_structure: 'Salary Structure' };

// Kinds of documents kept on file for an employee, and when they're usually collected.
const FILE_TYPES = [
  { key: 'photo', label: 'Photograph', stage: 'joining' },
  { key: 'aadhaar', label: 'Aadhaar card', stage: 'joining' },
  { key: 'pan', label: 'PAN card', stage: 'joining' },
  { key: 'address_proof', label: 'Address proof', stage: 'joining' },
  { key: 'bank_proof', label: 'Bank proof (cancelled cheque / passbook)', stage: 'joining' },
  { key: 'education', label: 'Education certificate', stage: 'joining' },
  { key: 'prev_employment', label: 'Previous employer relieving / experience letter', stage: 'joining' },
  { key: 'resume', label: 'Resume', stage: 'joining' },
  { key: 'signed_offer', label: 'Signed offer letter', stage: 'joining' },
  { key: 'signed_appointment', label: 'Signed appointment letter', stage: 'joining' },
  { key: 'signed_nda', label: 'Signed NDA', stage: 'joining' },
  { key: 'pf_forms', label: 'PF / ESI forms (Form 2, 11 etc.)', stage: 'joining' },
  { key: 'resignation', label: 'Resignation letter', stage: 'exit' },
  { key: 'signed_exit_undertaking', label: 'Signed exit undertaking', stage: 'exit' },
  { key: 'clearance', label: 'No-dues / clearance form', stage: 'exit' },
  { key: 'signed_fnf', label: 'Signed F&F statement', stage: 'exit' },
  { key: 'other', label: 'Other', stage: 'other' }
];

const emailConfigured = () => !!(process.env.BREVO_API_KEY && process.env.MAIL_FROM);

/** Indian mobile → digits with country code, for wa.me links. */
function waNumber(phone) {
  let d = String(phone || '').replace(/\D/g, '');
  if (d.startsWith('0')) d = d.replace(/^0+/, '');
  if (d.length === 10) d = `91${d}`;
  return d.length >= 11 && d.length <= 15 ? d : '';
}

function waUrl(phone, text) {
  const n = waNumber(phone);
  return `https://wa.me/${n}?text=${encodeURIComponent(text)}`;
}

function mailtoUrl({ to, cc, subject, text }) {
  const q = [`subject=${encodeURIComponent(subject)}`, `body=${encodeURIComponent(text)}`];
  if (cc) q.unshift(`cc=${encodeURIComponent(cc)}`);
  return `mailto:${encodeURIComponent(to || '')}?${q.join('&')}`;
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const splitEmails = (v) => String(v || '').split(/[,;\s]+/).filter(Boolean);

/** Send through Brevo. Returns { sent: true } or throws with a readable reason. */
async function sendEmail({ to, toName, cc, replyTo, subject, text, attachments }) {
  const body = {
    sender: { email: process.env.MAIL_FROM, name: process.env.MAIL_FROM_NAME || 'HR' },
    to: [{ email: to, name: toName || undefined }],
    subject,
    htmlContent: `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5">${escapeHtml(text).replace(/\n/g, '<br>')}</div>`,
    textContent: text,
    attachment: attachments.map((a) => ({ name: a.name, content: a.buffer.toString('base64') }))
  };
  const ccList = splitEmails(cc).filter((e) => e.toLowerCase() !== to.toLowerCase());
  if (ccList.length) body.cc = ccList.map((email) => ({ email }));
  if (replyTo) body.replyTo = { email: replyTo };
  const res = await fetch(process.env.BREVO_API_URL || 'https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': process.env.BREVO_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    let msg = `${res.status}`;
    try { const j = await res.json(); msg = j.message || msg; } catch (e) { /* not json */ }
    throw new Error(`Email service refused the message: ${msg}`);
  }
  return { sent: true };
}

module.exports = { FILE_TYPES, PACKS, DOC_TITLES, emailConfigured, waNumber, waUrl, mailtoUrl, sendEmail, escapeHtml };
