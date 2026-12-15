require('dotenv').config();
const express = require('express');
const nodemailer = require('nodemailer');
const { ImapFlow } = require('imapflow');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const { EMAIL_USER, EMAIL_PASS, FROM_NAME = '', SMTP_HOST = 'smtp.gmail.com', SMTP_PORT = 465,
  IMAP_HOST = 'imap.gmail.com', IMAP_PORT = 993, PORT = 3000 } = process.env;
const ON_VERCEL = !!process.env.VERCEL;
// Vercel's filesystem is read-only except /tmp (ephemeral: data may reset between cold starts).
const DB = process.env.DB_PATH || (ON_VERCEL ? '/tmp/data.json' : 'data.json');

const defaults = {
  templates: {
    initial: { subject: 'Quick question, {{name}}', body: 'Hi {{name}},\n\nI wanted to reach out about...\n\nBest,\n' + FROM_NAME },
    followup: { subject: 'Re: Quick question, {{name}}', body: 'Hi {{name}},\n\nJust following up on my earlier note. Happy to answer any questions.\n\nBest,\n' + FROM_NAME },
  },
  contacts: [],
};
// Storage: Vercel Blob when BLOB_READ_WRITE_TOKEN is set (persistent, shared across serverless
// instances), otherwise a local JSON file.
const USE_BLOB = !!process.env.BLOB_READ_WRITE_TOKEN;
const BLOB_KEY = 'mailflow/data.json';
const withDefaults = (d) => ({ ...structuredClone(defaults), ...d });
const loadFile = () => {
  try { if (fs.existsSync(DB)) return withDefaults(JSON.parse(fs.readFileSync(DB, 'utf8'))); }
  catch (e) { console.error('Could not read', DB, '-', e.message); }
  return structuredClone(defaults);
};
async function load() {
  if (!USE_BLOB) return loadFile();
  const { get } = require('@vercel/blob');
  const r = await get(BLOB_KEY, { access: 'private', useCache: false });
  if (!r || r.statusCode !== 200) return structuredClone(defaults);
  return withDefaults(JSON.parse(await new Response(r.stream).text()));
}
async function save(d) {
  if (USE_BLOB) {
    const { put } = require('@vercel/blob');
    await put(BLOB_KEY, JSON.stringify(d), { access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json', cacheControlMaxAge: 60 });
    return;
  }
  try { fs.writeFileSync(DB, JSON.stringify(d, null, 2)); } catch (e) { console.error('Could not save data:', e.message); }
}
let db = USE_BLOB ? structuredClone(defaults) : loadFile();

const transporter = nodemailer.createTransport({
  host: SMTP_HOST, port: +SMTP_PORT, secure: +SMTP_PORT === 465,
  auth: { user: EMAIL_USER, pass: EMAIL_PASS },
});

// Function replacers so '$' sequences in names/emails are not treated as replacement patterns.
const fill = (t, c) => String(t || '').replace(/{{\s*name\s*}}/g, () => c.name || 'there').replace(/{{\s*email\s*}}/g, () => c.email);
const nameFromEmail = (e) => e.split('@')[0].replace(/[._-]+/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());

async function sendMail(contact, kind) {
  const tpl = db.templates[kind];
  const id = `<${crypto.randomUUID()}@${EMAIL_USER.split('@')[1]}>`;
  const opts = {
    from: FROM_NAME ? `"${FROM_NAME}" <${EMAIL_USER}>` : EMAIL_USER,
    to: contact.email, subject: fill(tpl.subject, contact), text: fill(tpl.body, contact), messageId: id,
  };
  if (kind === 'followup' && contact.messageIds.length) { // keep it in the same thread
    opts.inReplyTo = contact.messageIds[0];
    opts.references = contact.messageIds.join(' ');
  }
  await transporter.sendMail(opts);
  contact.messageIds.push(id);
  return new Date().toISOString();
}

let checking = null;
async function checkReplies() { // single-flight: the timer and the button must not overlap
  if (!checking) checking = doCheckReplies().finally(() => { checking = null; });
  return checking;
}

async function doCheckReplies() {
  const waiting = db.contacts.filter((c) => !c.repliedAt && c.sentAt);
  if (!waiting.length) return 0;
  const client = new ImapFlow({ host: IMAP_HOST, port: +IMAP_PORT, secure: true, auth: { user: EMAIL_USER, pass: EMAIL_PASS }, logger: false });
  let found = 0;
  client.on('error', (e) => console.error('IMAP error:', e.message));
  await client.connect();
  const lock = await client.getMailboxLock('INBOX');
  try {
    const since = new Date(Math.min(...waiting.map((c) => new Date(c.sentAt))) - 864e5);
    for await (const msg of client.fetch({ since }, { envelope: true, headers: ['references'] })) {
      const from = (msg.envelope.from?.[0]?.address || '').toLowerCase();
      const refs = (msg.envelope.inReplyTo || '') + ' ' + (msg.headers ? msg.headers.toString() : '');
      for (const c of waiting) {
        if (c.repliedAt) continue;
        const threaded = c.messageIds.some((id) => refs.includes(id));
        const fromThem = from === c.email.toLowerCase() && new Date(msg.envelope.date) > new Date(c.sentAt);
        if (threaded || fromThem) { c.repliedAt = new Date(msg.envelope.date).toISOString(); found++; }
      }
    }
  } finally { lock.release(); await client.logout().catch(() => {}); }
  if (found) await save(db);
  return found;
}

const app = express();
app.use(express.json());
// With Blob storage, refresh state from the store on every API request (other instances may have written).
app.use('/api', (req, res, next) => {
  if (!USE_BLOB) return next();
  load().then((d) => { db = d; next(); }).catch((e) => { console.error(e); res.status(500).json({ error: 'Storage error: ' + e.message }); });
});
const PUBLIC = path.join(__dirname, 'public');
app.use(express.static(PUBLIC));
app.get('/', (req, res) => res.sendFile(path.join(PUBLIC, 'index.html')));
const safe = (fn) => (req, res) => Promise.resolve().then(() => fn(req, res))
  .catch((e) => { console.error(e); res.status(500).json({ error: e.message }); });
// Handlers that send/receive mail also need credentials.
const wrap = (fn) => safe((req, res) => {
  if (!EMAIL_USER || !EMAIL_PASS) throw new Error('Server is missing EMAIL_USER / EMAIL_PASS environment variables.');
  return fn(req, res);
});

app.get('/api/state', (req, res) => res.json({ ...db, sender: EMAIL_USER }));

app.put('/api/templates', safe(async (req, res) => {
  const t = req.body || {};
  const ok = ['initial', 'followup'].every((k) => t[k] && typeof t[k].subject === 'string' && typeof t[k].body === 'string');
  if (!ok) return res.status(400).json({ error: 'Invalid drafts.' });
  db.templates = { initial: { subject: t.initial.subject, body: t.initial.body }, followup: { subject: t.followup.subject, body: t.followup.body } };
  await save(db); res.json({ ok: true });
}));

app.post('/api/send', wrap(async (req, res) => {
  const email = (req.body.email || '').trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
  const contact = { id: crypto.randomUUID(), email, name: (req.body.name || '').trim() || nameFromEmail(email), messageIds: [], sentAt: null, followupAt: null, repliedAt: null };
  contact.sentAt = await sendMail(contact, 'initial');
  db.contacts.unshift(contact); await save(db);
  res.json(contact);
}));

app.post('/api/followup/:id', wrap(async (req, res) => {
  const c = db.contacts.find((x) => x.id === req.params.id);
  if (!c) return res.status(404).json({ error: 'Contact not found.' });
  if (c.repliedAt) return res.status(400).json({ error: 'They already replied.' });
  c.followupAt = await sendMail(c, 'followup'); await save(db);
  res.json(c);
}));

app.post('/api/check-replies', wrap(async (req, res) => res.json({ newReplies: await checkReplies(), contacts: db.contacts })));

app.delete('/api/contacts/:id', safe(async (req, res) => { db.contacts = db.contacts.filter((c) => c.id !== req.params.id); await save(db); res.json({ ok: true }); }));

if (!EMAIL_USER || !EMAIL_PASS) {
  console.error('Missing EMAIL_USER / EMAIL_PASS. Copy .env.example to .env (or set them in Vercel project settings).');
  if (!ON_VERCEL) process.exit(1);
}
module.exports = app;
if (require.main === module) { // local run; on Vercel the app is exported and the frontend polls for replies
  setInterval(() => checkReplies().catch((e) => console.error('Reply check failed:', e.message)), 2 * 60 * 1000);
  app.listen(PORT, () => console.log(`MailFlow running at http://localhost:${PORT}`));
}
