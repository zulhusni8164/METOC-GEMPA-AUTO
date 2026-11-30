
'use strict';

const admin = require('firebase-admin');
const push = require('web-push');
const {
  parseOfficial,
  issuedFromHtml,
  isValidSubscription,
  MET_URL
} = require('./core');

function need(name) {
  const s = process.env[name];
  if (!s) throw Error('Missing GitHub secret: ' + name);
  return s;
}

function truncate(s, n = 190) {
  return String(s || '').slice(0, n);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function fetchMET() {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const url = new URL(MET_URL);

      console.log('MET Malaysia attempt:', attempt + '/3');
      console.log('Source:', url.href);

      const r = await fetch(url, {
        signal: AbortSignal.timeout(30000),
        headers: {
          'cache-control': 'no-cache',
          'pragma': 'no-cache',
          'user-agent': 'METOC-Free-Monitor/1.1',
          'accept': 'text/html,application/xhtml+xml'
        }
      });

      console.log('HTTP status:', r.status);

      if (!r.ok) {
        throw Error('MET HTTP ' + r.status);
      }

      const html = await r.text();

      if (!html.trim()) {
        throw Error('Empty MET Malaysia response');
      }

      return { html, status: r.status };

    } catch (e) {
      console.error('Fetch failed:', e.message);
      console.error('Error cause:', e.cause || e.message);

      if (attempt === 3) throw e;

      await sleep(5000 * attempt);
    }
  }
}

async function main() {
  const raw = need('FIREBASE_SERVICE_ACCOUNT');

  let account;

  try {
    account = JSON.parse(raw);
  } catch {
    account = JSON.parse(
      Buffer.from(raw, 'base64').toString('utf8')
    );
  }

  admin.initializeApp({
    credential: admin.credential.cert(account)
  });

  const db = admin.firestore();
  const stateRef = db.doc('metoc_state/current');
  const previousSnap = await stateRef.get();

  const previous = previousSnap.exists
    ? previousSnap.data()
    : {};

  const attemptAt = new Date().toISOString();
  const testOnly = process.env.METOC_TEST_ONLY === 'true';

  const vapidPub = need('VAPID_PUBLIC_KEY');

  push.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:admin@example.com',
    vapidPub,
    need('VAPID_PRIVATE_KEY')
  );

  async function deliver(payload) {
    const devices = await db
      .collection('metoc_devices')
      .limit(200)
      .get();

    let sent = 0;
    let failed = 0;

    for (const doc of devices.docs) {
      const subscription = doc.data().subscription;

      if (!isValidSubscription(subscription)) {
        failed++;
        continue;
      }

      try {
        await push.sendNotification(
          subscription,
          JSON.stringify(payload),
          { TTL: 3600 }
        );

        sent++;

      } catch (e) {
        failed++;

        if ([404, 410].includes(Number(e.statusCode))) {
          await doc.ref.delete();
        }

        console.log(
          'Device push rejected:',
          e.statusCode || e.message,
          'APPLE_REASON:',
          String(e.body || e.message || '').slice(0, 500)
        );
      }
    }

    console.log(
      'Push sent:', sent,
      'failed:', failed,
      'registered:', devices.size
    );

    return {
      sent,
      failed,
      registered: devices.size
    };
  }

  if (testOnly) {
    const stats = await deliver({
      title: 'METOC • UJIAN NOTIFIKASI',
      body: 'Ini ujian cloud percuma, bukan gempa sebenar.',
      type: 'test',
      key: '',
      tag: 'metoc-free-test-' + Date.now()
    });

    await stateRef.set({
      diagnostics: {
        ...(previous.diagnostics || {}),
        last_push_result:
          'Ujian: ' + stats.sent +
          ' dihantar; ' + stats.failed + ' gagal',
        last_push_attempt_at: attemptAt
      }
    }, { merge: true });

    return;
  }

  try {
    const { html, status } = await fetchMET();

    const { event, key } = parseOfficial(html);
    const issued = issuedFromHtml(html);

    const seen = Array.isArray(previous.seen_keys)
      ? previous.seen_keys
      : [];

    const changed = Boolean(
      previous.key &&
      previous.key !== key &&
      !seen.includes(key)
    );

    const successAt = new Date().toISOString();

    const updated = {
      event,
      key,
      checked_at: successAt,
      seen_keys: [...new Set([...seen, key])].slice(-150),

      diagnostics: {
        ...(previous.diagnostics || {}),
        last_attempt_at: attemptAt,
        last_success_at: successAt,
        last_source_issued_text: issued || '',
        last_result: changed
          ? 'Laporan baharu ditemui'
          : 'Semakan berjaya; tiada laporan baharu',
        last_http_status: status
      },

      last_error: null
    };

    if (changed) {
      const stats = await deliver({
        title: 'GEMPA BUMI WOI!!!',
        body: `M${event.magnitude} • ${truncate(event.location, 100)} • ${event.time}`,
        type: 'earthquake',
        key,
        tag: 'metoc-gempa-' + key.slice(0, 18)
      });

      updated.diagnostics.last_push_attempt_at = successAt;

      updated.diagnostics.last_push_result =
        `Dihantar ${stats.sent}, gagal ${stats.failed}`;

      updated.diagnostics.last_event_detected_at = successAt;

      if (stats.sent > 0) {
        updated.diagnostics.last_push_service_accepted_at =
          new Date().toISOString();
      }

      await db.doc('metoc_events/' + key).set({
        event,
        key,
        detected_at: successAt
      });
    }

    await stateRef.set(updated, { merge: true });

    console.log(JSON.stringify({
      status: previous.key ? 'checked' : 'baseline',
      changed,
      location: event.location,
      magnitude: event.magnitude,
      at: successAt
    }));

  } catch (e) {
    console.error('Semakan gagal:', e.stack || e.message);
    console.error('Punca sebenar:', e.cause || e.message);

    const detail = [
      e.message,
      e.cause?.code,
      e.cause?.message
    ].filter(Boolean).join(' | ');

    await stateRef.set({
      last_error: truncate(detail),

      diagnostics: {
        ...(previous.diagnostics || {}),
        last_attempt_at: attemptAt,
        last_result: 'Semakan gagal: ' + truncate(detail)
      }
    }, { merge: true });

    process.exitCode = 1;
  }
}

main().catch(e => {
  console.error(e.stack || e.message);
  console.error('Error cause:', e.cause || e.message);
  process.exitCode = 1;
});
