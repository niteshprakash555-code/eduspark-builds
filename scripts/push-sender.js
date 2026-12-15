'use strict';
/*
 * Eduspark bug-report push sender.
 *
 * Runs in GitHub Actions (public builds repo, free minutes) on a schedule. Authenticates to Google with
 * Workload Identity Federation (no key file), reads the open bug reports straight from Firestore, and sends a
 * Web Push to every subscription the panel stored in panel_push. The panel page does not need to be open.
 *
 * State: panel_push_state/sender holds lastTicket, so each report is pushed once.
 * Self test: SELF_TEST=true sends one clearly-labelled notification and does not touch the state document.
 */
const webpush = require('web-push');

const PROJECT = 'project-96870c72-0f46-47e8-855';
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
const TOKEN = process.env.GCP_ACCESS_TOKEN;
const SELF_TEST = String(process.env.SELF_TEST || '').toLowerCase() === 'true';

if (!TOKEN) { console.error('missing GCP_ACCESS_TOKEN'); process.exit(1); }
for (const k of ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT']) {
  if (!process.env[k]) { console.error('missing ' + k); process.exit(1); }
}
webpush.setVapidDetails(process.env.VAPID_SUBJECT, process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);

function fv(fields, key) {
  const v = fields && fields[key];
  if (!v) return undefined;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  return undefined;
}

async function http(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch (e) { parsed = { raw: text.slice(0, 300) }; }
  return { status: res.status, body: parsed };
}

function ticketNumber(raw) {
  const digits = String(raw == null ? '' : raw).replace(/[^0-9]/g, '');
  return digits ? Number(digits) : 0;
}

async function listSubscriptions() {
  const { status, body } = await http('GET', `${BASE}/panel_push?pageSize=100`);
  if (status !== 200) { console.error('panel_push read failed', status, JSON.stringify(body).slice(0, 300)); return []; }
  const docs = body.documents || [];
  return docs.map((d) => ({
    id: d.name.split('/').pop(),
    endpoint: fv(d.fields, 'endpoint'),
    p256dh: fv(d.fields, 'p256dh'),
    auth: fv(d.fields, 'auth'),
    on: fv(d.fields, 'on'),
    ua: fv(d.fields, 'ua') || '',
  })).filter((s) => s.endpoint && s.p256dh && s.auth && s.on !== false);
}

async function readState() {
  const { status, body } = await http('GET', `${BASE}/panel_push_state/sender`);
  if (status === 404) return { lastTicket: 0, exists: false };
  if (status !== 200) { console.error('state read failed', status); return { lastTicket: 0, exists: false }; }
  return { lastTicket: fv(body.fields, 'lastTicket') || 0, exists: true };
}

async function writeState(lastTicket) {
  const url = `${BASE}/panel_push_state/sender?updateMask.fieldPaths=lastTicket&updateMask.fieldPaths=at`;
  const { status, body } = await http('PATCH', url, {
    fields: { lastTicket: { integerValue: String(lastTicket) }, at: { timestampValue: new Date().toISOString() } },
  });
  if (status !== 200) console.error('state write failed', status, JSON.stringify(body).slice(0, 300));
  return status;
}

async function listReports() {
  const { status, body } = await http('GET', `${BASE}/bug_reports?pageSize=200`);
  if (status !== 200) { console.error('bug_reports read failed', status, JSON.stringify(body).slice(0, 300)); return []; }
  return (body.documents || []).map((d) => ({
    id: d.name.split('/').pop(),
    ticket: fv(d.fields, 'ticket') || d.name.split('/').pop(),
    title: fv(d.fields, 'title') || '',
    text: fv(d.fields, 'text') || '',
    status: fv(d.fields, 'status') || '',
    createdAt: fv(d.fields, 'createdAt') || 0,
    n: ticketNumber(fv(d.fields, 'ticket') || d.name.split('/').pop()),
  }));
}

async function deliver(sub, payload) {
  try {
    const r = await webpush.sendNotification(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      JSON.stringify(payload),
      { TTL: 86400, urgency: 'high' }
    );
    console.log(`  ${sub.id}: accepted ${r.statusCode}`);
    return { ok: true };
  } catch (e) {
    const code = e.statusCode || 0;
    const detail = (e.body || e.message || '').toString().slice(0, 200);
    console.log(`  ${sub.id}: failed ${code} ${detail}`);
    return { ok: false, gone: code === 404 || code === 410 };
  }
}

async function deleteSubscription(id) {
  const { status } = await http('DELETE', `${BASE}/panel_push/${id}`);
  console.log(`  dropped dead subscription ${id} (${status})`);
}

(async () => {
  const subs = await listSubscriptions();
  console.log(`subscriptions: ${subs.length} (${subs.map((s) => s.id).join(', ') || 'none'})`);
  if (!subs.length) { console.log('nothing to push to; exiting'); return; }

  if (SELF_TEST) {
    const payload = {
      title: 'Push sender is live',
      body: 'Scheduled check reached this device. New bug reports will arrive here.',
      url: '/#/bugs', tag: 'ep-selftest',
    };
    let ok = 0;
    for (const s of subs) {
      const r = await deliver(s, payload);
      if (r.ok) ok++;
      else if (r.gone) await deleteSubscription(s.id);   // 410/404: the browser dropped it, stop pushing to a dead endpoint
    }
    console.log(`self test: ${ok}/${subs.length} accepted`);
    if (!ok) process.exit(1);
    return;
  }

  const state = await readState();
  const reports = await listReports();
  console.log(`state lastTicket=${state.lastTicket} (exists=${state.exists}); reports in collection: ${reports.length}`);

  const fresh = reports.filter((r) => r.n > state.lastTicket).sort((a, b) => a.n - b.n);
  if (!fresh.length) { console.log('no new reports; nothing sent'); return; }

  let sent = 0, failed = 0;
  for (const r of fresh) {
    const body = [r.title, r.text].filter(Boolean).join(' - ').slice(0, 140) || 'A student sent a report.';
    const payload = { title: `New bug report ${r.ticket}`, body, url: '/#/bugs', tag: `ep-${r.n}` };
    // Public repo: the Actions log is world-readable, so the report's own words never go into it.
    console.log(`report ${r.ticket}: sending (${body.length} chars)`);
    for (const s of subs) {
      const res = await deliver(s, payload);
      if (res.ok) sent++; else { failed++; if (res.gone) await deleteSubscription(s.id); }
    }
  }
  const top = Math.max(...fresh.map((r) => r.n));
  await writeState(top);
  console.log(`sent ${sent}, failed ${failed}; watermark -> ${top}`);
  if (sent === 0 && failed > 0) process.exit(1);
})().catch((e) => { console.error('fatal', e && e.stack || e); process.exit(1); });
