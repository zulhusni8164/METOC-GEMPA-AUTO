
'use strict';

// METOC GEMPA AUTO V2
// Official MET Malaysia data via data.gov.my

const admin = require('firebase-admin');
const push = require('web-push');
const crypto = require('node:crypto');

const { isValidSubscription } = require('./core');

const API_URL =
  'https://api.data.gov.my/weather/warning/earthquake?sort=-utcdatetime&limit=100';

const SOURCE = 'MET Malaysia via data.gov.my';
const SOURCE_VERSION = 'met-api-v2';

function need(name) {
  const value = process.env[name];
  if (!value) throw Error('Missing GitHub secret: ' + name);
  return value;
}

function truncate(s, n = 190) {
  return String(s || '').slice(0, n);
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function parseEvent(row) {
  const utc = String(row.utcdatetime || '');
  const stamp = Date.parse(
    /(?:Z|[+-]\d{2}:\d{2})$/i.test(utc) ? utc : utc + 'Z'
  );

  const location = String(
    row.location_original || row.location || ''
  ).trim();

  if (
    !Number.isFinite(stamp) ||
    !location ||
    row.magdefault == null ||
    row.lat == null ||
    row.lon == null ||
    !Number.isFinite(Number(row.magdefault)) ||
    !Number.isFinite(Number(row.lat)) ||
    !Number.isFinite(Number(row.lon)) ||
    Math.abs(Number(row.lat)) > 90 ||
    Math.abs(Number(row.lon)) > 180
  ) {
    throw Error('Invalid MET Malaysia event data');
  }

  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kuala_Lumpur',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).format(new Date(stamp)) + ' MYT';

  const lat = Number(row.lat);
  const lon = Number(row.lon);

  const coordinate =
    Math.abs(lat).toFixed(4) + '° ' +
    (lat >= 0 ? 'N' : 'S') + ', ' +
    Math.abs(lon).toFixed(4) + '° ' +
    (lon >= 0 ? 'E' : 'W');

  const event = {
    time,
    coordinate,
    location,
    magnitude: String(row.magdefault),
    distance: String(
      row.n_distancemas || row.n_distancerest || ''
    ),
    depth: row.depth == null ? '' : row.depth + ' km',
    assessment: 'Tiada penilaian tsunami dalam rekod API ini.',
    latitude: lat,
    longitude: lon,
    magnitude_type: String(row.magtypedefault || ''),
    utc: new Date(stamp).toISOString(),
    source: SOURCE
  };

  const key = crypto.createHash('sha256')
    .update([event.utc, lat, lon].join('|'))
    .digest('hex');

  return { event, key, stamp };
}

async function fetchMET() {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      console.log('MET API attempt:', attempt + '/3');

      const r = await fetch(API_URL, {
        signal: AbortSignal.timeout(30000),
        headers: {
          'accept': 'application/json',
          'cache-control': 'no-cache',
          'user-agent': 'METOC-Free-Monitor/2.0'
        }
      });

      console.log('HTTP status:', r.status);

      if (!r.ok) {
        throw Error('MET API HTTP ' + r.status);
      }

      const data = await r.json();

      if (!Array.isArray(data) || !data.length) {
        throw Error('Empty or invalid MET API response');
      }

      const records = data
        .filter(row => row.visible === true)
        .map(parseEvent)
        .sort((a, b) => a.stamp - b.stamp);

      if (!records.length) {
        throw Error('No visible earthquake records');
      }

      return { records, status: r.status };

    } catch (e) {
      console.error('API error:', e.message);
      console.error('Cause:', e.cause || e.message);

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
  const snap = await stateRef.get();
  const previous = snap.exists ? snap.data() : {};

  const attemptAt = new Date().toISOString();

  push.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:admin@example.com',
    need('VAPID_PUBLIC_KEY'),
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
          e.statusCode || e.message
        );
      }
    }

    console.log(
      'Push sent:', sent,
      'failed:', failed,
      'registered:', devices.size
    );

    return { sent, failed, registered: devices.size };
  }

  if (process.env.METOC_TEST_ONLY === 'true') {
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
    const { records, status } = await fetchMET();

    const latest = records[records.length - 1];

    const previousWatermark = Date.parse(
      previous.api_watermark || ''
    );

    const migration =
      previous.source_version !== SOURCE_VERSION ||
      !Number.isFinite(previousWatermark);

    const seen = new Set(
      Array.isArray(previous.seen_keys)
        ? previous.seen_keys
        : []
    );

    const newEvents = migration
      ? []
      : records.filter(item =>
          item.stamp > previousWatermark &&
          !seen.has(item.key)
        );

    const successAt = new Date().toISOString();

    const diagnostics = {
      ...(previous.diagnostics || {}),
      last_attempt_at: attemptAt,
      last_success_at: successAt,
      last_http_status: status,
      last_source_issued_text: '',
      last_source_event_at: latest.event.utc,
      source: SOURCE,
      last_result: migration
        ? 'API baharu berjaya; baseline disimpan'
        : newEvents.length
          ? newEvents.length + ' laporan baharu ditemui'
          : 'Semakan berjaya; tiada laporan baharu'
    };

    if (migration) {
      console.log(
        'BASELINE SAVED: No historical alerts sent'
      );
    }

    for (const item of newEvents) {
      if (seen.has(item.key)) continue;

      const event = item.event;

      await db.doc('metoc_events/' + item.key).set({
        event,
        key: item.key,
        detected_at: successAt
      }, { merge: true });

      const stats = await deliver({
        title: 'GEMPA BUMI WOI!!!',
        body:
          'M' + event.magnitude + ' • ' +
          truncate(event.location, 100) +
          ' • ' + event.time,
        type: 'earthquake',
        key: item.key,
        tag: 'metoc-gempa-' + item.key.slice(0, 18)
      });

      diagnostics.last_push_attempt_at = successAt;

      diagnostics.last_push_result =
        'Dihantar ' + stats.sent +
        ', gagal ' + stats.failed;

      diagnostics.last_event_detected_at = successAt;

      if (stats.sent > 0) {
        diagnostics.last_push_service_accepted_at =
          new Date().toISOString();
      }

      seen.add(item.key);

      await stateRef.set({
        seen_keys: [...seen].slice(-150),
        diagnostics
      }, { merge: true });
    }

    for (const item of records) {
      seen.add(item.key);
    }

    const olderResponse =
      !migration && latest.stamp < previousWatermark;

    const updated = {
      checked_at: successAt,
      source_version: SOURCE_VERSION,
      api_watermark: new Date(
        migration
          ? latest.stamp
          : Math.max(previousWatermark, latest.stamp)
      ).toISOString(),
      seen_keys: [...seen].slice(-150),
      diagnostics,
      last_error: null
    };

    if (olderResponse) {
      updated.diagnostics.last_result =
        'Respons API lebih lama; data terakhir dikekalkan';
      updated.last_error = 'API returned older data';
    } else {
      updated.event = latest.event;
      updated.key = latest.key;
    }

    await stateRef.set(updated, { merge: true });

    console.log(JSON.stringify({
      status: migration ? 'baseline' : 'checked',
      source: SOURCE,
      newEvents: newEvents.length,
      location: latest.event.location,
      magnitude: latest.event.magnitude,
      at: successAt
    }));

  } catch (e) {
    const detail = [
      e.message,
      e.cause?.code,
      e.cause?.message
    ].filter(Boolean).join(' | ');

    console.error('Semakan gagal:', e.stack || e.message);
    console.error('Cause:', e.cause || e.message);

    await stateRef.set({
      last_error: truncate(detail),
      diagnostics: {
        last_attempt_at: attemptAt,
        last_result: 'Semakan gagal: ' + truncate(detail)
      }
    }, { merge: true });

    process.exitCode = 1;
  }
}

main().catch(e => {
  console.error(e.stack || e.message);
  process.exitCode = 1;
});
