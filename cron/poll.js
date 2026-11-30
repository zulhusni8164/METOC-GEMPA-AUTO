
'use strict';

// METOC EARTHQUAKE MONITOR HYBRID V3

const admin = require('firebase-admin');
const push = require('web-push');
const crypto = require('node:crypto');
const { isValidSubscription } = require('./core');

const API_URL =
  'https://api.data.gov.my/weather/warning/earthquake/?sort=-utcdatetime&limit=100';

const MET_API =
  'https://metapi4.met.gov.my/v2.1/data';

const SOURCE_VERSION = 'met-api-v2';
const SOURCE = 'MET Malaysia via data.gov.my';

const UNVERIFIED =
  'Official tsunami assessment not yet verified.';

function need(name) {
  const v = process.env[name];
  if (!v) throw Error('Missing secret: ' + name);
  return v;
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function normalize(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function dateMY(stamp) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kuala_Lumpur',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date(stamp));
}

function parseEvent(row) {
  const utc = String(row.utcdatetime || '');

  const stamp = Date.parse(
    /(?:Z|[+-]\d{2}:\d{2})$/i.test(utc)
      ? utc : utc + 'Z'
  );

  const location = String(
    row.location_original || row.location || ''
  ).trim();

  const lat = Number(row.lat);
  const lon = Number(row.lon);
  const mag = Number(row.magdefault);

  if (
    !Number.isFinite(stamp) ||
    !location ||
    row.lat == null ||
    row.lon == null ||
    row.magdefault == null ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    !Number.isFinite(mag) ||
    Math.abs(lat) > 90 ||
    Math.abs(lon) > 180
  ) {
    throw Error('Invalid earthquake data');
  }

  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kuala_Lumpur',
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).format(new Date(stamp)) + ' MYT';

  const coordinate =
    Math.abs(lat).toFixed(4) + '° ' +
    (lat >= 0 ? 'N' : 'S') + ', ' +
    Math.abs(lon).toFixed(4) + '° ' +
    (lon >= 0 ? 'E' : 'W');

  const event = {
    time,
    coordinate,
    location,
    magnitude: String(mag),
    distance: String(
      row.n_distancemas || row.n_distancerest || ''
    ),
    depth: row.depth == null ? '' : row.depth + ' km',
    assessment: UNVERIFIED,
    assessment_verified: false,
    latitude: lat,
    longitude: lon,
    magnitude_type: String(row.magtypedefault || ''),
    utc: new Date(stamp).toISOString(),
    source: SOURCE
  };

  // Preserve existing event IDs.
  const key = crypto.createHash('sha256')
    .update([event.utc, lat, lon].join('|'))
    .digest('hex');

  return { event, key, stamp };
}

async function fetchEarthquakes() {
  for (let i = 1; i <= 3; i++) {
    try {
      const r = await fetch(API_URL, {
        signal: AbortSignal.timeout(20000),
        headers: {
          Accept: 'application/json',
          'Cache-Control': 'no-cache'
        }
      });

      if (!r.ok) {
        throw Error('Data.gov.my HTTP ' + r.status);
      }

      const data = await r.json();

      if (!Array.isArray(data)) {
        throw Error('Invalid API response');
      }

      const records = data
        .filter(row => row.visible === true)
        .map(parseEvent)
        .sort((a, b) => a.stamp - b.stamp);

      if (!records.length) {
        throw Error('No earthquake records');
      }

      return { records, status: r.status };

    } catch (e) {
      console.log('Primary API attempt:', i, e.message);
      if (i === 3) throw e;
      await sleep(5000 * i);
    }
  }
}

async function fetchOfficialReports() {
  const token = need('MET_API_TOKEN').trim();

  const today = dateMY(Date.now());
  const yesterday = dateMY(Date.now() - 86400000);

  const query = new URLSearchParams({
    datasetid: 'WARNING',
    datacategoryid: 'QUAKETSUNAMI',
    start_date: yesterday,
    end_date: today
  });

  const r = await fetch(MET_API + '?' + query, {
    signal: AbortSignal.timeout(15000),
    headers: {
      Authorization: 'METToken ' + token,
      Accept: 'application/json'
    }
  });

  if (!r.ok) {
    throw Error('Official MET API HTTP ' + r.status);
  }

  const data = await r.json();

  if (!Array.isArray(data.results)) {
    throw Error('Invalid official MET response');
  }

  return data.results;
}

