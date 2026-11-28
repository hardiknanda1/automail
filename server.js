require('dotenv').config();
const express = require('express');
const nodemailer = require('nodemailer');
const { ImapFlow } = require('imapflow');
const fs = require('fs');
const crypto = require('crypto');

const { EMAIL_USER, EMAIL_PASS, FROM_NAME = '', SMTP_HOST = 'smtp.gmail.com', SMTP_PORT = 465,
  IMAP_HOST = 'imap.gmail.com', IMAP_PORT = 993, PORT = 3000 } = process.env;
const DB = 'data.json';

const defaults = {
  templates: {
    initial: { subject: 'Quick question, {{name}}', body: 'Hi {{name}},\n\nI wanted to reach out about...\n\nBest,\n' + FROM_NAME },
    followup: { subject: 'Re: Quick question, {{name}}', body: 'Hi {{name}},\n\nJust following up on my earlier note. Happy to answer any questions.\n\nBest,\n' + FROM_NAME },
  },
  contacts: [],
};
const load = () => (fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB, 'utf8')) : structuredClone(defaults));
const save = (d) => fs.writeFileSync(DB, JSON.stringify(d, null, 2));
let db = load();

const transporter = nodemailer.createTransport({
  host: SMTP_HOST, port: +SMTP_PORT, secure: +SMTP_PORT === 465,
  auth: { user: EMAIL_USER, pass: EMAIL_PASS },
});

const fill = (t, c) => t.replace(/{{\s*name\s*}}/g, c.name || 'there').replace(/{{\s*email\s*}}/g, c.email);
const nameFromEmail = (e) => e.split('@')[0].replace(/[._-]+/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());

async function sendMail(contact, kind) {
  const tpl = db.templates[kind];
  const id = `<${crypto.randomUUID()}@${EMAIL_USER.split('@')[1]}>`;
  const opts = {
    from: FROM_NAME ? `"${FROM_NAME}" <${EMAIL_USER}>` : EMAIL_USER,
    to: contact.email, subject: fill(tpl.subject, contact), text: fill(tpl.body, contact), messageId: id,
  };
  if (kind === 'followup') { // keep it in the same thread
    opts.inReplyTo = contact.messageIds[0];
    opts.references = contact.messageIds.join(' ');
  }
  await transporter.sendMail(opts);
  contact.messageIds.push(id);
  return new Date().toISOString();
}

async function checkReplies() {
  const waiting = db.contacts.filter((c) => !c.repliedAt && c.sentAt);
  if (!waiting.length) return 0;
  const client = new ImapFlow({ host: IMAP_HOST, port: +IMAP_PORT, secure: true, auth: { user: EMAIL_USER, pass: EMAIL_PASS }, logger: false });
  let found = 0;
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
  } finally { lock.release(); await client.logout(); }
  if (found) save(db);
  return found;
}

const app = express();
app.use(express.json());
app.use(express.static('public'));
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => { console.error(e); res.status(500).json({ error: e.message }); });

app.get('/api/state', (req, res) => res.json({ ...db, sender: EMAIL_USER }));

app.put('/api/templates', (req, res) => { db.templates = req.body; save(db); res.json({ ok: true }); });

app.post('/api/send', wrap(async (req, res) => {
  const email = (req.body.email || '').trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
  const contact = { id: crypto.randomUUID(), email, name: (req.body.name || '').trim() || nameFromEmail(email), messageIds: [], sentAt: null, followupAt: null, repliedAt: null };
  contact.sentAt = await sendMail(contact, 'initial');
  db.contacts.unshift(contact); save(db);
  res.json(contact);
}));

app.post('/api/followup/:id', wrap(async (req, res) => {
  const c = db.contacts.find((x) => x.id === req.params.id);
  if (!c) return res.status(404).json({ error: 'Contact not found.' });
  if (c.repliedAt) return res.status(400).json({ error: 'They already replied.' });
  c.followupAt = await sendMail(c, 'followup'); save(db);
  res.json(c);
}));

app.post('/api/check-replies', wrap(async (req, res) => res.json({ newReplies: await checkReplies(), contacts: db.contacts })));

app.delete('/api/contacts/:id', (req, res) => { db.contacts = db.contacts.filter((c) => c.id !== req.params.id); save(db); res.json({ ok: true }); });

if (!EMAIL_USER || !EMAIL_PASS) { console.error('Missing EMAIL_USER / EMAIL_PASS. Copy .env.example to .env first.'); process.exit(1); }
setInterval(() => checkReplies().catch((e) => console.error('Reply check failed:', e.message)), 2 * 60 * 1000);
app.listen(PORT, () => console.log(`MailFlow running at http://localhost:${PORT}`));
