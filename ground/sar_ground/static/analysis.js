/* global L -- Leaflet, loaded by the page */
/* SAR Analysis view: one page per person found, for the people who decide whether to send a team.

   window.SARAnalysis.mount(root, ctx) -> { stop, refresh }
   ctx = window.SARApp (docs site) or a small stand-in (ground station's analysis.html):
     ctx.sources = { sim: Source, live: Source }
       Source = { id, label, connected, state, analytics, snapshots, events, img(path)->url,
                  setStatus?(id, status), updatedAt }
     ctx.on(type, fn) -> unsubscribe        types: 'data' (detail: source id), 'settings'
     ctx.settings = { coordFormat: 'both'|'decimal'|'dms', gpsAccuracyM, highThreshold,
                      mediumThreshold }
     ctx.activeSource() -> 'live' | 'sim'
     ctx.focusPerson = { source, id } | null    opened on mount / refresh, then cleared
     ctx.groundBase?() -> ground station URL for History ('' = this page's own server)
     ctx.history?() -> this browser's run list (practice flights, live connections)
     ctx.clearHistory?(origin?)

   Tabs: People found (one page per person) · History (every flight and practice run) · Logs.
   Every person, run and log says where it came from: Simulation or Real drone.

   Honesty rules this file follows (see docs: "What the numbers mean"):
   - The detector score is a ranking score, not a calibrated probability.
   - The AI double-check is a separate signal, shown separately, and may be wrong.
   - "Decision confidence" is a transparent points rule over the evidence, not a probability.
   - Every fact says where it came from: AI (what the cloud model said it saw), Measured
     (computed from sightings) or Estimate (a rough heuristic). Unknown stays unknown. */