// Match the actual earthquake, not merely
// the latest warning publication time.
function eventMatches(item, report) {
  const en = report?.value?.text?.en;
  const text = en?.earthquake;

  if (typeof text !== 'string') return false;

  const loc = text.match(
    /\boccurred\s+in\s+(.+?)\s+at\s+\d{1,2}:\d{2}/i
  );

  const mag = text.match(
    /\bmagnitude\s+(\d+(?:\.\d+)?)/i
  );

  const depth = text.match(
    /\bdepth\s+(?:of\s+)?(\d+(?:\.\d+)?)\s*km/i
  );

  const dt = text.match(
    /\bat\s+(\d{1,2}):(\d{2})\s*(am|pm)\s*(?:on\s+|,\s*)?(\d{1,2})\s+([a-z]+)\s+(\d{4})/i
  );

  if (!loc || !mag || !depth || !dt) return false;

  if (!item.event.depth) return false;

  if (
    normalize(loc[1]) !== normalize(item.event.location) ||
    Number(mag[1]) !== Number(item.event.magnitude) ||
    Number(depth[1]) !== parseFloat(item.event.depth)
  ) return false;

  const months = [
    'january', 'february', 'march', 'april',
    'may', 'june', 'july', 'august',
    'september', 'october', 'november', 'december'
  ];

  const month = months.indexOf(dt[5].toLowerCase());
  const hour = Number(dt[1]);
  const minute = Number(dt[2]);
  const day = Number(dt[4]);
  const year = Number(dt[6]);

  if (
    month < 0 ||
    hour < 1 || hour > 12 ||
    minute > 59 ||
    day < 1 || day > 31
  ) return false;

  const h24 =
    hour % 12 + (dt[3].toLowerCase() === 'pm' ? 12 : 0);

  // Official report time is interpreted as MYT.
  const reportStamp =
    Date.UTC(year, month, day, h24, minute) -
    8 * 3600000;

  return Math.floor(item.stamp / 60000) ===
    Math.floor(reportStamp / 60000);
}

