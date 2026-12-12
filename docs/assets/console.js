/* global L -- Leaflet, loaded by the page before this file */
/* SAR console: one UI for three places.
     ground station dashboard  (data from this laptop's /api/*)
     docs Simulation page      (data from the in-browser simulation, sim-engine.js)
     docs Live drone page      (data from the laptop's /api/* over localhost)
   Canonical copy: ground/sar_ground/static/console.js (docs/assets/console.js must match).

   Written for rescuers first: plain words, one confidence badge everywhere, alerts that
   pop up (and notify, if allowed), and one click from any person to their exact GPS position.

   SARConsole.mount(element, adapter) -> {stop, tick}
   adapter = {
     title, modeLabel,
     poll():   Promise<{state, events, analytics?, snapshots?, now?}>   called every interval
     img(path) -> URL of a stored image
     camera:   {type:'img', src(state)} | {type:'canvas', el}
     setStatus?(incidentId, status)
     faults?:  {get(): Promise<obj>, set(obj): Promise<obj>}
     threshold: minimum confidence used by the detector
     interval?: poll period in ms (default 1000)
     onStatus?(errorOrNull)
   } */
(function () {
  'use strict';
  const esc = (s) =>
    String(s ?? '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
  const fmt = (v, d = 0) => (v == null || Number.isNaN(+v) ? '–' : (+v).toFixed(d));
  const num = (v) => (v == null ? '–' : Math.round(v).toLocaleString('en-IN'));
  const clock = (ts) => new Date(ts * 1000).toLocaleTimeString('en-GB', { hour12: false });
  const clockMs = (ts) => {
    const d = new Date(ts * 1000);
    return clock(ts) + '.' + String(d.getMilliseconds()).padStart(3, '0').slice(0, 1);
  };
  const dur = (s) => {
    s = Math.max(0, Math.round(s || 0));
    const h = Math.floor(s / 3600),
      m = Math.floor((s % 3600) / 60),
      r = s % 60;
    return h ? `${h} h ${m} min` : m ? `${m} min ${String(r).padStart(2, '0')} s` : `${r} s`;
  };
  const coords = (lat, lon, d = 6) => `${fmt(lat, d)}, ${fmt(lon, d)}`;
  const dms = (v, pos, neg) => {
    if (v == null) return '–';
    const a = Math.abs(v),
      d = Math.floor(a),
      m = Math.floor((a - d) * 60),
      s = ((a - d) * 60 - m) * 60;
    return `${d}° ${m}′ ${s.toFixed(2)}″ ${v >= 0 ? pos : neg}`;
  };
  const gmaps = (lat, lon) =>
    `https://www.google.com/maps/search/?api=1&query=${(+lat).toFixed(7)},${(+lon).toFixed(7)}`;

  /* One confidence scale for the whole UI. */
  const confLevel = (c) => {
    const pct = Math.round((+c || 0) * 100);
    return pct >= 80
      ? { pct, label: 'High', cls: 'hi' }
      : pct >= 60
        ? { pct, label: 'Medium', cls: 'md' }
        : { pct, label: 'Low', cls: 'lo' };
  };
  const confHtml = (c, size = '') => {
    const k = confLevel(c);
    return `<span class="conf ${k.cls} ${size}" title="Confidence ${k.pct}% (${k.label})"><b>${k.pct}%</b><em>${k.label}</em><i class="meter" aria-hidden="true"><i style="width:${Math.max(2, Math.min(100, k.pct))}%"></i></i></span>`;
  };

  const MODE_WORDS = {
    AUTO: 'Searching',
    RTL: 'Returning home',
    SMART_RTL: 'Returning home',
    LAND: 'Landing',
    GUIDED: 'Taking off',
    TAKEOFF: 'Taking off',
    LOITER: 'Hovering',
    POSHOLD: 'Manual control',
    STABILIZE: 'Manual control',
    ALT_HOLD: 'Manual control',
    LANDED: 'On the ground',
  };
  const modeWords = (t) =>
    !t || !t.mode
      ? 'Waiting for drone'
      : t.armed === false || t.mode === 'LANDED'
        ? 'On the ground'
        : MODE_WORDS[t.mode] || t.mode;
  const STATUS_WORDS = {
    new: 'Needs checking',
    confirmed: 'Confirmed',
    dismissed: 'False alarm',
    rescued: 'Rescued',
  };
  const SKIP_WORDS = {
    'stale telemetry': 'position data arrived late',
    'no 3D GPS fix': 'no GPS signal',
    'too low': 'drone too low to search',
    'tilted too far': 'drone tilting too much',
    'duplicate frame': 'camera sent the same picture again',
    'ray misses ground': 'camera was pointing above the horizon',
  };
  const skipWords = (r) => SKIP_WORDS[r] || r;
  const aiWords = (v) =>
    v === 1 ? 'AI says: a person' : v === 0 ? 'AI says: not a person' : 'No AI check';
  const LEVELS = ['debug', 'info', 'warn', 'error', 'alert'];
  const FAULTS = [
    ['wifi_drop', 'Test: cut Wi-Fi'],
    ['telemetry_loss', 'Test: unplug flight-controller cable'],
    ['gps_loss', 'Test: lose GPS'],
    ['camera_freeze', 'Test: freeze camera'],
  ];
  const SIZES = [
    ['A', 16],
    ['A+', 18],
    ['A++', 20],
  ];
  const pref = {
    get: (k, d) => {
      try {
        const v = localStorage.getItem('sar.' + k);
        return v == null ? d : JSON.parse(v);
      } catch {
        return d;
      }
    },
    set: (k, v) => {
      try {
        localStorage.setItem('sar.' + k, JSON.stringify(v));
      } catch {
        /* private mode: keep it for this page only */
      }
    },
  };

  /* Plain-language activity: one rescuer sentence per event (null = hide). */
  function humanise(e) {
    const d = e.data || {},
      ev = e.event || '';
    const at = d.lat != null ? ` at ${coords(d.lat, d.lon, 5)}` : '';
    let m;
    if (e.level === 'debug') return null;
    if (e.source === 'link') {
      if (ev === 'ground station started')
        return { lv: 'info', text: 'Ground station started. Waiting for the drone…' };
      if (ev === 'connected to drone') return { lv: 'good', text: 'Connected to the drone.' };
      if (ev === 'cannot reach drone')
        return { lv: 'problem', text: 'Lost connection to the drone. Trying again…' };
      if (ev === 'link restored')
        return {
          lv: 'good',
          text: `Connection restored${d.down_s != null ? ` after ${dur(d.down_s)}` : ''}.`,
        };
    }
    if (e.source === 'telemetry' && (m = ev.match(/^flight mode (.+)$/))) {
      const w = modeWords({ mode: m[1], armed: d.armed });
      const batt = d.battery_v != null ? ` (battery ${fmt(d.battery_v, 1)} V)` : '';
      const s = {
        Searching: 'Drone started searching the area',
        'Returning home': `Drone is returning home${batt}`,
        Landing: `Drone is landing${batt}`,
        'Taking off': 'Drone is taking off',
        Hovering: 'Drone is hovering in place',
        'Manual control': 'Pilot has manual control',
        'On the ground': 'Drone is on the ground',
      }[w];
      return {
        lv: w === 'Returning home' || w === 'Landing' ? 'warn' : 'info',
        text: (s || `Flight mode changed to ${w}`) + '.',
      };
    }
    if (e.source === 'gate' && (m = ev.match(/^frame skipped: (.+)$/)))
      return {
        lv: 'warn',
        key: 'skip:' + m[1],
        text: `Photos skipped: ${skipWords(m[1])}`,
        count: d.total,
      };
    if (e.source === 'detector' && ev === 'person detected')
      return {
        lv: 'info',
        key: 'det',
        conf: d.confidence,
        text: `Possible person spotted — ${confLevel(d.confidence).pct}% sure${at}`,
      };
    if (e.source === 'incident' && (m = ev.match(/^NEW incident #(\d+)/)))
      return {
        lv: 'alert',
        inc: +m[1],
        conf: d.confidence,
        text: `Person found (#${m[1]}) — ${confLevel(d.confidence).pct}% sure${at}`,
      };
    if (e.source === 'incident' && (m = ev.match(/^incident #(\d+) marked (\w+)/)))
      return {
        lv: 'info',
        inc: +m[1],
        text: `Person #${m[1]} marked as “${STATUS_WORDS[m[2]] || m[2]}”.`,
      };
    if (e.source === 'ai') {
      if (ev === 'cloud check answered')
        return d.person_present
          ? { lv: 'good', text: 'AI double-check: person confirmed.' }
          : { lv: 'warn', text: 'AI double-check: not a person (likely a false alarm).' };
      if (ev === 'cloud check skipped')
        return {
          lv: 'info',
          text: `AI double-check skipped${d.reason ? ` (${String(d.reason).replace(/_/g, ' ')})` : ''}.`,
        };
    }
    if (e.source === 'alert') {
      if (/^Telegram alert sent/.test(ev)) return { lv: 'good', text: 'Alert sent to Telegram.' };
      if (/^no alert/.test(ev))
        return { lv: 'info', text: 'No alert sent: the AI says it is not a person.' };
    }
    if (e.source === 'sim' && (m = ev.match(/^fault (injected|cleared): (.+)$/)))
      return {
        lv: m[1] === 'injected' ? 'warn' : 'info',
        text: `Test ${m[1] === 'injected' ? 'started' : 'ended'}: ${m[2]}${d.volts ? ` (${d.volts} V)` : ''}.`,
      };
    if (e.source === 'worker')
      return {
        lv: 'problem',
        text: 'Software problem while checking a photo (details in the Technical log).',
      };
    const lv = { alert: 'alert', error: 'problem', warn: 'warn' }[e.level] || 'info';
    return { lv, text: ev.charAt(0).toUpperCase() + ev.slice(1) + '.' };
  }
  const LV_WORD = {
    alert: ['●', 'Alert'],
    problem: ['!', 'Problem'],
    warn: ['▲', 'Warning'],
    good: ['✓', 'OK'],
    info: ['·', 'Info'],
  };

  function mount(root, A) {
    root.classList.add('sarc');
    root.innerHTML = `
      <header class="bar">
        <div class="title"><h1>${esc(A.title)}</h1><span class="badge" data-k="modepill"></span></div>
        <div class="status" role="status" aria-label="Drone status">
          <span class="stat" data-k="link"><i class="dot"></i>Connecting…</span>
          <span class="stat" data-k="fmode">Waiting for drone</span>
          <span class="stat" data-k="batt">Battery –</span>
          <span class="stat" data-k="gps">GPS –</span>
          <span class="stat" data-k="found">People found 0</span>
          <span class="stat" data-k="ftime">Flight time –</span>
          <span class="stat small" data-k="ai"></span>
        </div>
        <div class="prefs">
          <div class="seg" role="group" aria-label="Text size">${SIZES.map(([l, px]) => `<button type="button" data-size="${px}" aria-label="Text size ${l}">${l}</button>`).join('')}</div>
          <button type="button" data-k="notify" aria-pressed="false">Turn on alerts</button>
          <button type="button" data-k="sound" aria-pressed="false">Sound off</button>
        </div>
      </header>
      <nav class="tabs" role="tablist" aria-label="Views">
        <button role="tab" data-v="overview" aria-selected="true" class="on">Overview</button>
        <button role="tab" data-v="people" aria-selected="false">People found<span class="count" data-k="unread" hidden>0</span></button>
        <button role="tab" data-v="activity" aria-selected="false">Activity</button>
        <button role="tab" data-v="analytics" aria-selected="false">Analytics</button>
        <button role="tab" data-v="logs" aria-selected="false">Technical log</button>
      </nav>

      <section class="view on" data-v="overview" role="tabpanel" aria-label="Overview">
        <div class="cols">
          <div class="stack">
            <div class="card"><h2>Drone camera <small data-k="camnote"></small></h2><div class="camera" data-k="cam"></div></div>
            <div class="card"><h2>Drone right now</h2><div class="tiles" data-k="tel"></div></div>
            <div class="card" data-k="faultcard" hidden><h2>Practice problems <small>simulation only</small></h2>
              <p class="hint">Each button breaks one part on purpose. Watch the Activity tab to see how the system reacts.</p>
              <div class="faults" data-k="faults"></div></div>
          </div>
          <div class="stack">
            <div class="card"><h2>Map <small>drone path and people found · click a pin for the exact position</small></h2><div class="map" data-k="map"></div></div>
            <div class="card"><h2>People found <small data-k="ovcount"></small></h2><div data-k="ovpeople"><p class="empty">No people found yet. They appear here and as a pop-up alert.</p></div></div>
          </div>
        </div>
      </section>

      <section class="view" data-v="people" role="tabpanel" aria-label="People found">
        <p class="hint">Each card is one person (several photos of the same spot count once). Click a card for the exact GPS position.</p>
        <div class="people" data-k="people"><p class="empty">No people found yet.</p></div>
        <h2 class="sect">All photos with a possible person</h2>
        <div class="toolbar">
          <label>Show from <input type="range" min="50" max="100" step="1" value="60" data-k="minc" aria-label="Minimum confidence"> <b data-k="mincv">60%</b> sure</label>
          <select data-k="incsel" aria-label="Filter by person"><option value="">All people</option></select>
          <select data-k="sort" aria-label="Sort photos"><option value="new">Newest first</option><option value="conf">Most sure first</option></select>
          <span class="muted grow" data-k="snapcount"></span>
        </div>
        <div class="snaps" data-k="snaps"><p class="empty">Photos appear here when a person is spotted.</p></div>
      </section>

      <section class="view" data-v="activity" role="tabpanel" aria-label="Activity">
        <div class="toolbar">
          <div class="seg" role="group" aria-label="Which activity to show">
            <button type="button" data-af="all" class="on" aria-pressed="true">Everything</button>
            <button type="button" data-af="imp" aria-pressed="false">Important only</button>
          </div>
          <span class="muted grow">Newest at the top. A plain-language summary of what the system is doing.</span>
        </div>
        <ol class="acts" data-k="acts"><li class="empty">Nothing yet.</li></ol>
      </section>

      <section class="view" data-v="analytics" role="tabpanel" aria-label="Analytics">
        <div class="kpis" data-k="kpis"></div>
        <div class="charts">
          <div class="card chart" data-k="ch-frames"><h2>Photos checked every 10 seconds</h2><p class="hint">Dark: photos checked for people. Light: photos skipped because a safety check failed.</p></div>
          <div class="card chart" data-k="ch-dets"><h2>Possible people spotted every 10 seconds</h2><p class="hint">How many times the software saw something that looks like a person.</p></div>
          <div class="card chart" data-k="ch-conf"><h2>How sure the software was</h2><p class="hint">Each bar counts sightings at that confidence. Taller bars on the right are better.</p></div>
          <div class="card chart" data-k="ch-skip"><h2>Why photos were skipped</h2><p class="hint">A photo is skipped when its GPS position could be wrong. Better no pin than a wrong pin.</p></div>
        </div>
      </section>

      <section class="view" data-v="logs" role="tabpanel" aria-label="Technical log">
        <div class="toolbar">
          <div class="seg" data-k="lvchips" role="group" aria-label="Levels"></div>
          <select data-k="src" aria-label="Filter by part of the software"><option value="">All sources</option></select>
          <input type="search" class="grow" data-k="q" placeholder="Search events and values" aria-label="Search the technical log">
          <button type="button" data-k="follow" class="on" aria-pressed="true">Follow newest</button>
          <button type="button" data-k="export">Export JSONL</button>
        </div>
        <div class="logwrap" data-k="logwrap"><table class="log"><thead><tr><th>Time</th><th>Level</th><th>Source</th><th>Event</th><th>Details</th></tr></thead><tbody data-k="logbody"></tbody></table></div>
        <p class="muted small" data-k="logcount"></p>
      </section>

      <div class="toasts" data-k="toasts" aria-live="assertive" aria-relevant="additions"></div>
      <dialog class="locdlg" data-k="dlg" aria-labelledby="sarc-dlgt"><div data-k="dlgin"></div></dialog>`;
    const $ = (k) => root.querySelector(`[data-k="${k}"]`);

    /* ---------- preferences: text size, alerts, sound ---------- */
    const setSize = (px) => {
      root.style.setProperty('--fs', px + 'px');
      root
        .querySelectorAll('[data-size]')
        .forEach((b) => b.setAttribute('aria-pressed', String(+b.dataset.size === px)));
      pref.set('size', px);
    };
    setSize(SIZES.some(([, px]) => px === pref.get('size')) ? pref.get('size') : 16);
    root
      .querySelectorAll('[data-size]')
      .forEach((b) => b.addEventListener('click', () => setSize(+b.dataset.size)));
    const canNotify = 'Notification' in window;
    let notifyOn = pref.get('notify', false) && canNotify && Notification.permission === 'granted';
    let soundOn = pref.get('sound', false);
    let toastsOn = pref.get('toasts', true); // pop-up cards inside the page (Settings can turn off)
    const paintPrefs = () => {
      $('notify').textContent = notifyOn ? 'Alerts on' : 'Turn on alerts';
      $('notify').setAttribute('aria-pressed', String(notifyOn));
      $('notify').classList.toggle('on', notifyOn);
      $('sound').textContent = soundOn ? 'Sound on' : 'Sound off';
      $('sound').setAttribute('aria-pressed', String(soundOn));
      $('sound').classList.toggle('on', soundOn);
    };
    paintPrefs();
    $('notify').addEventListener('click', async () => {
      if (notifyOn) {
        notifyOn = false;
      } else if (!canNotify) {
        toast({ text: 'This browser cannot show system notifications. On-screen alerts stay on.' });
      } else {
        const p =
          Notification.permission === 'granted'
            ? 'granted'
            : await Notification.requestPermission();
        notifyOn = p === 'granted';
        toast({
          text: notifyOn
            ? 'Alerts are on. You will get a notification when a person is found.'
            : 'Notifications are blocked for this site. Allow them in the browser’s site settings. On-screen alerts stay on.',
        });
      }
      pref.set('notify', notifyOn);
      paintPrefs();
    });
    $('sound').addEventListener('click', () => {
      soundOn = !soundOn;
      pref.set('sound', soundOn);
      paintPrefs();
      if (soundOn) beep();
    });
    // The site's Settings panel writes the same sar.* keys and then fires 'sar:settings'.
    const onSettings = () => {
      notifyOn = pref.get('notify', false) && canNotify && Notification.permission === 'granted';
      soundOn = pref.get('sound', false);
      toastsOn = pref.get('toasts', true);
      if (!toastsOn) $('toasts').replaceChildren();
      const px = pref.get('size');
      if (SIZES.some(([, v]) => v === px)) setSize(px);
      paintPrefs();
    };
    addEventListener('sar:settings', onSettings);
    let audio = null;
    function beep() {
      try {
        audio = audio || new (window.AudioContext || window.webkitAudioContext)();
        [880, 660].forEach((f, i) => {
          const o = audio.createOscillator(),
            g = audio.createGain(),
            t = audio.currentTime + i * 0.22;
          o.frequency.value = f;
          g.gain.setValueAtTime(0.0001, t);
          g.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
          g.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
          o.connect(g).connect(audio.destination);
          o.start(t);
          o.stop(t + 0.21);
        });
      } catch {
        /* no audio device */
      }
    }

    /* ---------- tabs ---------- */
    let view = 'overview';
    function show(v) {
      view = v;
      root.querySelectorAll('.tabs button').forEach((x) => {
        x.classList.toggle('on', x.dataset.v === v);
        x.setAttribute('aria-selected', String(x.dataset.v === v));
      });
      root.querySelectorAll('.view').forEach((x) => x.classList.toggle('on', x.dataset.v === v));
      if (v === 'people') {
        unread = 0;
        paintUnread();
      }
      if (v === 'overview' && map) setTimeout(() => map.invalidateSize(), 50);
      render(true);
    }
    root
      .querySelectorAll('.tabs button')
      .forEach((b) => b.addEventListener('click', () => show(b.dataset.v)));
    root.querySelector('.tabs').addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      const bs = [...root.querySelectorAll('.tabs button')];
      const i = bs.findIndex((b) => b.dataset.v === view);
      const n = bs[(i + (e.key === 'ArrowRight' ? 1 : bs.length - 1)) % bs.length];
      n.focus();
      show(n.dataset.v);
    });

    /* ---------- state kept by the console ---------- */
    let S = { state: {}, analytics: null, snapshots: [], now: null };
    const now = () => S.now || Date.now() / 1000;
    const events = [];
    const lvOn = new Set(['info', 'warn', 'error', 'alert']);
    const sources = new Set();
    let follow = true,
      unread = 0,
      known = null;
    const incidents = () => S.state.incidents || [];
    const findInc = (id) => incidents().find((i) => i.id === id);
    const bestSnap = (i) =>
      (S.snapshots || []).find((s) => s.incident_id === i.id && s.image_path === i.best_image) ||
      (S.snapshots || [])
        .filter((s) => s.incident_id === i.id)
        .sort((a, b) => b.confidence - a.confidence)[0];
    const paintUnread = () => {
      $('unread').hidden = !unread;
      $('unread').textContent = unread;
    };

    /* ---------- camera ---------- */
    if (A.camera?.type === 'canvas') $('cam').appendChild(A.camera.el);
    else {
      const img = document.createElement('img');
      img.alt = 'Live video from the drone camera';
      $('cam').appendChild(img);
    }

    /* ---------- map ---------- */
    let map = null,
      droneM,
      trackL,
      footL;
    const incM = {};
    // Leaflet needs real colour values: read the theme tokens (re-read on every repaint)
    const tok = (name, fb) => getComputedStyle(root).getPropertyValue(name).trim() || fb;
    const pinColour = (s) =>
      ({
        new: tok('--red', '#dc2626'),
        confirmed: tok('--fg', '#09090b'),
        rescued: tok('--muted-fg', '#71717a'),
        dismissed: tok('--ring', '#d4d4d8'),
      })[s] || tok('--red', '#dc2626');
    const tiles = () =>
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 20,
        maxNativeZoom: 19,
        attribution: '© OpenStreetMap',
      });
    if (window.L) {
      map = L.map($('map'), { zoomControl: true, attributionControl: true });
      tiles().addTo(map);
      trackL = L.polyline([], { color: '#18181b', weight: 2, opacity: 0.7 }).addTo(map);
      footL = L.polygon([], { color: '#71717a', weight: 1, fillOpacity: 0.08 }).addTo(map);
      droneM = L.circleMarker([0, 0], {
        radius: 7,
        color: '#fff',
        weight: 2,
        fillColor: '#18181b',
        fillOpacity: 1,
      })
        .bindTooltip('Drone')
        .addTo(map);
    } else
      $('map').innerHTML =
        '<p class="empty">The map needs internet. Exact coordinates still appear for every person found.</p>';
    let centred = false;

    /* ---------- practice faults (simulation only) ---------- */
    if (A.faults) {
      A.faults
        .get()
        .then((f) => {
          if (!f || !f.simulation) return;
          $('faultcard').hidden = false;
          const box = $('faults');
          box.innerHTML =
            FAULTS.map(
              ([k, l]) => `<button type="button" data-f="${k}" aria-pressed="false">${l}</button>`,
            ).join('') + '<button type="button" data-f="battery">Test: drain battery</button>';
          box.addEventListener('click', async (e) => {
            const b = e.target.closest('button');
            if (!b) return;
            const k = b.dataset.f;
            const body =
              k === 'battery' ? { battery_volts: 10.55 } : { [k]: !b.classList.contains('on') };
            const r = await A.faults.set(body);
            for (const x of box.querySelectorAll('button[data-f]'))
              if (x.dataset.f !== 'battery') {
                x.classList.toggle('on', !!r[x.dataset.f]);
                x.setAttribute('aria-pressed', String(!!r[x.dataset.f]));
              }
          });
        })
        .catch(() => {});
    }

    /* ---------- alerts ---------- */
    function toast({ text, inc, title }) {
      if (!toastsOn) return;
      const t = document.createElement('div');
      t.className = 'toast' + (inc ? ' urgent' : '');
      t.setAttribute('role', inc ? 'alert' : 'status');
      t.innerHTML = `${title ? `<b class="tt"><i class="dot crit"></i>${esc(title)}</b>` : ''}<p>${text}</p><div class="ta">${inc ? `<button type="button" class="primary" data-open="${inc}">View location</button>` : ''}<button type="button" data-x>Close</button></div>`;
      $('toasts').prepend(t);
      while ($('toasts').children.length > 3) $('toasts').lastChild.remove();
      setTimeout(() => t.remove(), inc ? 30000 : 8000);
    }
    $('toasts').addEventListener('click', (e) => {
      const o = e.target.closest('[data-open]');
      if (o) {
        openLoc({ inc: +o.dataset.open });
        o.closest('.toast').remove();
      } else if (e.target.closest('[data-x]')) e.target.closest('.toast').remove();
    });
    function alertNew(i) {
      const k = confLevel(i.best_confidence);
      if (view !== 'people') unread += 1;
      paintUnread();
      toast({
        title: 'Person found',
        inc: i.id,
        text: `${confHtml(i.best_confidence, 'sm')} <span class="mono">${coords(i.lat, i.lon)}</span>`,
      });
      if (soundOn) beep();
      if (notifyOn && canNotify && Notification.permission === 'granted') {
        try {
          const n = new Notification('Person found', {
            body: `${k.pct}% sure (${k.label}) · ${coords(i.lat, i.lon)}`,
            tag: 'sar-incident-' + i.id,
            requireInteraction: true,
          });
          n.onclick = () => {
            window.focus();
            openLoc({ inc: i.id });
            n.close();
          };
        } catch {
          /* some browsers only allow notifications from a service worker */
        }
      }
    }

    /* ---------- location dialog ---------- */
    let dlgTarget = null,
      dlgMap = null;
    const boxHtml = (s) => {
      if (!s || s.cx == null || !s.img_w) return '';
      const l = ((s.cx - s.bw / 2) / s.img_w) * 100,
        t = ((s.cy - s.bh / 2) / s.img_h) * 100;
      return `<div class="box" style="left:${l}%;top:${t}%;width:${(s.bw / s.img_w) * 100}%;height:${(s.bh / s.img_h) * 100}%"><span>${confLevel(s.confidence).pct}%</span></div>`;
    };
    function openLoc(target) {
      dlgTarget = target;
      paintLoc(true);
      if (!$('dlg').open) $('dlg').showModal();
      $('dlg').querySelector('[data-copy]')?.focus();
    }
    let dlgMarker = null;
    function paintLoc(first) {
      if (!dlgTarget) return;
      const snap = dlgTarget.snap || null;
      const i = findInc(dlgTarget.inc ?? snap?.incident_id);
      const s = snap || (i && bestSnap(i));
      const lat = snap ? snap.lat : i?.lat,
        lon = snap ? snap.lon : i?.lon;
      if (lat == null) return;
      const conf = snap ? snap.confidence : i?.best_confidence;
      const img = s?.image_path || i?.best_image;
      const c7 = `${(+lat).toFixed(7)}, ${(+lon).toFixed(7)}`;
      const head = `${i ? `Person #${i.id}` : 'Possible person'} ${i ? `<span class="badge ${i.status}">${esc(STATUS_WORDS[i.status] || i.status)}</span>` : ''}`;
      const live = `<dl class="facts">
            <div><dt>How sure</dt><dd>${confHtml(conf, 'lg')}</dd></div>
            ${i ? `<div><dt>Seen</dt><dd>${i.hits} time${i.hits === 1 ? '' : 's'}</dd></div><div><dt>First seen</dt><dd>${clock(i.first_seen)}</dd></div><div><dt>Last seen</dt><dd>${clock(i.last_seen)}</dd></div>` : `<div><dt>Photo time</dt><dd>${clock(snap.frame_ts)}</dd></div>`}
            <div><dt>AI double-check</dt><dd>${esc(aiWords(i ? i.verified : snap?.verified))}</dd></div>
            ${i?.description ? `<div><dt>Note</dt><dd>${esc(i.description)}</dd></div>` : ''}
          </dl>
          ${
            i && A.setStatus
              ? `<div class="acts2" role="group" aria-label="Mark this person">${[
                  ['confirmed', 'Confirm'],
                  ['dismissed', 'False alarm'],
                  ['rescued', 'Rescued'],
                ]
                  .map(
                    ([st, l]) =>
                      `<button type="button" data-st="${st}" aria-pressed="${i.status === st}" class="${i.status === st ? 'on' : ''}">${l}</button>`,
                  )
                  .join('')}</div>`
              : i
                ? '<p class="hint">Marking people (confirm, false alarm, rescued) is done on the ground-station laptop.</p>'
                : ''
          }`;
      if (!first) {
        // live update without rebuilding: keeps focus, the "Copied" note and the map
        const box = $('dlgin');
        const h = box.querySelector('#sarc-dlgt');
        if (h.innerHTML !== head) h.innerHTML = head;
        const ce = box.querySelector('[data-coord]');
        if (ce.textContent !== c7) {
          ce.textContent = c7;
          box.querySelector('.dms').textContent = `${dms(lat, 'N', 'S')} · ${dms(lon, 'E', 'W')}`;
          box.querySelector('[data-gmaps]').href = gmaps(lat, lon);
          dlgMarker?.setLatLng([lat, lon]);
        }
        const lv = box.querySelector('[data-live]');
        if (lv.dataset.h !== live) {
          lv.innerHTML = live;
          lv.dataset.h = live;
        }
        return;
      }
      $('dlgin').innerHTML = `
        <div class="dh"><h2 id="sarc-dlgt">${head}</h2>
          <button type="button" class="ghost" data-close aria-label="Close">✕</button></div>
        <div class="db">
          <section class="loc" aria-label="Exact location">
            <p class="lbl">${snap ? 'Position of the person in this photo' : 'Best estimate of the position (average of all sightings)'}</p>
            <p class="coord mono" data-coord>${c7}</p>
            <p class="dms mono">${dms(lat, 'N', 'S')} · ${dms(lon, 'E', 'W')}</p>
            <div class="la">
              <button type="button" class="primary" data-copy>Copy coordinates</button>
              <a class="btn" data-gmaps href="${gmaps(lat, lon)}" target="_blank" rel="noopener">Open in Google Maps ↗</a>
              <span class="copied muted" data-copied aria-live="polite"></span>
            </div>
          </section>
          <div class="dgrid">
            <div class="frame">${img ? `<img src="${esc(A.img(img))}" alt="Photo of the possible person">${boxHtml(s)}` : '<p class="empty">No photo.</p>'}</div>
            <div class="minimap" data-k="minimap"></div>
          </div>
          <div data-live data-h="${esc(live)}">${live}</div>
        </div>`;
      if (dlgMap) {
        dlgMap.remove();
        dlgMap = null;
      }
      if (window.L) {
        dlgMap = L.map($('minimap'), { attributionControl: false }).setView([lat, lon], 19);
        tiles().addTo(dlgMap);
        dlgMarker = L.circleMarker([lat, lon], {
          radius: 9,
          color: '#fff',
          weight: 3,
          fillColor: '#dc2626',
          fillOpacity: 1,
        }).addTo(dlgMap);
        setTimeout(() => dlgMap?.invalidateSize(), 60);
      } else $('minimap').innerHTML = '<p class="empty">Map needs internet.</p>';
    }
    $('dlg').addEventListener('click', async (e) => {
      if (e.target === $('dlg') || e.target.closest('[data-close]')) return $('dlg').close();
      if (e.target.closest('[data-copy]')) {
        const el = $('dlg').querySelector('[data-coord]');
        // 1) synchronous copy inside the click (works in most browsers, even without permission)
        const ta = document.createElement('textarea');
        ta.value = el.textContent;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:absolute;left:-9999px;top:0';
        $('dlg').appendChild(ta);
        ta.select();
        let ok = false;
        try {
          ok = document.execCommand('copy');
        } catch {
          ok = false;
        }
        ta.remove();
        e.target.closest('[data-copy]').focus();
        // 2) the modern clipboard API
        if (!ok)
          try {
            await navigator.clipboard.writeText(el.textContent);
            ok = true;
          } catch {
            // 3) leave the numbers selected so the user can press Ctrl+C
            const r = document.createRange();
            r.selectNodeContents(el);
            getSelection().removeAllRanges();
            getSelection().addRange(r);
          }
        $('dlg').querySelector('[data-copied]').textContent = ok
          ? 'Copied ✓'
          : 'Selected: press Ctrl+C to copy';
      }
      const b = e.target.closest('[data-st]');
      if (b && A.setStatus) {
        const i = findInc(dlgTarget.inc ?? dlgTarget.snap?.incident_id);
        await A.setStatus(i.id, b.dataset.st);
        await tick();
        paintLoc(true);
      }
    });
    $('dlg').addEventListener('close', () => {
      dlgTarget = null;
      if (dlgMap) {
        dlgMap.remove();
        dlgMap = null;
      }
    });

    /* ---------- status bar + overview ---------- */
    function stat(k, html, dot) {
      $(k).innerHTML = (dot !== undefined ? `<i class="dot ${dot}"></i>` : '') + html;
    }
    function renderBar() {
      const st = S.state,
        t = st.telemetry || {};
      const v = t.battery_v,
        fix = t.gps_fix;
      stat(
        'link',
        st.link === 'ok' ? 'Connected' : st.link === 'down' ? 'Connection lost' : 'Connecting…',
        st.link === 'ok' ? 'ok' : st.link === 'down' ? 'crit' : 'idle',
      );
      $('link').classList.toggle('bad', st.link === 'down');
      stat('fmode', esc(modeWords(t)));
      stat(
        'batt',
        v == null
          ? 'Battery –'
          : `Battery ${fmt(v, 1)} V · ${v <= 10.6 ? 'Very low' : v <= 11.1 ? 'Low' : 'OK'}`,
      );
      $('batt').classList.toggle('warnish', v != null && v <= 11.1);
      stat(
        'gps',
        fix >= 3
          ? `GPS good · ${t.satellites ?? 0} satellites`
          : fix === 2
            ? 'GPS weak'
            : t.mode
              ? 'No GPS'
              : 'GPS –',
      );
      const n = incidents().length;
      stat('found', `People found <b>${n}</b>`, n ? 'crit' : undefined);
      stat('ftime', `Flight time ${S.analytics ? dur(S.analytics.elapsed_s) : '–'}`);
      const ai = st.ai || {};
      stat(
        'ai',
        ai.provider && ai.provider !== 'none'
          ? `AI check ₹${fmt(ai.spent_inr, 2)} of ₹${fmt(ai.budget_inr, 0)}`
          : 'AI check off',
      );
      const sim = st.mode === 'simulation' || A.modeLabel === 'SIMULATION';
      $('modepill').textContent = sim ? 'Simulation' : 'Live drone';
    }
    function renderOverview() {
      const st = S.state,
        t = st.telemetry || {};
      if (A.camera?.type !== 'canvas') {
        const img = $('cam').querySelector('img'),
          src = A.camera?.src?.(st);
        if (src && img.dataset.src !== src) {
          img.src = src;
          img.dataset.src = src;
        }
      }
      $('camnote').textContent = st.link === 'down' ? 'connection lost: last picture' : '';
      const deg = (((((t.yaw || 0) * 180) / Math.PI) % 360) + 360) % 360;
      const dir = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(deg / 45) % 8];
      const age = t.ts ? Math.max(0, now() - t.ts) : null;
      const tl = [
        ['Height above take-off', t.alt_rel_m == null ? '–' : `${fmt(t.alt_rel_m, 0)} m`],
        ['Battery', t.battery_v == null ? '–' : `${fmt(t.battery_v, 1)} V`],
        [
          'GPS',
          t.gps_fix >= 3 ? `Good (${t.satellites ?? 0})` : t.gps_fix === 2 ? 'Weak' : 'No signal',
        ],
        t.groundspeed != null ? ['Speed', `${fmt(t.groundspeed, 1)} m/s`] : null,
        ['Heading', t.yaw == null ? '–' : `${fmt(deg)}° ${dir}`],
        [
          'Drone position',
          t.lat == null ? '–' : `<span class="mono">${coords(t.lat, t.lon, 5)}</span>`,
        ],
        ['Data age', age == null ? '–' : age < 2 ? 'Live' : `${fmt(age, 0)} s old`],
      ].filter(Boolean);
      $('tel').innerHTML = tl
        .map(([k, val]) => `<div class="tile"><b>${k}</b><span>${val}</span></div>`)
        .join('');
      if (map && t.lat != null) {
        droneM.setLatLng([t.lat, t.lon]);
        droneM.setStyle({ fillColor: tok('--fg', '#18181b'), color: tok('--bg', '#fff') });
        trackL.setStyle({ color: tok('--fg', '#18181b') });
        trackL.setLatLngs(st.track || []);
        footL.setLatLngs(st.footprint || []);
        if (!centred) {
          map.setView([t.lat, t.lon], 18);
          centred = true;
        }
      }
      const incs = incidents();
      if (map)
        for (const i of incs) {
          const label = `#${i.id} · ${confLevel(i.best_confidence).pct}%`;
          if (!incM[i.id]) {
            incM[i.id] = L.circleMarker([i.lat, i.lon], {
              radius: 10,
              weight: 2,
              color: '#fff',
              fillColor: pinColour(i.status),
              fillOpacity: 1,
            })
              .addTo(map)
              .bindTooltip(label, { permanent: true, direction: 'right', offset: [10, 0] })
              .on('click', () => openLoc({ inc: i.id }));
          } else {
            incM[i.id].setLatLng([i.lat, i.lon]);
            incM[i.id].setStyle({ fillColor: pinColour(i.status), color: tok('--bg', '#fff') });
            incM[i.id].setTooltipContent(label);
          }
        }
      $('ovcount').textContent = incs.length ? `${incs.length} · newest first` : '';
      const list = [...incs].sort((a, b) => b.first_seen - a.first_seen).slice(0, 4);
      const html = list.length
        ? list
            .map(
              (i) =>
                `<button type="button" class="prow" data-inc="${i.id}" aria-label="Person ${i.id}: open exact location"><span class="pid">#${i.id}</span>${confHtml(i.best_confidence, 'sm')}<span class="mono">${coords(i.lat, i.lon)}</span><span class="badge ${i.status}">${esc(STATUS_WORDS[i.status] || i.status)}</span></button>`,
            )
            .join('') +
          (incs.length > 4
            ? `<button type="button" class="link" data-goto="people">See all ${incs.length} →</button>`
            : '')
        : '<p class="empty">No people found yet. They appear here and as a pop-up alert.</p>';
      if ($('ovpeople').dataset.h !== html) {
        $('ovpeople').innerHTML = html;
        $('ovpeople').dataset.h = html;
      }
    }
    root.addEventListener('click', (e) => {
      const p = e.target.closest('[data-inc]');
      if (p && !p.closest('dialog')) openLoc({ inc: +p.dataset.inc });
      const g = e.target.closest('[data-goto]');
      if (g) show(g.dataset.goto);
    });

    /* ---------- people found ---------- */
    function renderPeople() {
      const incs = [...incidents()].sort((a, b) => b.first_seen - a.first_seen);
      const html = incs.length
        ? incs
            .map((i) => {
              const s = bestSnap(i),
                img = s?.image_path || i.best_image;
              return `<button type="button" class="pcard ${i.status}" data-inc="${i.id}" aria-label="Person ${i.id}, ${confLevel(i.best_confidence).pct} percent sure: open exact location">
              <div class="frame">${img ? `<img loading="lazy" src="${esc(A.img(img))}" alt="">${boxHtml(s)}` : ''}</div>
              <div class="pc">
                <div class="row"><b class="pid">Person #${i.id}</b><span class="badge ${i.status}">${esc(STATUS_WORDS[i.status] || i.status)}</span></div>
                ${confHtml(i.best_confidence, 'lg')}
                <p class="mono coordline">${coords(i.lat, i.lon)}</p>
                <p class="muted">Seen ${i.hits} time${i.hits === 1 ? '' : 's'} · first ${clock(i.first_seen)} · last ${clock(i.last_seen)}</p>
                <p class="muted">${esc(aiWords(i.verified))}</p>
                <span class="btn primary sm">View exact location</span>
              </div></button>`;
            })
            .join('')
        : '<p class="empty">No people found yet.</p>';
      if ($('people').dataset.h !== html) {
        $('people').innerHTML = html;
        $('people').dataset.h = html;
      }
      renderSnaps();
    }
    $('minc').addEventListener('input', () => {
      $('mincv').textContent = $('minc').value + '%';
      renderSnaps();
    });
    $('incsel').addEventListener('change', renderSnaps);
    $('sort').addEventListener('change', renderSnaps);
    function renderSnaps() {
      const list = S.snapshots || [];
      const sel = $('incsel'),
        cur = sel.value;
      const ids = [...new Set(list.map((s) => s.incident_id))].sort((a, b) => a - b);
      if (sel.options.length - 1 !== ids.length)
        sel.innerHTML =
          '<option value="">All people</option>' +
          ids.map((i) => `<option value="${i}">Person #${i}</option>`).join('');
      sel.value = cur;
      const minc = +$('minc').value / 100;
      let rows = list.filter(
        (s) => s.confidence >= minc && (!sel.value || String(s.incident_id) === sel.value),
      );
      if ($('sort').value === 'conf') rows = [...rows].sort((a, b) => b.confidence - a.confidence);
      $('snapcount').textContent = `${rows.length} of ${list.length} photos`;
      const box = $('snaps');
      const sig = [
        minc,
        sel.value,
        $('sort').value,
        rows
          .slice(0, 120)
          .map((s) => `${s.id}.${s.status}`)
          .join(','),
      ].join('|');
      if (box.dataset.sig === sig) return;
      box.dataset.sig = sig;
      box.innerHTML = rows.length
        ? rows
            .slice(0, 120)
            .map(
              (
                s,
              ) => `<button type="button" class="snap" data-si="${list.indexOf(s)}" aria-label="Photo of person ${s.incident_id}, ${confLevel(s.confidence).pct} percent sure: open exact location">
            <div class="frame"><img loading="lazy" src="${esc(A.img(s.image_path))}" alt="">${boxHtml(s)}</div>
            <div class="meta"><div class="row"><b>#${s.incident_id}</b>${confHtml(s.confidence, 'sm')}</div>
            <div class="row muted"><span>${clock(s.frame_ts)}</span><span class="mono">${coords(s.lat, s.lon, 5)}</span></div></div>
          </button>`,
            )
            .join('')
        : '<p class="empty">No photos at this confidence. Move the slider left to see more.</p>';
    }
    $('snaps').addEventListener('click', (e) => {
      const b = e.target.closest('.snap');
      if (b) openLoc({ snap: S.snapshots[+b.dataset.si] });
    });

    /* ---------- activity (plain language) ---------- */
    const acts = [];
    let actFilter = 'all',
      actDirty = true;
    function addActivity(e) {
      const h = humanise(e);
      if (!h) return;
      const last = acts[acts.length - 1];
      if (h.key && last && last.key === h.key && e.ts - last.ts < 60) {
        last.n = h.count != null ? Math.max(last.n + 1, h.count - last.base + 1) : last.n + 1;
        last.ts = e.ts;
        if (h.key === 'det' && (h.conf ?? 0) > (last.conf ?? 0)) {
          last.conf = h.conf;
          last.text = h.text;
        }
      } else acts.push({ ...h, ts: e.ts, n: 1, base: h.count || 1 });
      if (acts.length > 1500) acts.splice(0, acts.length - 1500);
      actDirty = true;
    }
    root.querySelectorAll('[data-af]').forEach((b) =>
      b.addEventListener('click', () => {
        actFilter = b.dataset.af;
        root.querySelectorAll('[data-af]').forEach((x) => {
          x.classList.toggle('on', x === b);
          x.setAttribute('aria-pressed', String(x === b));
        });
        actDirty = true;
        renderActivity();
      }),
    );
    function renderActivity() {
      if (!actDirty) return;
      actDirty = false;
      const list = acts
        .filter(
          (a) => actFilter === 'all' || a.lv === 'alert' || a.lv === 'problem' || a.lv === 'warn',
        )
        .slice(-300)
        .reverse();
      $('acts').innerHTML = list.length
        ? list
            .map((a) => {
              const [ic, w] = LV_WORD[a.lv] || LV_WORD.info;
              const more =
                a.key === 'det' && a.n > 1
                  ? ` <span class="muted">(seen ${a.n} times, best ${confLevel(a.conf).pct}%)</span>`
                  : a.n > 1
                    ? ` <span class="muted">(×${a.n})</span>`
                    : '';
              const open = a.inc
                ? ` <button type="button" class="link" data-inc="${a.inc}">Show location</button>`
                : '';
              return `<li class="act ${a.lv}"><time>${clock(a.ts)}</time><span class="lv"><i aria-hidden="true">${ic}</i>${w}</span><span class="tx">${esc(a.text)}${more}${open}</span></li>`;
            })
            .join('')
        : '<li class="empty">Nothing to show yet.</li>';
    }

    /* ---------- technical log ---------- */
    $('lvchips').innerHTML = LEVELS.map(
      (l) =>
        `<button type="button" data-l="${l}" class="${lvOn.has(l) ? 'on' : ''}" aria-pressed="${lvOn.has(l)}">${l}</button>`,
    ).join('');
    $('lvchips').addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      const l = b.dataset.l;
      lvOn.has(l) ? lvOn.delete(l) : lvOn.add(l);
      b.classList.toggle('on', lvOn.has(l));
      b.setAttribute('aria-pressed', String(lvOn.has(l)));
      renderLogs(true);
    });
    $('src').addEventListener('change', () => renderLogs(true));
    $('q').addEventListener('input', () => renderLogs(true));
    $('follow').addEventListener('click', () => {
      follow = !follow;
      $('follow').classList.toggle('on', follow);
      $('follow').setAttribute('aria-pressed', String(follow));
    });
    $('export').addEventListener('click', () => {
      const blob = new Blob([events.map((e) => JSON.stringify(e)).join('\n') + '\n'], {
        type: 'application/x-ndjson',
      });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `sar-events-${S.state.flight_id || 'flight'}.jsonl`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });
    const details = (d) =>
      Object.entries(d || {})
        .filter(([, v]) => v !== null && v !== undefined && v !== '')
        .map(([k, v]) => {
          let s = Array.isArray(v)
            ? v.join(', ')
            : typeof v === 'number'
              ? Number.isInteger(v)
                ? v
                : /^(lat|lon)$/.test(k)
                  ? v.toFixed(6)
                  : +v.toFixed(3)
              : String(v);
          if (typeof s === 'string' && s.startsWith('data:')) s = '(image)';
          if (typeof s === 'string' && s.length > 60) s = s.slice(0, 57) + '…';
          return `<span class="kv"><i>${esc(k)}=</i>${esc(s)}</span>`;
        })
        .join('');
    let logShown = 0;
    function renderLogs(full) {
      const src = $('src').value,
        q = $('q').value.toLowerCase();
      const ok = (e) =>
        lvOn.has(e.level) &&
        (!src || e.source === src) &&
        (!q || (e.event + ' ' + JSON.stringify(e.data)).toLowerCase().includes(q));
      const body = $('logbody');
      const row = (e) =>
        `<tr class="${e.level}"><td class="t">${clockMs(e.ts)}</td><td><span class="lvb lv-${e.level}">${e.level}</span></td><td class="src">${esc(e.source)}</td><td>${esc(e.event)}</td><td>${details(e.data)}</td></tr>`;
      if (full) {
        const list = events.filter(ok).slice(-800).reverse();
        body.innerHTML =
          list.map(row).join('') ||
          '<tr><td colspan="5" class="empty">No log lines match.</td></tr>';
        logShown = events.length;
      } else {
        const fresh = events.slice(logShown).filter(ok).reverse();
        logShown = events.length;
        if (!fresh.length) return;
        if (body.querySelector('.empty')) body.innerHTML = '';
        body.insertAdjacentHTML('afterbegin', fresh.map(row).join(''));
        while (body.children.length > 800) body.lastChild.remove();
        if (follow) $('logwrap').scrollTop = 0;
      }
      $('logcount').textContent =
        `${events.length.toLocaleString('en-IN')} events received · newest at the top · debug lines hidden by default`;
    }

    /* ---------- charts (hand-made SVG, one axis each, hover tooltips, table view) ---------- */
    // CSS variables, so charts follow the light/dark theme (used in style="", not attributes)
    const C1 = 'var(--sar-chart-1, #18181b)',
      C2 = 'var(--sar-chart-2, #a1a1aa)';
    function chart(key, opt) {
      const host = $(key);
      host.querySelectorAll('.legend,svg,.tip,details,.empty').forEach((n) => n.remove());
      if (!opt.rows.length || opt.rows.every((r) => opt.series.every((s) => !r[s.key]))) {
        host.insertAdjacentHTML(
          'beforeend',
          `<p class="empty">${esc(opt.empty || 'No data yet.')}</p>`,
        );
        return;
      }
      if (opt.series.length > 1)
        host.insertAdjacentHTML(
          'beforeend',
          `<div class="legend">${opt.series.map((s) => `<span><i style="background:${s.color}"></i>${esc(s.label)}</span>`).join('')}</div>`,
        );
      const W = Math.max(280, host.clientWidth - 32),
        H = 210,
        Lm = opt.horizontal ? Math.min(210, W * 0.45) : 38,
        R = opt.horizontal ? 36 : 12,
        T = 14,
        B = opt.horizontal ? 20 : 30;
      const total = (r) => opt.series.reduce((a, s) => a + (r[s.key] || 0), 0);
      const max = Math.max(1, ...opt.rows.map(total));
      const nice = (m) => {
        const p = 10 ** Math.floor(Math.log10(m));
        const f = m / p;
        return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
      };
      const top = nice(max);
      const ticks = [0, top / 2, top];
      let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(opt.aria)}">`;
      const n = opt.rows.length;
      if (!opt.horizontal) {
        const ph = H - T - B,
          band = (W - Lm - R) / n,
          bw = Math.min(24, band * 0.7);
        for (const t of ticks) {
          const y = T + ph - (t / top) * ph;
          svg += `<line x1="${Lm}" x2="${W - R}" y1="${y}" y2="${y}" style="stroke:var(--border)"/><text x="${Lm - 6}" y="${y + 4}" text-anchor="end">${num(t)}</text>`;
        }
        opt.rows.forEach((r, i) => {
          const x = Lm + i * band + (band - bw) / 2;
          let y0 = T + ph;
          opt.series.forEach((s, si) => {
            const v = r[s.key] || 0;
            if (!v) return;
            const h = (v / top) * ph,
              gap = si > 0 ? 2 : 0;
            const y = y0 - h,
              last = opt.series.slice(si + 1).every((z) => !r[z.key]);
            const rr = last ? Math.min(4, bw / 2, h) : 0;
            svg += `<path d="M${x},${y0 - gap} V${y + rr} Q${x},${y} ${x + rr},${y} H${x + bw - rr} Q${x + bw},${y} ${x + bw},${y + rr} V${y0 - gap} Z" style="fill:${s.color}"/>`;
            y0 = y;
          });
          if (opt.marker != null && r.lo <= opt.marker && opt.marker < r.hi)
            svg += `<line x1="${x - 3}" x2="${x - 3}" y1="${T}" y2="${T + ph}" style="stroke:var(--fg)" stroke-dasharray="3 3"/><text x="${x + 1}" y="${T - 3}" class="strong">alerts from ${Math.round(opt.marker * 100)}%</text>`;
          if (i % Math.max(1, Math.ceil(n / Math.max(2, Math.floor(W / 70)))) === 0)
            svg += `<text x="${x + bw / 2}" y="${H - 10}" text-anchor="middle">${esc(r.label)}</text>`;
          svg += `<rect x="${Lm + i * band}" y="${T}" width="${band}" height="${ph}" fill="transparent" data-i="${i}"/>`;
        });
      } else {
        const pw = W - Lm - R,
          band = (H - T - B) / n,
          bh = Math.min(22, band * 0.7);
        for (const t of ticks) {
          const x = Lm + (t / top) * pw;
          svg += `<line x1="${x}" x2="${x}" y1="${T}" y2="${H - B}" style="stroke:var(--border)"/><text x="${x}" y="${H - 4}" text-anchor="middle">${num(t)}</text>`;
        }
        opt.rows.forEach((r, i) => {
          const y = T + i * band + (band - bh) / 2,
            v = r[opt.series[0].key] || 0,
            w = (v / top) * pw,
            rr = Math.min(4, bh / 2, w);
          svg += `<text x="${Lm - 8}" y="${y + bh / 2 + 4}" text-anchor="end" class="strong">${esc(r.label)}</text>`;
          if (w > 0)
            svg += `<path d="M${Lm},${y} H${Lm + w - rr} Q${Lm + w},${y} ${Lm + w},${y + rr} V${y + bh - rr} Q${Lm + w},${y + bh} ${Lm + w - rr},${y + bh} H${Lm} Z" style="fill:${opt.series[0].color}"/>`;
          svg += `<text x="${Lm + w + 6}" y="${y + bh / 2 + 4}" class="strong">${num(v)}</text>`;
          svg += `<rect x="0" y="${T + i * band}" width="${W}" height="${band}" fill="transparent" data-i="${i}"/>`;
        });
      }
      svg += '</svg>';
      host.insertAdjacentHTML('beforeend', svg + '<div class="tip" role="presentation"></div>');
      const tip = host.querySelector('.tip');
      host.querySelector('svg').addEventListener('mousemove', (e) => {
        const i = e.target.dataset?.i;
        if (i == null) {
          tip.style.display = 'none';
          return;
        }
        const r = opt.rows[+i],
          box = host.getBoundingClientRect();
        tip.innerHTML =
          `<b>${esc(r.tip || r.label)}</b><br>` +
          opt.series
            .map(
              (s) =>
                `${opt.series.length > 1 ? `<i class="sw" style="background:${s.color}"></i>` : ''}${esc(s.label)}: <b>${num(r[s.key] || 0)}</b>`,
            )
            .join('<br>');
        tip.style.display = 'block';
        tip.style.left =
          Math.min(e.clientX - box.left + 12, box.width - tip.offsetWidth - 4) + 'px';
        tip.style.top = e.clientY - box.top - 10 + 'px';
      });
      host.querySelector('svg').addEventListener('mouseleave', () => (tip.style.display = 'none'));
      host.insertAdjacentHTML(
        'beforeend',
        `<details class="tbl"><summary>Show as table</summary><table><tr><th>${esc(opt.col || '')}</th>${opt.series.map((s) => `<th>${esc(s.label)}</th>`).join('')}</tr>${opt.rows.map((r) => `<tr><td>${esc(r.tip || r.label)}</td>${opt.series.map((s) => `<td>${num(r[s.key] || 0)}</td>`).join('')}</tr>`).join('')}</table></details>`,
      );
    }

    function renderAnalytics() {
      const a = S.analytics;
      if (!a) {
        $('kpis').innerHTML = '<p class="empty">Waiting for data…</p>';
        return;
      }
      const t = a.totals,
        sk = t.polled ? (100 * t.skipped) / t.polled : 0;
      const by = a.incidents_by_status || {};
      const kpi = (l, v, s) =>
        `<div class="kpi"><b>${l}</b><span>${v}</span>${s ? `<small>${s}</small>` : ''}</div>`;
      $('kpis').innerHTML = [
        kpi(
          'People found',
          num(t.incidents),
          Object.entries(by)
            .map(([k, v]) => `${v} ${(STATUS_WORDS[k] || k).toLowerCase()}`)
            .join(' · ') || 'none yet',
        ),
        kpi('Photos checked', num(t.analysed), `${num(t.detections)} possible-person sightings`),
        kpi('Photos skipped', `${fmt(sk, 0)}%`, `${num(t.skipped)} failed a safety check`),
        kpi(
          'Connection uptime',
          `${fmt(t.link_up_pct, 0)}%`,
          `lost for ${dur(t.link_down_s)} in total`,
        ),
        kpi('Flight time', dur(a.elapsed_s), ''),
        kpi('AI cost', `₹${fmt(t.ai_spent_inr, 2)}`, `${num(t.ai_calls)} double-checks`),
        kpi(
          'Photos saved',
          `${fmt((t.disk_bytes ?? t.bytes_saved) / 1048576, 1)} MB`,
          `${num((t.history_frames || 0) + (t.hit_frames || 0))} photos on this computer`,
        ),
      ].join('');
      const tl = (a.timeline || []).slice(-30).map((b) => ({
        ...b,
        label: clock(b.t),
        tip: `${clock(b.t)} – next 10 s`,
      }));
      chart('ch-frames', {
        rows: tl,
        col: '10 seconds from',
        aria: 'Photos checked and skipped every 10 seconds',
        series: [
          { key: 'analysed', label: 'Checked', color: C1 },
          { key: 'skipped', label: 'Skipped', color: C2 },
        ],
      });
      chart('ch-dets', {
        rows: tl,
        col: '10 seconds from',
        aria: 'Possible people spotted every 10 seconds',
        series: [{ key: 'detections', label: 'Sightings', color: C1 }],
        empty: 'No sightings yet.',
      });
      chart('ch-conf', {
        rows: (a.confidence_bins || []).map((b) => ({
          ...b,
          label: Math.round(b.lo * 100) + '%',
          tip: `${Math.round(b.lo * 100)}–${Math.round(b.hi * 100)}% sure`,
        })),
        col: 'How sure',
        aria: 'How many sightings at each confidence level',
        series: [{ key: 'count', label: 'Sightings', color: C1 }],
        marker: A.threshold,
        empty: 'No sightings yet.',
      });
      chart('ch-skip', {
        rows: Object.entries(a.skip_reasons || {})
          .sort((x, y) => y[1] - x[1])
          .slice(0, 7)
          .map(([k, v]) => ({ label: skipWords(k), count: v })),
        horizontal: true,
        col: 'Reason',
        aria: 'Photos skipped, by reason',
        series: [{ key: 'count', label: 'Photos', color: C1 }],
        empty: 'No photos skipped so far.',
      });
    }

    function render(full) {
      renderBar();
      if (view === 'overview') renderOverview();
      else if (view === 'people') renderPeople();
      else if (view === 'activity') renderActivity();
      else if (view === 'analytics') renderAnalytics();
      else renderLogs(!!full);
      if ($('dlg').open) paintLoc(false);
    }

    let busy = false;
    async function tick() {
      if (busy) return;
      busy = true;
      try {
        const r = await A.poll();
        S.state = r.state || S.state;
        if (r.now) S.now = r.now;
        if (r.analytics) S.analytics = r.analytics;
        if (r.snapshots) S.snapshots = r.snapshots;
        for (const e of r.events || []) {
          events.push(e);
          addActivity(e);
          if (!sources.has(e.source)) {
            sources.add(e.source);
            $('src').insertAdjacentHTML('beforeend', `<option>${esc(e.source)}</option>`);
          }
        }
        if (events.length > 5000) {
          events.splice(0, events.length - 5000);
          logShown = Math.min(logShown, events.length);
        }
        if (known === null) known = new Set(incidents().map((i) => i.id));
        else
          for (const i of incidents())
            if (!known.has(i.id)) {
              known.add(i.id);
              alertNew(i);
            }
        render(false);
        A.onStatus?.(null);
      } catch (err) {
        A.onStatus?.(err);
      } finally {
        busy = false;
      }
    }
    tick();
    const timer = setInterval(tick, A.interval || 1000);
    return {
      stop: () => {
        clearInterval(timer);
        removeEventListener('sar:settings', onSettings);
      },
      tick,
    };
  }

  /* Adapter for a real ground station (this laptop, or another one on the network). */
  function groundAdapter(base, opts = {}) {
    base = (base || '').replace(/\/$/, '');
    let after = 0,
      n = 0;
    const j = (p, o) =>
      fetch(base + p, o).then((r) => {
        if (!r.ok) throw new Error(`${p} → HTTP ${r.status}`);
        return r.json();
      });
    return {
      title: opts.title || 'SAR Ground Station',
      modeLabel: opts.modeLabel || 'DRONE',
      threshold: 0.6,
      img: (p) => `${base}/media/${p}`,
      camera: { type: 'img', src: (st) => (st.edge_url ? `${st.edge_url}/stream.mjpg` : '') },
      async poll() {
        const slow = n++ % 3 === 0;
        const [state, ev, analytics, snapshots] = await Promise.all([
          j('/api/state'),
          j(`/api/events?after=${after}`),
          slow ? j('/api/analytics') : null,
          slow ? j('/api/snapshots?limit=300') : null,
        ]);
        if (ev.seq < after) after = 0; // ground station restarted
        after = ev.seq;
        this.modeLabel = state.mode === 'simulation' ? 'SIMULATION' : 'DRONE';
        return { state, events: ev.events, analytics, snapshots };
      },
      setStatus: opts.readOnly
        ? null
        : (id, s) => j(`/api/incidents/${id}/status/${s}`, { method: 'POST' }),
      faults: opts.readOnly
        ? null
        : {
            get: () => j('/api/sim/faults'),
            set: (b) =>
              j('/api/sim/faults', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(b),
              }),
          },
      onStatus: opts.onStatus,
    };
  }

  window.SARConsole = { mount, groundAdapter };
})();