(function () {
  const HFOV = (62.2 * Math.PI) / 180; // Raspberry Pi Camera V2, horizontal field of view
  const VFOV = (48.8 * Math.PI) / 180;
  const DEFAULT_ALT = 30; // planned survey height when telemetry has none
  const CEP_TO_95 = 2.08; // circular normal: 95% radius ≈ 2.08 × CEP (50%) radius
  const M_PER_DEG = 111320;
  const FALSE_STATUSES = new Set(['dismissed', 'false_alarm']);

  const esc = (s) =>
    String(s ?? '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
  const pct = (x) => `${Math.round((+x || 0) * 100)}%`;
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const num = (x) => (x == null || Number.isNaN(+x) ? null : +x);

  /* ---------------- geometry ---------------- */
  function offsetM(lat1, lon1, lat2, lon2) {
    const n = (lat2 - lat1) * M_PER_DEG,
      e = (lon2 - lon1) * M_PER_DEG * Math.cos((lat1 * Math.PI) / 180);
    return [n, e];
  }
  const distM = (a, b) => Math.hypot(...offsetM(a.lat, a.lon, b.lat, b.lon));
  function dms(v, pos, neg) {
    const h = v >= 0 ? pos : neg;
    v = Math.abs(v);
    let d = Math.floor(v),
      m = Math.floor((v - d) * 60),
      s = ((v - d) * 60 - m) * 60;
    if (s >= 59.995) {
      s = 0;
      m += 1;
    }
    if (m >= 60) {
      m = 0;
      d += 1;
    }
    return `${d}°${String(m).padStart(2, '0')}′${s.toFixed(2).padStart(5, '0')}″${h}`;
  }
  const dmsPair = (lat, lon) => `${dms(lat, 'N', 'S')} ${dms(lon, 'E', 'W')}`;
  const gsd = (alt, imgW) => (2 * alt * Math.tan(HFOV / 2)) / imgW; // metres per pixel
  function ago(sec) {
    if (sec == null || sec < 0) return '—';
    if (sec < 60) return `${Math.round(sec)} s ago`;
    if (sec < 3600) return `${Math.round(sec / 60)} min ago`;
    return `${(sec / 3600).toFixed(1)} h ago`;
  }
  const dur = (sec) =>
    sec < 90 ? `${Math.round(sec)} s` : `${(sec / 60).toFixed(sec < 600 ? 1 : 0)} min`;
  const clock = (ts) =>
    ts
      ? new Date(ts * 1000).toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        })
      : '—';

  const when = (ms) =>
    ms
      ? new Date(ms).toLocaleString([], {
          day: 'numeric',
          month: 'short',
          hour: '2-digit',
          minute: '2-digit',
        })
      : '—';
  /** 'sim' or 'real': the practice flight, a ground station started with `sar.py sim`, or the
      real drone. */
  const originOf = (srcId, state) =>
    srcId === 'sim' || /sim|sitl/i.test(state?.mode || '') ? 'sim' : 'real';
  const ORIGIN = { sim: 'Simulation', real: 'Real drone' };
  const badge = (o) => `<span class="sara-origin o-${o}">${ORIGIN[o]}</span>`;
  function download(name, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  const csvCell = (v) => {
    const t = String(v ?? '');
    return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  async function getJSON(url) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 4000);
    try {
      const r = await fetch(url, { signal: ctl.signal });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } finally {
      clearTimeout(t);
    }
  }

  /* ---------------- evidence model ---------------- */
  /** Everything the page knows about one incident, computed once per refresh. */
  function evidence(inc, src, S) {
    const sights = (src.snapshots || [])
      .filter((s) => s.incident_id === inc.id && s.lat != null)
      .sort((a, b) => a.frame_ts - b.frame_ts);
    const confs = sights.map((s) => +s.confidence).filter((x) => !Number.isNaN(x));
    const best = num(inc.best_confidence) ?? (confs.length ? Math.max(...confs) : 0);
    const mean = confs.length ? confs.reduce((a, b) => a + b, 0) / confs.length : best;
    const hits = Math.max(+inc.hits || 1, sights.length || 0);
    const tel = src.state?.telemetry || {};
    const alt = num(tel.alt_rel_m) > 5 ? +tel.alt_rel_m : DEFAULT_ALT;
    const altFromTel = num(tel.alt_rel_m) > 5;
    const now = Math.max(
      num(tel.ts) || 0,
      num(src.state?.now) || 0,
      ...(src.state?.incidents || []).map((i) => +i.last_seen || 0),
      ...(src.snapshots || []).slice(0, 5).map((s) => +s.frame_ts || 0),
    );

    // movement: first vs last sighting, compared with what GPS error alone could explain
    const gps = +S.gpsAccuracyM || 2.5;
    const noise = CEP_TO_95 * gps * Math.SQRT2; // 95% bound on the gap between two independent fixes
    let move = null;
    if (sights.length >= 2) {
      const a = sights[0],
        b = sights[sights.length - 1];
      const d = distM(a, b),
        t = Math.max(0, b.frame_ts - a.frame_ts);
      let far = 0;
      for (const s of sights) far = Math.max(far, distM(a, s));
      move = { d, t, far, noise, moved: d > noise, n: sights.length };
    }

    // uncertainty radius (95%): GPS term combined with the scatter of the sightings
    let rms = null;
    if (sights.length >= 2) {
      const c = { lat: +inc.lat, lon: +inc.lon };
      rms = Math.sqrt(sights.reduce((a, s) => a + distM(c, s) ** 2, 0) / sights.length);
    }
    const gps95 = CEP_TO_95 * gps;
    const radius = Math.sqrt(gps95 ** 2 + (rms ? (2 * rms) ** 2 : 0));

    // best photo: the one stored as best_image, else the highest score
    const bestShot =
      sights.find((s) => s.image_path === inc.best_image) ||
      sights.reduce((a, s) => (!a || s.confidence > a.confidence ? s : a), null);

    // box size on the ground (estimate) and the shape heuristic
    let box = null;
    const sized = sights.filter((s) => s.bw > 0 && s.bh > 0 && s.img_w > 0);
    if (sized.length) {
      const med = (arr) => {
        const v = [...arr].sort((x, y) => x - y);
        return v[Math.floor(v.length / 2)];
      };
      const g = gsd(alt, med(sized.map((s) => +s.img_w)));
      const w = med(sized.map((s) => s.bw * g)),
        h = med(sized.map((s) => s.bh * g));
      const long = Math.max(w, h),
        short = Math.min(w, h),
        ratio = long / Math.max(0.01, short);
      let shape;
      if (long > 2.2 || short > 1.4)
        shape = {
          word: 'Larger than one person',
          note: 'Box is bigger than a person seen from above: could be an object, a group, or two people close together.',
        };
      else if (ratio >= 1.8 && long >= 1.2)
        shape = {
          word: 'Long and thin: consistent with lying down',
          note: 'An adult lying flat is about 1.6–1.9 m long from above.',
        };
      else if (long < 1.2 && ratio < 1.6)
        shape = {
          word: 'Compact: consistent with sitting or standing',
          note: 'From straight above, a standing or sitting person covers well under 1.2 m.',
        };
      else shape = { word: 'Unclear shape', note: 'Box shape does not clearly match one posture.' };
      box = { w, h, ratio, g, n: sized.length, shape };
    }

    return {
      sights,
      confs,
      best,
      mean,
      hits,
      alt,
      altFromTel,
      now,
      move,
      rms,
      gps95,
      radius,
      bestShot,
      box,
    };
  }

  /** Transparent points rule. Returns { action, tone, score, factors[] }. */
  function decide(inc, ev, S) {
    const hi = +S.highThreshold || 0.8,
      mid = +S.mediumThreshold || 0.6;
    const aiConf = num(inc.ai_confidence);
    const f = [];
    // 1. strongest single detector score (up to 30 points)
    const p1 = 30 * clamp((ev.best - 0.5) / 0.45, 0, 1);
    f.push({
      k: 'Best detector score',
      v: pct(ev.best),
      pts: p1,
      max: 30,
      why: 'Higher onboard score on the clearest photo.',
    });
    // 2. average detector score across sightings (up to 15)
    const p2 = 15 * clamp((ev.mean - 0.5) / 0.45, 0, 1);
    f.push({
      k: 'Average detector score',
      v: `${pct(ev.mean)} over ${ev.confs.length || 1}`,
      pts: p2,
      max: 15,
      why: 'Consistently high scores are more convincing than one lucky frame.',
    });
    // 3. repeat sightings (up to 20): a fleeting glint rarely shows up pass after pass
    const p3 = 20 * clamp((ev.hits - 1) / 4, 0, 1);
    f.push({
      k: 'Times seen',
      v: `${ev.hits}×`,
      pts: p3,
      max: 20,
      why: 'Seen again on later passes or frames. 5 or more counts fully.',
    });
    // 4. cloud AI double-check (+35 … −45, 0 when not run)
    let p4 = 0,
      v4 = 'Not run';
    if (inc.verified === 1) {
      p4 = 35 * (aiConf ?? 0.7);
      v4 = `Says person${aiConf != null ? ` (${pct(aiConf)} sure)` : ''}`;
    } else if (inc.verified === 0) {
      p4 = -45 * (aiConf ?? 0.7);
      v4 = `Says no person${aiConf != null ? ` (${pct(aiConf)} sure)` : ''}`;
    }
    f.push({
      k: 'AI double-check',
      v: v4,
      pts: p4,
      max: 35,
      why: 'A second, separate opinion. It can be wrong, especially from straight above.',
    });
    const score = Math.round(clamp(p1 + p2 + p3 + p4, 0, 100));

    let action, tone, reason;
    if (FALSE_STATUSES.has(inc.status)) {
      action = 'Marked false alarm';
      tone = 'muted';
      reason = 'An operator marked this as a false alarm.';
    } else if (inc.status === 'rescued') {
      action = 'Rescued';
      tone = 'ok';
      reason = 'An operator marked this person as rescued.';
    } else if (inc.status === 'confirmed') {
      action = 'Send a team now';
      tone = 'danger';
      reason = 'An operator confirmed this person.';
    } else if (inc.verified === 0 && (aiConf ?? 0.7) >= 0.6 && ev.best < hi) {
      action = 'Likely false alarm';
      tone = 'muted';
      reason =
        'The AI double-check says no person and the detector score is not high. Glance at the photo to be sure.';
    } else if (score >= 70 && (inc.verified === 1 || ev.hits >= 3)) {
      action = 'Send a team now';
      tone = 'danger';
      reason = 'Strong detector score, seen repeatedly and/or confirmed by the AI double-check.';
    } else if (ev.hits <= 1 && inc.verified == null && ev.best < hi) {
      action = 'Waiting for more sightings';
      tone = 'warn';
      reason = `Seen once, below the High band (${pct(hi)}), no AI double-check yet.`;
    } else {
      action = 'Check the photo first';
      tone = 'accent';
      reason =
        ev.best < mid
          ? 'Weak evidence: look at the photo before deciding.'
          : 'Mixed evidence: a person should look at the photo before sending a team.';
    }
    return { action, tone, reason, score, factors: f };
  }
  const RANK = {
    'Send a team now': 0,
    'Check the photo first': 1,
    'Waiting for more sightings': 2,
    'Likely false alarm': 3,
    Rescued: 4,
    'Marked false alarm': 5,
  };

  /* ---------------- plain-words AI fields ---------------- */
  const AI_FIELDS = [
    ['posture', 'Body position', { lying: 'Lying down', sitting: 'Sitting', standing: 'Standing' }],
    ['signs_of_movement', 'Moving', { yes: 'Yes, movement visible', no: 'No movement visible' }],
    ['waving_or_signalling', 'Waving or signalling', { yes: 'Yes', no: 'No' }],
    ['in_water', 'In water', { yes: 'Yes', no: 'No' }],
    ['partly_covered', 'Partly covered (debris, branches…)', { yes: 'Yes', no: 'No' }],
  ];
  const UNKNOWN = 'Not visible / unknown';

  /* ---------------- area searched (only when the track allows it) ---------------- */
  function areaSearched(state) {
    const tr = state?.track || [];
    const alt = num(state?.telemetry?.alt_rel_m);
    if (tr.length < 10 || !(alt > 5)) return null;
    // lower bound: a disc of half the footprint's SHORT side around each track point, on a 5 m grid
    const r = alt * Math.tan(VFOV / 2),
      cell = 5,
      lat0 = tr[0][0],
      lon0 = tr[0][1],
      seen = new Set(),
      k = Math.ceil(r / cell);
    for (const [lat, lon] of tr) {
      const [n, e] = offsetM(lat0, lon0, lat, lon);
      const ci = Math.round(n / cell),
        cj = Math.round(e / cell);
      for (let i = -k; i <= k; i++)
        for (let j = -k; j <= k; j++)
          if (Math.hypot(i, j) * cell <= r) seen.add(`${ci + i},${cj + j}`);
    }
    return { m2: seen.size * cell * cell, alt, r };
  }

  /* ---------------- view ---------------- */
  function mount(root, ctx) {
    const S = ctx.settings || {};
    let srcId = ctx.focusPerson?.source || ctx.activeSource?.() || 'sim';
    let selId = null,
      shotId = null,
      map = null,
      layers = null,
      sigList = '',
      sigDetail = '',
      sigTop = '';
    let tab = 'people',
      past = null, // a stored flight opened from History: { flight, src }
      flights = null, // ground station's flight list, or { error }
      logLevel = 'info',
      logText = '',
      histFilter = 'all',
      sigLogs = '',
      histAt = 0;
    root.classList.add('sara');
    root.innerHTML = `
      <div class="sara-head">
        <div>
          <h1 class="sara-title">Analysis</h1>
          <p class="sara-sub">Who was found, how sure we are, where to send the team, and every flight so far.</p>
        </div>
        <div class="sara-seg" role="group" aria-label="Data from">
          <button type="button" data-src="sim">Practice flight</button>
          <button type="button" data-src="live">Live drone</button>
        </div>
      </div>
      <div class="sara-tabs" role="tablist" aria-label="Analysis sections">
        <button type="button" role="tab" data-tab="people">People found</button>
        <button type="button" role="tab" data-tab="history">History</button>
        <button type="button" role="tab" data-tab="logs">Logs</button>
      </div>
      <div class="sara-pane" data-pane="people">
        <div class="sara-pastbar card" hidden></div>
        <section class="sara-sum" aria-label="Flight summary"></section>
        <div class="sara-body">
          <nav class="sara-list" aria-label="People found, most urgent first"></nav>
          <article class="sara-detail" aria-live="polite">
            <div class="sara-d-main"></div>
            <div class="sara-d-where card" hidden>
              <h2>Where</h2>
              <div class="sara-coords"></div>
              <div class="sara-map" role="img" aria-label="Map with the estimated position and its uncertainty circle"></div>
            </div>
            <div class="sara-d-photos"></div>
          </article>
        </div>
      </div>
      <div class="sara-pane" data-pane="history" hidden></div>
      <div class="sara-pane" data-pane="logs" hidden>
        <div class="sara-logbar">
          <label>Show <select data-loglevel>
            <option value="debug">Everything</option>
            <option value="info" selected>Normal and above</option>
            <option value="warn">Warnings and problems</option>
            <option value="alert">People found only</option>
          </select></label>
          <label>Search <input type="search" data-logtext placeholder="e.g. battery, #2, AI"></label>
          <button type="button" class="btn" data-logdl>Download log</button>
        </div>
        <p class="sara-note sara-logsrc"></p>
        <div class="sara-logwrap"><table class="sara-log"><thead><tr><th>Time</th><th>Level</th><th>Part</th><th>What happened</th><th>Details</th></tr></thead><tbody></tbody></table></div>
      </div>`;
    const $ = (s) => root.querySelector(s);

    function source() {
      if (srcId === 'past' && past) return past.src;
      return ctx.sources?.[srcId] || { snapshots: [], state: null };
    }
    function origin() {
      if (srcId === 'past' && past) return past.flight.mode === 'simulation' ? 'sim' : 'real';
      return originOf(srcId, source().state);
    }
    function incidents() {
      const src = source();
      return (src.state?.incidents || []).map((inc) => {
        const ev = evidence(inc, src, S);
        return { inc, ev, d: decide(inc, ev, S) };
      });
    }
    const base = () => (ctx.groundBase ? ctx.groundBase() || '' : '').replace(/\/$/, '');

    /* ----- summary + ranked list ----- */
    function renderTop(rows) {
      const src = source();
      const real = rows.filter((r) => !(r.inc.verified === 0 || FALSE_STATUSES.has(r.inc.status)));
      const need = rows.filter((r) =>
        ['Send a team now', 'Check the photo first', 'Waiting for more sightings'].includes(
          r.d.action,
        ),
      );
      const confirmed = rows.filter((r) => ['confirmed', 'rescued'].includes(r.inc.status));
      const fa = rows.length - real.length;
      const area = areaSearched(src.state);
      const tiles = [
        ['People found', real.length, 'Detections not ruled out by the AI or an operator'],
        ['Need action', need.length, 'Waiting for a decision'],
        ['Confirmed', confirmed.length, 'Confirmed or rescued by an operator'],
        ['False alarms', fa, 'AI said no person, or an operator dismissed it'],
      ];
      if (area)
        tiles.push([
          'Area seen',
          area.m2 >= 10000 ? `${(area.m2 / 10000).toFixed(2)} ha` : `${Math.round(area.m2)} m²`,
          `At least this much ground passed under the camera (flight track × camera footprint at ${Math.round(area.alt)} m). A lower bound; seeing ground is not the same as searching it well.`,
        ]);
      tiles.unshift(['Data from', ORIGIN[origin()], 'Simulation or the real drone']);
      const sig = JSON.stringify(tiles) + srcId + src.connected;
      if (sig === sigTop) return;
      sigTop = sig;
      $('.sara-sum').innerHTML = !src.connected
        ? `<div class="sara-empty">${
            srcId === 'live'
              ? `The live drone is not connected. ${ctx.go ? '<button type="button" class="btn" data-go="#/live">Connect the drone</button>' : ''} Past flights are under <b>History</b>.`
              : `The practice flight has not started. ${ctx.go ? '<button type="button" class="btn primary" data-go="#/sim">Go to Simulation and press Start</button>' : ''}`
          }</div>`
        : tiles
            .map(
              ([k, v, t]) =>
                `<div class="sara-tile${k === 'Data from' ? ` o-${origin()}` : ''}" title="${esc(t)}"><span>${esc(k)}</span><b>${esc(v)}</b></div>`,
            )
            .join('');
    }

    function renderList(rows) {
      const sig =
        JSON.stringify(
          rows.map((r) => [
            r.inc.id,
            r.d.action,
            r.d.score,
            r.inc.status,
            r.inc.hits,
            r.inc.description,
          ]),
        ) +
        selId +
        origin();
      if (sig === sigList) return;
      sigList = sig;
      const el = $('.sara-list');
      const had = el.contains(document.activeElement) ? document.activeElement.dataset.id : null;
      el.innerHTML = rows.length
        ? `<h2 class="sara-h2">Most urgent first</h2><ol>${rows
            .map(
              ({
                inc,
                d,
              }) => `<li><button type="button" class="sara-item tone-${d.tone}" data-id="${inc.id}" aria-current="${inc.id === selId}">
                <span class="sara-item-top"><b>Person #${inc.id}</b><span class="sara-pill tone-${d.tone}">${esc(d.action)}</span></span>
                <span class="sara-item-src">${badge(origin())} <code>${(+inc.lat).toFixed(5)}, ${(+inc.lon).toFixed(5)}</code></span>
                <span class="sara-item-desc">${esc(inc.description || '')}</span>
                <span class="sara-item-meta">Decision score ${d.score}/100 · seen ${inc.hits}× · <span data-ago="${inc.id}"></span></span>
              </button></li>`,
            )
            .join('')}</ol>`
        : `<p class="sara-empty">${source().connected ? 'No one found yet. People appear here as soon as the detector reports them.' : 'No data yet.'}</p>`;
      if (had) el.querySelector(`[data-id="${had}"]`)?.focus();
    }

    /* ----- one person ----- */
    function factorRows(d) {
      return d.factors
        .map((f) => {
          const w = Math.min(100, (Math.abs(f.pts) / 45) * 100);
          return `<tr><th scope="row">${esc(f.k)}<small>${esc(f.why)}</small></th><td>${esc(f.v)}</td>
            <td class="sara-pts ${f.pts < 0 ? 'neg' : ''}"><span class="sara-bar" style="--w:${w}%"></span>${f.pts >= 0 ? '+' : '−'}${Math.abs(f.pts).toFixed(0)}</td></tr>`;
        })
        .join('');
    }
    const tag = (k) =>
      `<span class="sara-tag t-${k}" title="${
        {
          ai: 'What the cloud AI said it saw in one photo. It can be wrong.',
          measured: 'Computed from the sightings and GPS.',
          estimate: 'A rough rule of thumb, not a measurement.',
        }[k]
      }">${{ ai: 'AI', measured: 'Measured', estimate: 'Estimate' }[k]}</span>`;

    function renderMain(inc, ev, d) {
      const a = inc.assessment && typeof inc.assessment === 'object' ? inc.assessment : null;
      const src = source();
      const since = ev.now && inc.last_seen ? ev.now - inc.last_seen : null;
      let moveTxt;
      if (!ev.move) moveTxt = 'Seen once: movement cannot be measured yet.';
      else if (!ev.move.moved)
        moveTxt = `First and last sightings are ~${Math.max(1, Math.round(ev.move.d))} m apart over ${dur(ev.move.t)} (${ev.move.n} sightings). GPS error alone (~${ev.move.noise.toFixed(0)} m) could explain that, so movement is not confirmed. It is not ruled out either.`;
      else
        moveTxt = `Moved ~${Math.round(ev.move.d)} m in ${dur(ev.move.t)} (about ${((ev.move.d / Math.max(1, ev.move.t)) * 60).toFixed(0)} m/min), more than GPS error alone (~${ev.move.noise.toFixed(0)} m) explains. They may be walking; the team should expect them to have moved.`;
      const aiRows = AI_FIELDS.map(([k, label, words]) => {
        const v = a?.[k];
        const txt = words[v] || UNKNOWN;
        return `<div class="sara-fact ${txt === UNKNOWN ? 'unk' : ''}"><dt>${esc(label)} ${tag('ai')}</dt><dd>${esc(txt)}</dd></div>`;
      }).join('');
      const hazards = a?.visible_hazards ? esc(a.visible_hazards) : a ? 'None mentioned' : UNKNOWN;
      const statusBtns = src.setStatus
        ? `<div class="sara-status" role="group" aria-label="Mark this person">${[
            ['confirmed', 'Confirm person'],
            ['rescued', 'Rescued'],
            ['dismissed', 'False alarm'],
            ['new', 'Undo'],
          ]
            .map(
              ([s, l]) =>
                `<button type="button" class="btn ${s === 'confirmed' ? 'primary' : ''}" data-status="${s}" ${s === 'new' ? '' : `aria-pressed="${inc.status === s}"`}>${l}</button>`,
            )
            .join('')}</div>`
        : '';
      return `
        <div class="card sara-decision tone-${d.tone}">
          <div class="sara-dec-top">
            <div>
              <p class="sara-k">${badge(origin())} Person #${inc.id} · recommended action</p>
              <h2 class="sara-action">${esc(d.action)}</h2>
              <p class="sara-reason">${esc(d.reason)}</p>
            </div>
            <div class="sara-score" role="img" aria-label="Decision score ${d.score} out of 100">
              <svg viewBox="0 0 36 36" aria-hidden="true"><circle cx="18" cy="18" r="15.9" class="trk"/><circle cx="18" cy="18" r="15.9" class="val" stroke-dasharray="${d.score} 100"/></svg>
              <b>${d.score}</b><span>of 100</span>
            </div>
          </div>
          ${statusBtns}
          <details class="sara-why">
            <summary>How this score is worked out</summary>
            <table class="sara-factors"><tbody>${factorRows(d)}</tbody></table>
            <p class="sara-note">This is a <b>rule-based summary of the evidence</b>, not a calibrated probability. 70 or more with a confirming AI check or 3+ sightings → "Send a team now". The onboard detector's score ranks detections, but raw scores from detectors like this are not true "% chance" values until they are checked against real field data. The AI double-check is a separate opinion and can be wrong, especially on small, top-down views.</p>
          </details>
        </div>

        ${renderGlance(inc, ev, d)}

        <div class="card sara-state">
          <h2>State of the person</h2>
          <p class="sara-desc">${inc.description ? `“${esc(inc.description)}”` : ''} ${a || inc.verified != null ? tag('ai') : ''}</p>
          ${a ? '' : `<p class="sara-note">${inc.verified == null ? 'The AI double-check was off or skipped for this person, so the fields below are unknown.' : 'The AI double-check gave no detail for these fields.'}</p>`}
          <dl class="sara-facts">
            ${aiRows}
            <div class="sara-fact ${hazards === UNKNOWN ? 'unk' : ''}"><dt>Hazards seen nearby ${tag('ai')}</dt><dd>${hazards}</dd></div>
            <div class="sara-fact"><dt>Movement between sightings ${tag('measured')}</dt><dd>${esc(moveTxt)}</dd></div>
            <div class="sara-fact"><dt>Last seen ${tag('measured')}</dt><dd><span data-ago="${inc.id}">${since == null ? '—' : ago(since)}</span> · at ${clock(inc.last_seen)} · first seen ${clock(inc.first_seen)}</dd></div>
            ${
              ev.box
                ? `<div class="sara-fact"><dt>Size on the ground ${tag('estimate')}</dt><dd>${ev.box.w.toFixed(1)} × ${ev.box.h.toFixed(1)} m (detection box × ${(ev.box.g * 100).toFixed(1)} cm per pixel at ${Math.round(ev.alt)} m${ev.altFromTel ? '' : ', assumed height'})</dd></div>
                   <div class="sara-fact"><dt>Shape of the box ${tag('estimate')}</dt><dd>${esc(ev.box.shape.word)}<small>${esc(ev.box.shape.note)} This is a rough rule of thumb from box shape, not posture recognition. From straight above, sitting, lying and curled-up people can look alike, and a person lying diagonally makes a squarer box.</small></dd></div>`
                : ''
            }
          </dl>
          <p class="sara-note">Injuries, breathing and consciousness cannot be judged from a 30 m photo. The team must assess the person on arrival.</p>
        </div>`;
    }

    /** The facts a rescuer asks for first, all in one place. */
    function renderGlance(inc, ev, d) {
      const src = source();
      const aiConf = num(inc.ai_confidence);
      const ai =
        inc.verified === 1
          ? `Says person${aiConf != null ? `, ${pct(aiConf)} sure` : ''}`
          : inc.verified === 0
            ? `Says no person${aiConf != null ? `, ${pct(aiConf)} sure` : ''}`
            : 'Not run (off, skipped or waiting)';
      const flight = src.state?.flight_id;
      const status =
        {
          new: 'New: waiting for a decision',
          confirmed: 'Confirmed by an operator',
          rescued: 'Rescued',
          dismissed: 'Marked false alarm',
        }[inc.status] || inc.status;
      return `<div class="card sara-glance">
        <h2>At a glance <small>Person #${inc.id}</small></h2>
        <dl class="sara-glist">
          <div><dt>Source</dt><dd>${badge(origin())}${flight ? ` <small>flight ${esc(flight)}</small>` : ''}</dd></div>
          <div><dt>GPS location</dt><dd><code>${(+inc.lat).toFixed(7)}, ${(+inc.lon).toFixed(7)}</code> <small>± ${Math.round(ev.radius)} m (95%) · ${dmsPair(+inc.lat, +inc.lon)}</small></dd></div>
          <div><dt>Confidence</dt><dd><b>${d.score}/100</b> decision score <small>· detector best ${pct(ev.best)}, average ${pct(ev.mean)} · AI double-check: ${esc(ai)}</small></dd></div>
          <div><dt>Description</dt><dd>${inc.description ? esc(inc.description) : '<span class="unk">None yet: the AI double-check gives the description, and it was off or has not run.</span>'}</dd></div>
          <div><dt>Status</dt><dd>${esc(status)}</dd></div>
          <div><dt>Seen</dt><dd>${ev.hits}× between ${clock(inc.first_seen)} and ${clock(inc.last_seen)}</dd></div>
        </dl>
      </div>`;
    }

    function renderCoords(inc, ev) {
      const lat = +inc.lat,
        lon = +inc.lon,
        fmt = S.coordFormat || 'both';
      const dec = `${lat.toFixed(7)}, ${lon.toFixed(7)}`;
      const rows = [];
      if (fmt !== 'dms') rows.push(['Decimal', dec]);
      if (fmt !== 'decimal') rows.push(['DMS', dmsPair(lat, lon)]);
      const copyTxt = fmt === 'dms' ? dmsPair(lat, lon) : dec;
      return `
        ${rows.map(([k, v]) => `<div class="sara-coord"><span>${k}</span><code>${v}</code></div>`).join('')}
        <p class="sara-radius">± <b>${Math.round(ev.radius)} m</b> (95%) ${tag('estimate')}</p>
        <div class="sara-actions">
          <button type="button" class="btn primary" data-copy="${esc(copyTxt)}">Copy coordinates</button>
          <a class="btn" target="_blank" rel="noopener" href="https://www.google.com/maps/search/?api=1&query=${lat.toFixed(7)},${lon.toFixed(7)}">Open in Google Maps ↗</a>
        </div>
        <details class="sara-why">
          <summary>How the ± radius is worked out</summary>
          <p class="sara-note"><code>radius = √( (2.08 × GPS)² + (2 × spread)² )</code></p>
          <ul class="sara-note">
            <li><b>GPS</b> = ${(+S.gpsAccuracyM || 2.5).toFixed(1)} m: typical accuracy (CEP: half of fixes fall inside this radius) of the GPS module (u-blox NEO-7M). The u-blox 7 datasheet gives 2.5 m CEP without SBAS, in open sky; trees, buildings and a fresh fix make it worse. Change it in Settings. × 2.08 turns it into a 95% radius (${ev.gps95.toFixed(1)} m).</li>
            <li><b>spread</b> = ${ev.rms == null ? 'not known yet (one sighting)' : `${ev.rms.toFixed(1)} m`}: how far the ${ev.sights.length} sightings scatter around their average (RMS).</li>
            <li>Not included: tilt/heading errors of the drone and uneven ground. Those grow toward the photo edges, so treat this as a minimum.</li>
          </ul>
          <p class="sara-note">The shown point is the average of all sightings of this person.</p>
        </details>`;
    }

    function renderPhotos(inc, ev) {
      const src = source();
      const shot = ev.sights.find((s) => s.id === shotId) || ev.bestShot;
      if (!shot)
        return `<div class="card"><h2>Photos</h2><p class="sara-empty">No photo stored for this person yet.</p></div>`;
      const box =
        shot.bw > 0 && shot.img_w > 0
          ? `<span class="sara-box" style="left:${((shot.cx - shot.bw / 2) / shot.img_w) * 100}%;top:${((shot.cy - shot.bh / 2) / shot.img_h) * 100}%;width:${(shot.bw / shot.img_w) * 100}%;height:${(shot.bh / shot.img_h) * 100}%"></span>`
          : '';
      const list = ev.sights.slice(-40);
      return `<div class="card">
        <h2>${shot === ev.bestShot ? 'Clearest photo' : 'Selected photo'} <small>${pct(shot.confidence)} detector score · ${clock(shot.frame_ts)}</small></h2>
        <figure class="sara-photo"><img src="${esc(src.img(shot.image_path))}" alt="Drone photo of person #${inc.id}, sighting at ${clock(shot.frame_ts)}">${box}</figure>
        <h3 class="sara-h3">All sightings (${ev.sights.length}${ev.sights.length > 40 ? ', latest 40' : ''})</h3>
        <ol class="sara-strip">${list
          .map(
            (
              s,
            ) => `<li><button type="button" data-shot="${s.id}" aria-pressed="${s === shot}" aria-label="Sighting at ${clock(s.frame_ts)}, score ${pct(s.confidence)}">
              <img src="${esc(src.img(s.image_path))}" alt="" loading="lazy"><span>${clock(s.frame_ts)}<b>${pct(s.confidence)}</b></span></button></li>`,
          )
          .join('')}</ol>
      </div>`;
    }

    function paintMap(inc, ev) {
      if (!window.L) return;
      const el = $('.sara-map');
      if (!map) {
        map = L.map(el, { zoomControl: true, attributionControl: true, scrollWheelZoom: false });
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
          maxZoom: 19,
          className: 'sara-tiles',
          attribution: '© OpenStreetMap',
        }).addTo(map);
        layers = L.layerGroup().addTo(map);
        new ResizeObserver(() => map && map.invalidateSize()).observe(el);
      }
      layers.clearLayers();
      const c = [+inc.lat, +inc.lon];
      L.circle(c, { radius: ev.radius, className: 'sara-circle', weight: 2 }).addTo(layers);
      for (const s of ev.sights)
        L.circleMarker([s.lat, s.lon], { radius: 3, className: 'sara-pt', weight: 1 }).addTo(
          layers,
        );
      L.circleMarker(c, { radius: 6, className: 'sara-center', weight: 2 }).addTo(layers);
      map.invalidateSize();
      map.setView(c, ev.radius > 30 ? 17 : 19, { animate: false });
    }

    function renderDetail(rows) {
      const row = rows.find((r) => r.inc.id === selId);
      const main = $('.sara-d-main'),
        where = $('.sara-d-where'),
        photos = $('.sara-d-photos');
      if (!row) {
        sigDetail = '';
        main.innerHTML = rows.length
          ? '<p class="sara-empty">Choose a person on the left.</p>'
          : '';
        where.hidden = true;
        photos.innerHTML = '';
        return;
      }
      const { inc, ev, d } = row;
      const sig = JSON.stringify([
        inc,
        d.score,
        d.action,
        ev.sights.length,
        shotId,
        S.coordFormat,
        S.gpsAccuracyM,
        S.highThreshold,
        S.mediumThreshold,
        srcId,
      ]);
      if (sig !== sigDetail) {
        const fresh = !sigDetail.includes(`"id":${inc.id},`);
        const focusSel =
          root.contains(document.activeElement) && document.activeElement.closest('.sara-detail')
            ? focusKey(document.activeElement)
            : null;
        sigDetail = sig;
        main.innerHTML = renderMain(inc, ev, d);
        where.hidden = false;
        $('.sara-coords').innerHTML = renderCoords(inc, ev);
        photos.innerHTML = renderPhotos(inc, ev);
        paintMap(inc, ev);
        if (focusSel) root.querySelector(focusSel)?.focus();
        if (fresh)
          for (const det of root.querySelectorAll('.sara-detail details')) det.open = false;
      }
    }
    // keep keyboard focus on "the same" control after a re-render
    function focusKey(el) {
      for (const a of ['data-status', 'data-shot', 'data-copy'])
        if (el.hasAttribute(a)) return `[${a}="${CSS.escape(el.getAttribute(a))}"]`;
      if (el.tagName === 'SUMMARY') return null;
      return null;
    }

    /* ----- CSV of the people on screen (or of a stored flight) ----- */
    function peopleCsv() {
      const src = source(),
        o = ORIGIN[origin()];
      const head = [
        'person',
        'source',
        'flight',
        'latitude',
        'longitude',
        'radius_95_m',
        'decision_score',
        'recommended_action',
        'detector_best',
        'ai_double_check',
        'ai_confidence',
        'description',
        'status',
        'times_seen',
        'first_seen',
        'last_seen',
        'google_maps',
      ];
      const iso = (t) => (t ? new Date(t * 1000).toISOString() : '');
      const lines = incidents().map(({ inc, ev, d }) =>
        [
          inc.id,
          o,
          src.state?.flight_id || '',
          (+inc.lat).toFixed(7),
          (+inc.lon).toFixed(7),
          Math.round(ev.radius),
          d.score,
          d.action,
          ev.best.toFixed(2),
          inc.verified === 1 ? 'person' : inc.verified === 0 ? 'no person' : 'not run',
          inc.ai_confidence ?? '',
          inc.description || '',
          inc.status,
          ev.hits,
          iso(inc.first_seen),
          iso(inc.last_seen),
          `https://www.google.com/maps/search/?api=1&query=${(+inc.lat).toFixed(7)},${(+inc.lon).toFixed(7)}`,
        ]
          .map(csvCell)
          .join(','),
      );
      return [head.join(','), ...lines].join('\n');
    }

    /* ----- stored flight opened from History ----- */
    async function openPast(f) {
      const b = base(),
        q = encodeURIComponent(f.id);
      const pastbar = $('.sara-pastbar');
      pastbar.hidden = false;
      pastbar.innerHTML = `<p>Loading flight ${esc(f.id)}…</p>`;
      tab = 'people';
      try {
        const [inc, snaps, evs] = await Promise.all([
          getJSON(`${b}/api/flights/${q}/incidents`),
          getJSON(`${b}/api/snapshots?flight_id=${q}&limit=1000`),
          getJSON(`${b}/api/flights/${q}/events?limit=5000`),
        ]);
        past = {
          flight: f,
          src: {
            id: 'past',
            label: `Flight ${f.id}`,
            connected: true,
            state: { incidents: inc, flight_id: f.id, mode: f.mode, now: f.ended_at },
            snapshots: snaps,
            events: evs,
            img: (p) => `${b}/media/${p}`,
            setStatus: null,
          },
        };
        srcId = 'past';
        selId = null;
        sigList = sigDetail = sigTop = sigLogs = '';
      } catch (err) {
        pastbar.innerHTML = `<p>Could not load flight ${esc(f.id)} from the ground station: ${esc(err.message)}</p>`;
        return;
      }
      refresh();
    }
    function renderPastbar() {
      const bar = $('.sara-pastbar');
      if (srcId !== 'past' || !past) {
        bar.hidden = true;
        return;
      }
      const f = past.flight,
        sm = f.summary || {};
      bar.hidden = false;
      bar.innerHTML = `<div class="sara-pastrow">
          <div><p class="sara-k">${badge(origin())} Stored flight · read only</p>
          <h2>Flight ${esc(f.id)} <small>${when(f.started_at * 1000)}${sm.duration_s ? ` · ${dur(sm.duration_s)}` : ''}</small></h2></div>
          <div class="sara-actions"><button type="button" class="btn" data-csv>Download people (CSV)</button><button type="button" class="btn" data-back>Back to ${ctx.sources?.live?.connected ? 'the live drone' : 'current data'}</button></div>
        </div>`;
    }

    /* ----- History: every flight and practice run ----- */
    async function loadFlights() {
      flights = { loading: true };
      renderHistory();
      try {
        const [list, cloud] = await Promise.all([
          getJSON(`${base()}/api/flights`),
          getJSON(`${base()}/api/cloud`).catch(() => null),
        ]);
        flights = { list, cloud };
      } catch (err) {
        flights = { error: err.message };
      }
      renderHistory();
    }
    const cell = (v, unit = '') => (v == null || v === '' ? '—' : `${v}${unit}`);
    function flightRow(f) {
      const sm = f.summary || {},
        o = f.mode === 'simulation' ? 'sim' : 'real';
      const end = f.ended_at || f.started_at;
      const bat =
        sm.battery_start_v != null
          ? `${(+sm.battery_start_v).toFixed(1)} → ${(+sm.battery_end_v).toFixed(1)} V`
          : '—';
      return `<tr class="o-${o}">
        <td>${when(f.started_at * 1000)}${f.current ? ' <em class="sara-now">running now</em>' : ''}<small>${esc(f.id)}</small></td>
        <td>${badge(o)}</td>
        <td>${sm.duration_s ? dur(sm.duration_s) : dur(Math.max(0, end - f.started_at))}</td>
        <td><b>${cell(sm.people_found ?? f.incident_count)}</b></td>
        <td>${cell(sm.confirmed)} / ${cell(sm.rescued)}</td>
        <td>${cell(sm.false_alarms)}</td>
        <td>${cell(sm.best_confidence != null ? pct(sm.best_confidence) : null)}</td>
        <td>${cell(sm.ai_calls)}</td>
        <td>${cell(sm.frames_analysed)}</td>
        <td>${cell(sm.connections)}${sm.link_up_pct != null ? `<small>link up ${sm.link_up_pct}%</small>` : ''}</td>
        <td>${bat}${sm.max_alt_m ? `<small>max ${sm.max_alt_m} m</small>` : ''}</td>
        <td>${f.details_kept ? 'Full record' : '<span class="unk">Summary only</span>'}</td>
        <td class="sara-ract">${f.details_kept ? `<button type="button" class="btn" data-open="${esc(f.id)}">Open</button>` : ''}</td>
      </tr>`;
    }
    function runRow(r) {
      const secs = Math.max(0, (r.last - r.started) / 1000);
      return `<tr class="o-${r.origin}">
        <td>${when(r.started)}${r.flightId ? `<small>${esc(r.flightId)}</small>` : ''}</td>
        <td>${badge(r.origin)}</td>
        <td>${r.source === 'sim' ? 'Practice flight (this browser)' : `Connected to ${esc(r.url || 'ground station')}`}</td>
        <td>${dur(secs)}</td>
        <td><b>${r.people}</b></td>
        <td>${r.confirmed} / ${r.rescued}</td>
        <td>${r.falseAlarms}</td>
        <td>${r.bestConfidence ? pct(r.bestConfidence) : '—'}</td>
        <td>${r.aiChecks}</td>
        <td>${cell(r.frames)}</td>
      </tr>`;
    }
    function renderHistory() {
      const pane = $('[data-pane="history"]');
      if (tab !== 'history') return;
      const keep = (o) => histFilter === 'all' || histFilter === o;
      const fl = flights?.list?.filter((f) => keep(f.mode === 'simulation' ? 'sim' : 'real'));
      const runs = (ctx.history?.() || []).filter((r) => keep(r.origin));
      const where = base() || 'this ground station';
      let stored;
      if (!flights || flights.loading) stored = `<p class="sara-note">Reading ${esc(where)} …</p>`;
      else if (flights.error)
        stored = `<p class="sara-empty">The ground station at <b>${esc(where)}</b> is not answering (${esc(flights.error)}). Start it on the laptop with <code>py sar.py drone</code> (or <code>py sar.py sim</code>), then press <b>Refresh</b>. Its database keeps every real flight even when this page is closed.</p>`;
      else if (!fl.length) stored = '<p class="sara-empty">No flights stored yet.</p>';
      else
        stored = `<div class="sara-tablewrap"><table class="sara-hist"><thead><tr><th>Started</th><th>Source</th><th>Length</th><th>People found</th><th>Confirmed / rescued</th><th>False alarms</th><th>Best score</th><th>AI checks</th><th>Photos analysed</th><th>Connections</th><th>Battery</th><th>Saved</th><th></th></tr></thead><tbody>${fl.map(flightRow).join('')}</tbody></table></div>`;
      const c = flights?.cloud;
      const cloudLine = !c
        ? ''
        : c.on
          ? `<p class="sara-cloud ${c.last_error && c.pending ? 'bad' : 'ok'}"><b>Cloud copy (Supabase): on.</b> ${c.synced} uploads${c.last_ok ? `, last at ${clock(c.last_ok)}` : ''}. ${c.pending ? `${c.pending} waiting${c.last_error ? ` (no internet or refused: ${esc(c.last_error)}). They upload by themselves when the laptop is online.` : '.'}` : 'Everything is uploaded.'} Only real-drone flights go to the cloud.</p>`
          : '<p class="sara-cloud"><b>Cloud copy: off.</b> Flights are only on this laptop. To keep a copy online (safe if the laptop is lost, visible to the team), see Documentation → Storage &amp; flight history → Cloud copy.</p>';
      pane.innerHTML = `
        <div class="sara-histbar">
          <div class="sara-seg" role="group" aria-label="Show">
            ${[
              ['all', 'All'],
              ['real', 'Real drone'],
              ['sim', 'Simulation'],
            ]
              .map(
                ([k, l]) =>
                  `<button type="button" data-hfilter="${k}" aria-pressed="${histFilter === k}">${l}</button>`,
              )
              .join('')}
          </div>
          <button type="button" class="btn" data-hrefresh>Refresh</button>
        </div>
        <section class="card">
          <h2>Stored on the laptop <small>ground station database (SQLite: ground/data/sar.db)</small></h2>
          ${cloudLine}
          <p class="sara-note">One row per time the ground station was started. Real-drone flights keep <b>everything</b>: every person, GPS position, score, AI description, photo and log line; open one to see it. Simulation runs keep only this summary row.</p>
          ${stored}
        </section>
        ${
          ctx.history
            ? `<section class="card">
          <h2>Seen in this browser <small>${runs.length} ${runs.length === 1 ? 'entry' : 'entries'}</small></h2>
          <p class="sara-note">One row per practice flight and per connection to the drone from this page. Practice flights are not saved; this summary is all that is kept.</p>
          ${
            runs.length
              ? `<div class="sara-tablewrap"><table class="sara-hist"><thead><tr><th>Started</th><th>Source</th><th>What</th><th>Length</th><th>People found</th><th>Confirmed / rescued</th><th>False alarms</th><th>Best score</th><th>AI checks</th><th>Photos analysed</th></tr></thead><tbody>${runs.map(runRow).join('')}</tbody></table></div>
                 <div class="sara-actions"><button type="button" class="btn" data-hclear="sim">Clear practice entries</button></div>`
              : '<p class="sara-empty">Nothing yet.</p>'
          }
        </section>`
            : ''
        }`;
    }

    /* ----- Logs ----- */
    const LV = { debug: 0, info: 1, warn: 2, error: 3, alert: 4 };
    function logEvents() {
      return source().events || [];
    }
    function renderLogs() {
      if (tab !== 'logs') return;
      const all = logEvents();
      const min = LV[logLevel] ?? 1,
        q = logText.trim().toLowerCase();
      const shown = all
        .filter(
          (e) =>
            (LV[e.level] ?? 1) >= min &&
            (!q ||
              `${e.source} ${e.event} ${JSON.stringify(e.data || {})}`.toLowerCase().includes(q)),
        )
        .slice(-500)
        .reverse();
      const sig = `${srcId}|${all.length}|${all[all.length - 1]?.seq}|${logLevel}|${q}`;
      if (sig === sigLogs) return;
      sigLogs = sig;
      const o = origin();
      $('.sara-logsrc').innerHTML = `${badge(o)} ${
        srcId === 'past'
          ? `Stored log of flight ${esc(past.flight.id)}.`
          : srcId === 'sim'
            ? 'Practice flight log. Not saved: it is gone when the page reloads.'
            : o === 'real'
              ? 'Live log from the ground station. It is also saved on the laptop (ground/data/flights/&lt;flight&gt;/events.jsonl) and can be opened later from History.'
              : 'Ground station running a simulation. Its log is deleted when it stops.'
      } Showing ${shown.length} of ${all.length} lines, newest first.`;
      $('.sara-log tbody').innerHTML = shown.length
        ? shown
            .map((e) => {
              const d = Object.entries(e.data || {})
                .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
                .join(' · ');
              return `<tr class="lv-${esc(e.level)}"><td>${clock(e.ts)}</td><td><span class="sara-lv">${esc(e.level)}</span></td><td>${esc(e.source)}</td><td>${esc(e.event)}</td><td><small>${esc(d)}</small></td></tr>`;
            })
            .join('')
        : `<tr><td colspan="5" class="sara-empty">${all.length ? 'No lines match.' : 'No log yet for this source.'}</td></tr>`;
    }

    function showTab() {
      for (const b of root.querySelectorAll('[data-tab]')) {
        b.setAttribute('aria-selected', String(b.dataset.tab === tab));
        b.classList.toggle('on', b.dataset.tab === tab);
      }
      for (const p of root.querySelectorAll('[data-pane]')) p.hidden = p.dataset.pane !== tab;
      if (tab === 'history') {
        renderHistory();
        if (!flights || flights.error) loadFlights();
      }
      if (tab === 'logs') renderLogs();
      if (tab === 'people' && map) map.invalidateSize();
    }

    function tickAgo(rows) {
      for (const { inc, ev } of rows)
        for (const n of root.querySelectorAll(`[data-ago="${inc.id}"]`))
          n.textContent = ev.now && inc.last_seen ? ago(ev.now - inc.last_seen) : '—';
    }

    function refresh() {
      if (ctx.focusPerson) {
        srcId = ctx.focusPerson.source || srcId;
        selId = ctx.focusPerson.id;
        shotId = null;
        ctx.focusPerson = null;
      }
      for (const b of root.querySelectorAll('[data-src]')) {
        b.setAttribute('aria-pressed', String(b.dataset.src === srcId));
        const live = ctx.sources?.[b.dataset.src];
        b.classList.toggle('off', !live?.connected);
      }
      const rows = incidents().sort(
        (a, b) =>
          RANK[a.d.action] - RANK[b.d.action] ||
          b.d.score - a.d.score ||
          b.inc.last_seen - a.inc.last_seen,
      );
      if (selId == null || !rows.some((r) => r.inc.id === selId)) {
        selId = rows[0]?.inc.id ?? null;
        shotId = null;
      }
      renderPastbar();
      renderTop(rows);
      renderList(rows);
      renderDetail(rows);
      tickAgo(rows);
      renderLogs();
    }

    root.addEventListener('click', async (e) => {
      const t = e.target.closest('button,[data-src]');
      if (!t || !root.contains(t)) return;
      if (t.dataset.tab) {
        tab = t.dataset.tab;
        showTab();
      } else if (t.dataset.go) ctx.go?.(t.dataset.go);
      else if (t.dataset.open) {
        const f = flights?.list?.find((x) => x.id === t.dataset.open);
        if (f) openPast(f).then(showTab);
      } else if (t.hasAttribute('data-back')) {
        past = null;
        srcId = ctx.activeSource?.() || 'sim';
        selId = null;
        sigList = sigDetail = sigTop = sigLogs = '';
        refresh();
      } else if (t.hasAttribute('data-csv')) {
        download(`sar-people-${source().state?.flight_id || srcId}.csv`, peopleCsv(), 'text/csv');
      } else if (t.dataset.hfilter) {
        histFilter = t.dataset.hfilter;
        renderHistory();
      } else if (t.hasAttribute('data-hrefresh')) loadFlights();
      else if (t.dataset.hclear) {
        ctx.clearHistory?.(t.dataset.hclear);
        renderHistory();
      } else if (t.hasAttribute('data-logdl')) {
        download(
          `sar-log-${source().state?.flight_id || srcId}.jsonl`,
          logEvents()
            .map((x) => JSON.stringify(x))
            .join('\n'),
          'application/x-ndjson',
        );
      } else if (t.dataset.src) {
        srcId = t.dataset.src;
        past = null;
        selId = null;
        sigList = sigDetail = sigTop = sigLogs = '';
        if (tab === 'history') tab = 'people';
        showTab();
        refresh();
      } else if (t.dataset.id) {
        selId = +t.dataset.id;
        shotId = null;
        refresh();
        if (matchMedia('(max-width: 900px)').matches)
          $('.sara-detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
      } else if (t.dataset.shot) {
        shotId = +t.dataset.shot;
        refresh();
      } else if (t.dataset.status) {
        const src = source();
        if (!src.setStatus) return;
        t.disabled = true;
        try {
          await src.setStatus(selId, t.dataset.status);
          const inc = (src.state?.incidents || []).find((i) => i.id === selId);
          if (inc) inc.status = t.dataset.status; // show it now; the next poll confirms it
        } catch (err) {
          t.title = `Could not save: ${err.message}`;
        }
        t.disabled = false;
        refresh();
      } else if (t.dataset.copy != null) {
        const txt = t.dataset.copy;
        let ok = false;
        try {
          await navigator.clipboard.writeText(txt);
          ok = true;
        } catch {
          const ta = document.createElement('textarea');
          ta.value = txt;
          document.body.append(ta);
          ta.select();
          ok = document.execCommand('copy');
          ta.remove();
        }
        const old = t.textContent;
        t.textContent = ok ? 'Copied ✓' : 'Copy failed: select the text';
        setTimeout(() => (t.textContent = old), 1600);
      }
    });
    root.addEventListener('input', (e) => {
      if (e.target.matches('[data-loglevel]')) logLevel = e.target.value;
      else if (e.target.matches('[data-logtext]')) logText = e.target.value;
      else return;
      renderLogs();
    });
    // arrow keys move through the ranked list
    root.addEventListener('keydown', (e) => {
      const b = e.target.closest('.sara-item');
      if (!b || !['ArrowDown', 'ArrowUp'].includes(e.key)) return;
      const all = [...root.querySelectorAll('.sara-item')];
      const n = all[all.indexOf(b) + (e.key === 'ArrowDown' ? 1 : -1)];
      if (n) {
        e.preventDefault();
        n.focus();
        n.click();
      }
    });

    const offs = [
      ctx.on?.('data', (e) => {
        const id = e?.detail ?? e;
        if (id === srcId || id == null) refresh();
        if (tab === 'history' && ctx.history && Date.now() - histAt > 5000) {
          histAt = Date.now();
          renderHistory();
        }
      }),
      ctx.on?.('settings', () => {
        sigDetail = sigTop = '';
        refresh();
      }),
    ];
    refresh();
    showTab();
    return {
      refresh: () => {
        if (map) map.invalidateSize();
        refresh();
        if (tab === 'history') loadFlights();
      },
      stop() {
        for (const f of offs) if (typeof f === 'function') f();
        if (map) map.remove();
        map = null;
        root.innerHTML = '';
        root.classList.remove('sara');
      },
    };
  }

  window.SARAnalysis = { mount, _test: { evidence, decide, dms, gsd } };
})();