function attachAssessment(item, reports, records) {
  const matches = reports.filter(report =>
    eventMatches(item, report) &&
    records.filter(r => eventMatches(r, report)).length === 1
  );

  const assessments = [...new Set(
    matches.map(r => r.value.text.en.tsunami)
      .filter(v => typeof v === 'string' && v.trim())
      .map(v => v.trim())
  )];

  // Never attach an ambiguous or conflicting assessment.
  if (assessments.length !== 1) return false;

  const match = matches.find(
    r => String(r.value.text.en.tsunami || '').trim() ===
      assessments[0]
  );

  item.event.assessment = assessments[0];
  item.event.assessment_verified = true;
  item.event.assessment_source = 'MET Malaysia Official API';
  item.event.official_report = match.value.text.en.earthquake;
  item.event.official_heading =
    String(match.value.heading?.en || '');

  console.log(
    'ASSESSMENT MATCHED:',
    item.event.location,
    item.event.assessment
  );

  return true;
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
    process.env.VAPID_SUBJECT ||
      'mailto:admin@example.com',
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
          'Push rejected:', e.statusCode || e.message
        );
      }
    }

    return { sent, failed, registered: devices.size };
  }

  if (process.env.METOC_TEST_ONLY === 'true') {
    const stats = await deliver({
      title: 'METOC • UJIAN NOTIFIKASI',
      body: 'Ini ujian sistem, bukan gempa sebenar.',
      type: 'test',
      key: '',
      tag: 'metoc-test-' + Date.now()
    });

    await stateRef.set({
      diagnostics: {
        last_push_result:
          `Ujian: ${stats.sent} dihantar; ${stats.failed} gagal`,
        last_push_attempt_at: attemptAt
      }
    }, { merge: true });

    return;
  }

  try {
    const { records, status } = await fetchEarthquakes();

    const latest = records[records.length - 1];

    let reports = [];
    let officialStatus = 'Unavailable';

    try {
      reports = await fetchOfficialReports();
      officialStatus = 'Connected';

      console.log('OFFICIAL MET API: SUCCESS');
      console.log('Official reports:', reports.length);

    } catch (e) {
      // The secondary API must never stop the main monitor.
      officialStatus = e.message;
      console.log('Official API unavailable:', e.message);
    }

    let matched = 0;

    for (const item of records) {
      if (attachAssessment(item, reports, records)) {
        matched++;
      }
    }

    const watermark = Date.parse(
      previous.api_watermark || ''
    );

    const migration =
      previous.source_version !== SOURCE_VERSION ||
      !Number.isFinite(watermark);

    const seen = new Set(
      Array.isArray(previous.seen_keys)
        ? previous.seen_keys : []
    );

    const newEvents = migration ? [] :
      records.filter(item =>
        item.stamp > watermark && !seen.has(item.key)
      );

    const successAt = new Date().toISOString();

    const diagnostics = {
      ...(previous.diagnostics || {}),
      last_attempt_at: attemptAt,
      last_success_at: successAt,
      last_http_status: status,
      last_source_event_at: latest.event.utc,
      last_source_issued_text: '',
      source: SOURCE,
      official_met_status: officialStatus,
      official_reports: reports.length,
      assessment_matches: matched,
      last_result: migration
        ? 'Baseline saved'
        : newEvents.length
          ? newEvents.length + ' new earthquake reports'
          : 'Check successful; no new earthquake'
    };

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
          event.location.slice(0, 100) +
          ' • ' + event.time,
        type: 'earthquake',
        key: item.key,
        tag: 'metoc-gempa-' + item.key.slice(0, 18)
      });

      diagnostics.last_push_attempt_at = successAt;
      diagnostics.last_push_result =
        `Dihantar ${stats.sent}, gagal ${stats.failed}`;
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
      !migration && latest.stamp < watermark;

    const updated = {
      checked_at: successAt,
      source_version: SOURCE_VERSION,
      api_watermark: new Date(
        migration ? latest.stamp :
          Math.max(watermark, latest.stamp)
      ).toISOString(),
      seen_keys: [...seen].slice(-150),
      diagnostics,
      last_error: null
    };

    if (olderResponse) {
      updated.last_error = 'API returned older data';
      updated.diagnostics.last_result =
        'Older response; latest earthquake retained';

      // Avoid presenting an old assessment as freshly verified.
      if (previous.event) {
        updated.event = {
          ...previous.event,
          assessment: UNVERIFIED,
          assessment_verified: false,
          assessment_source: '',
          official_report: '',
          official_heading: ''
        };
      }
    } else {
      updated.event = {
        ...latest.event,
        assessment_source:
          latest.event.assessment_source || '',
        official_report:
          latest.event.official_report || '',
        official_heading:
          latest.event.official_heading || ''
      };

      updated.key = latest.key;

      // Refresh assessment in existing history records
      // without sending duplicate earthquake notifications.
      const eventRef = db.doc('metoc_events/' + latest.key);
      const history = await eventRef.get();

      if (history.exists) {
        await eventRef.set({
          event: updated.event
        }, { merge: true });
      }
    }

    await stateRef.set(updated, { merge: true });

    console.log('METOC HYBRID V3 SUCCESS');
    console.log('Latest earthquake:', latest.event.location);
    console.log('Magnitude:', latest.event.magnitude);
    console.log('Assessment:', updated.event?.assessment);
    console.log('New events:', newEvents.length);

  } catch (e) {
    const message = String(e.message).slice(0, 190);

    console.error('Monitor failed:', message);

    await stateRef.set({
      last_error: message,
      diagnostics: {
        last_attempt_at: attemptAt,
        last_result: 'Semakan gagal: ' + message
      }
    }, { merge: true });

    process.exitCode = 1;
  }
}

main().catch(e => {
  console.error(e.message);
  process.exitCode = 1;
});
