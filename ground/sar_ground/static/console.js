/* global L -- Leaflet, loaded by the page before this file */
/* SAR console: one UI for three places.
     ground station dashboard  (data from this laptop's /api/*)
     docs "Simulation" tab     (data from the in-browser simulation, sim-engine.js)
     docs "Drone" tab          (data from the laptop's /api/* over localhost)
   Canonical copy: ground/sar_ground/static/console.js (docs/assets/console.js must match).

   SARConsole.mount(element, adapter)
   adapter = {
     title, modeLabel,
     poll():   Promise<{state, events, analytics?, snapshots?}>   called every second
     img(path) -> URL of a stored image
     camera:   {type:'img', src(state)} | {type:'canvas', el}
     setStatus?(incidentId, status)
     faults?:  {get(): Promise<obj>, set(obj): Promise<obj>}
     threshold: minimum confidence used by the detector (for the histogram marker)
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
  const clock = (ts) => {
    const d = new Date(ts * 1000);
    return (
      d.toLocaleTimeString('en-GB', { hour12: false }) +
      '.' +
      String(d.getMilliseconds()).padStart(3, '0').slice(0, 1)
    );
  };
  const LEVELS = ['debug', 'info', 'warn', 'error', 'alert'];
  const FAULTS = [
    ['wifi_drop', 'Cut Wi-Fi'],
    ['telemetry_loss', 'Unplug TELEM2'],
    ['gps_loss', 'Lose GPS'],
    ['camera_freeze', 'Freeze camera'],
  ];

  function mount(root, A) {
    root.classList.add('sarc');
    root.innerHTML = `
      <div class="bar">
        <h1>${esc(A.title)}</h1>
        <span class="pill" data-k="modepill"></span>
        <span class="pill" data-k="link"><i class="dot"></i>link …</span>
        <span class="pill" data-k="fmode">mode …</span>
        <span class="pill" data-k="batt"><i class="dot"></i>battery …</span>
        <span class="pill" data-k="gps"><i class="dot"></i>GPS …</span>
        <span class="pill" data-k="frames">frames 0</span>
        <span class="pill" data-k="inc">incidents 0</span>
        <span class="pill" data-k="ai">AI off</span>
        <span class="pill" data-k="flight">flight …</span>
      </div>
      <nav class="tabs" role="tablist">
        <button class="on" data-v="overview" role="tab">Overview</button>
        <button data-v="logs" role="tab">Logs<span class="count" data-c="logs">0</span></button>
        <button data-v="analytics" role="tab">Analytics</button>
        <button data-v="snaps" role="tab">Snapshots<span class="count" data-c="snaps">0</span></button>
      </nav>
      <section class="view on" data-v="overview">
        <div class="cols">
          <div class="stack">
            <div class="card"><h2>Drone camera <small data-k="camnote"></small></h2><div class="camera" data-k="cam"></div></div>
            <div class="card"><h2>Telemetry <small>paired with the frame at shutter time</small></h2><div class="tiles" data-k="tel"></div></div>
            <div class="card" data-k="faultcard" hidden><h2>Inject faults <small>simulated hardware only</small></h2><div class="faults" data-k="faults"></div>
              <p class="muted" style="margin:8px 0 0;font-size:12.5px">Watch the Logs tab: each fault shows up as warnings or errors, and the drone's own failsafes react.</p></div>
          </div>
          <div class="stack">
            <div class="card"><h2>Map <small data-k="mapnote">drone, track and incidents</small></h2><div class="map" data-k="map"></div></div>
            <div class="card"><h2>Incidents <small>a person confirms, dismisses or marks rescued</small></h2><div data-k="incs"><p class="empty">No people found yet.</p></div></div>
          </div>
        </div>
      </section>
      <section class="view" data-v="logs">
        <div class="toolbar">
          <div class="chips" data-k="lvchips"></div>
          <select data-k="src" aria-label="Filter by source"><option value="">All sources</option></select>
          <input type="search" class="grow" data-k="q" placeholder="Search events and values" aria-label="Search log">
          <button data-k="follow" class="on" aria-pressed="true">Follow newest</button>
          <button data-k="export">Export JSONL</button>
        </div>
        <div class="logwrap" data-k="logwrap"><table class="log"><thead><tr><th>Time</th><th>Level</th><th>Source</th><th>Event</th><th>Details</th></tr></thead><tbody data-k="logbody"></tbody></table></div>
        <p class="muted" data-k="logcount" style="font-size:12.5px"></p>
      </section>
      <section class="view" data-v="analytics">
        <div class="tiles" data-k="kpis"></div>
        <div class="charts">
          <div class="card chart" data-k="ch-frames"><h2>Frames per 10 s</h2></div>
          <div class="card chart" data-k="ch-dets"><h2>People detected per 10 s</h2></div>
          <div class="card chart" data-k="ch-conf"><h2>Detection confidence</h2></div>
          <div class="card chart" data-k="ch-skip"><h2>Why frames were skipped</h2></div>
        </div>
      </section>
      <section class="view" data-v="snaps">
        <div class="toolbar">
          <label class="muted">Min confidence <input type="range" min="0.5" max="1" step="0.01" value="0.6" data-k="minc" style="vertical-align:middle"> <b data-k="mincv">0.60</b></label>
          <select data-k="incsel" aria-label="Filter by incident"><option value="">All incidents</option></select>
          <select data-k="sort" aria-label="Sort"><option value="new">Newest first</option><option value="conf">Highest confidence</option></select>
          <span class="muted grow" data-k="snapcount"></span>
        </div>
        <div class="snaps" data-k="snaps"><p class="empty">Snapshots appear here when a person is detected.</p></div>
      </section>
      <dialog class="snapdlg" data-k="dlg"><div class="hd"><b data-k="dlgt"></b><button data-k="dlgx">Close</button></div><div class="bd" data-k="dlgb"></div></dialog>`;
    const $ = (k) => root.querySelector(`[data-k="${k}"]`);
    let view = 'overview';
    root.querySelectorAll('.tabs button').forEach((b) =>
      b.addEventListener('click', () => {
        view = b.dataset.v;
        root.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
        root
          .querySelectorAll('.view')
          .forEach((x) => x.classList.toggle('on', x.dataset.v === view));
        if (view === 'overview' && map) setTimeout(() => map.invalidateSize(), 50);
        render();
      }),
    );

    /* ---------- state kept by the console ---------- */
    let S = { state: {}, analytics: null, snapshots: [] };
    const events = [];
    const lvOn = new Set(['info', 'warn', 'error', 'alert']);
    const sources = new Set();
    let follow = true;

    /* ---------- camera ---------- */
    if (A.camera?.type === 'canvas') $('cam').appendChild(A.camera.el);
    else {
      const img = document.createElement('img');
      img.alt = 'Live MJPEG stream from the drone';
      $('cam').appendChild(img);
    }

    /* ---------- map (Leaflet if available) ---------- */
    let map = null,
      droneM,
      trackL,
      footL;
    const incM = {};
    if (window.L) {
      map = L.map($('map'), { zoomControl: true, attributionControl: true });
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 20,
        maxNativeZoom: 19,
        attribution: '© OpenStreetMap',
      }).addTo(map);
      trackL = L.polyline([], { color: '#338ced', weight: 2, opacity: 0.8 }).addTo(map);
      footL = L.polygon([], { color: '#9cc6ff', weight: 1, fillOpacity: 0.12 }).addTo(map);
      droneM = L.circleMarker([0, 0], {
        radius: 7,
        color: '#fff',
        weight: 2,
        fillColor: '#338ced',
        fillOpacity: 1,
      }).addTo(map);
    } else
      $('map').innerHTML =
        '<p class="empty">Map library could not load (no internet). Coordinates still appear in incidents.</p>';
    let centred = false;

    /* ---------- faults ---------- */
    if (A.faults) {
      A.faults
        .get()
        .then((f) => {
          if (!f || !f.simulation) return;
          $('faultcard').hidden = false;
          const box = $('faults');
          box.innerHTML =
            FAULTS.map(
              ([k, l]) => `<button class="danger" data-f="${k}" aria-pressed="false">${l}</button>`,
            ).join('') + '<button data-f="battery">Drain battery to 10.55 V</button>';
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

    /* ---------- logs ---------- */
    $('lvchips').innerHTML = LEVELS.map(
      (l) =>
        `<button data-l="${l}" class="${lvOn.has(l) ? 'on' : ''}" aria-pressed="${lvOn.has(l)}">${l}</button>`,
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
        `<tr class="${e.level}"><td class="t">${clock(e.ts)}</td><td><span class="badge lv-${e.level}">${e.level}</span></td><td class="src">${esc(e.source)}</td><td>${esc(e.event)}</td><td>${details(e.data)}</td></tr>`;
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
      const W = Math.max(280, host.clientWidth - 24),
        H = 220,
        L = opt.horizontal ? 130 : 36,
        R = 14,
        T = 12,
        B = opt.horizontal ? 18 : 30;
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
          band = (W - L - R) / n,
          bw = Math.min(24, band * 0.7);
        for (const t of ticks) {
          const y = T + ph - (t / top) * ph;
          svg += `<line x1="${L}" x2="${W - R}" y1="${y}" y2="${y}" stroke="#2a3036"/><text x="${L - 6}" y="${y + 4}" text-anchor="end">${num(t)}</text>`;
        }
        opt.rows.forEach((r, i) => {
          const x = L + i * band + (band - bw) / 2;
          let y0 = T + ph;
          opt.series.forEach((s, si) => {
            const v = r[s.key] || 0;
            if (!v) return;
            const h = (v / top) * ph,
              gap = si > 0 ? 2 : 0;
            const y = y0 - h,
              last = opt.series.slice(si + 1).every((z) => !r[z.key]);
            const rr = last ? Math.min(4, bw / 2, h) : 0;
            svg += `<path d="M${x},${y0 - gap} V${y + rr} Q${x},${y} ${x + rr},${y} H${x + bw - rr} Q${x + bw},${y} ${x + bw},${y + rr} V${y0 - gap} Z" fill="${s.color}"/>`;
            y0 = y;
          });
          if (opt.marker != null && r.lo <= opt.marker && opt.marker < r.hi)
            svg += `<line x1="${x - 3}" x2="${x - 3}" y1="${T}" y2="${T + ph}" stroke="#e6e8ea" stroke-dasharray="0" stroke-width="1"/><text x="${x - 1}" y="${T + 9}" fill="#e6e8ea">threshold</text>`;
          if (i % Math.max(1, Math.ceil(n / Math.max(2, Math.floor(W / 70)))) === 0)
            svg += `<text x="${x + bw / 2}" y="${H - 10}" text-anchor="middle">${esc(r.label)}</text>`;
          svg += `<rect x="${L + i * band}" y="${T}" width="${band}" height="${ph}" fill="transparent" data-i="${i}"/>`;
        });
      } else {
        const pw = W - L - R,
          band = (H - T - B) / n,
          bh = Math.min(22, band * 0.7);
        for (const t of ticks) {
          const x = L + (t / top) * pw;
          svg += `<line x1="${x}" x2="${x}" y1="${T}" y2="${H - B}" stroke="#2a3036"/><text x="${x}" y="${H - 4}" text-anchor="middle">${num(t)}</text>`;
        }
        opt.rows.forEach((r, i) => {
          const y = T + i * band + (band - bh) / 2,
            v = r[opt.series[0].key] || 0,
            w = (v / top) * pw,
            rr = Math.min(4, bh / 2, w);
          svg += `<text x="${L - 8}" y="${y + bh / 2 + 4}" text-anchor="end" fill="#e6e8ea">${esc(r.label)}</text>`;
          if (w > 0)
            svg += `<path d="M${L},${y} H${L + w - rr} Q${L + w},${y} ${L + w},${y + rr} V${y + bh - rr} Q${L + w},${y + bh} ${L + w - rr},${y + bh} H${L} Z" fill="${opt.series[0].color}"/>`;
          svg += `<text x="${L + w + 6}" y="${y + bh / 2 + 4}" fill="#e6e8ea">${num(v)}</text>`;
          svg += `<rect x="0" y="${T + i * band}" width="${W}" height="${band}" fill="transparent" data-i="${i}"/>`;
        });
      }
      svg += '</svg>';
      host.insertAdjacentHTML('beforeend', svg + '<div class="tip"></div>');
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
                `${opt.series.length > 1 ? `<i style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${s.color};margin-right:5px"></i>` : ''}${esc(s.label)}: <b>${num(r[s.key] || 0)}</b>`,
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
      const tile = (l, v, s, big) =>
        `<div class="tile${big ? ' big' : ''}"><b>${l}</b><span>${v}</span>${s ? `<small>${s}</small>` : ''}</div>`;
      $('kpis').innerHTML = [
        tile('Frames analysed', num(t.analysed), `${num(t.polled)} fetched`, 1),
        tile('People detected', num(t.detections), `in ${num(t.hit_frames)} frames`, 1),
        tile(
          'Incidents',
          num(t.incidents),
          Object.entries(a.incidents_by_status || {})
            .map(([k, v]) => `${v} ${k}`)
            .join(' · ') || 'none yet',
          1,
        ),
        tile('Frames skipped', `${fmt(sk, 1)}%`, `${num(t.skipped)} by safety gates`, 1),
        tile('Link up', `${fmt(t.link_up_pct, 1)}%`, `down ${fmt(t.link_down_s, 0)} s in total`),
        tile(
          'Snapshot fetch',
          t.fetch_ms_p50 == null ? '–' : `${fmt(t.fetch_ms_p50, 0)} ms`,
          'median',
        ),
        tile(
          'Saved to disk',
          `${fmt((t.disk_bytes ?? t.bytes_saved) / 1048576, 1)} MB`,
          `${num(t.history_frames)} history + ${num(t.hit_frames)} hits`,
        ),
        tile('Cloud AI', `₹${fmt(t.ai_spent_inr, 2)}`, `${num(t.ai_calls)} checks this flight`),
        tile(
          'Flight time',
          `${Math.floor(a.elapsed_s / 60)}m ${String(Math.round(a.elapsed_s % 60)).padStart(2, '0')}s`,
          '',
        ),
      ].join('');
      const tl = (a.timeline || []).slice(-30).map((b) => ({
        ...b,
        label: clock(b.t).slice(0, 8),
        tip: `${clock(b.t).slice(0, 8)} (+10 s)`,
      }));
      chart('ch-frames', {
        rows: tl,
        col: '10 s from',
        aria: 'Frames analysed and skipped per 10 seconds',
        series: [
          { key: 'analysed', label: 'Analysed', color: 'var(--s1)' },
          { key: 'skipped', label: 'Skipped by gates', color: 'var(--s2)' },
        ],
      });
      chart('ch-dets', {
        rows: tl,
        col: '10 s from',
        aria: 'People detected per 10 seconds',
        series: [{ key: 'detections', label: 'Detections', color: 'var(--s1)' }],
        empty: 'No detections yet.',
      });
      chart('ch-conf', {
        rows: (a.confidence_bins || []).map((b) => ({
          ...b,
          label: b.lo.toFixed(2),
          tip: `${b.lo.toFixed(2)}–${b.hi.toFixed(2)}`,
        })),
        col: 'Confidence',
        aria: 'Histogram of detection confidence',
        series: [{ key: 'count', label: 'Detections', color: 'var(--s1)' }],
        marker: A.threshold,
        empty: 'No detections yet.',
      });
      const sr = Object.entries(a.skip_reasons || {})
        .sort((x, y) => y[1] - x[1])
        .slice(0, 7)
        .map(([k, v]) => ({ label: k, count: v }));
      chart('ch-skip', {
        rows: sr,
        horizontal: true,
        col: 'Reason',
        aria: 'Frames skipped by reason',
        series: [{ key: 'count', label: 'Frames', color: 'var(--s1)' }],
        empty: 'No frames skipped. Try a fault on the Overview tab.',
      });
    }

    /* ---------- snapshots ---------- */
    $('minc').addEventListener('input', () => {
      $('mincv').textContent = (+$('minc').value).toFixed(2);
      renderSnaps();
    });
    $('incsel').addEventListener('change', renderSnaps);
    $('sort').addEventListener('change', renderSnaps);
    const boxHtml = (s) => {
      if (s.cx == null || !s.img_w) return '';
      const l = ((s.cx - s.bw / 2) / s.img_w) * 100,
        t = ((s.cy - s.bh / 2) / s.img_h) * 100;
      return `<div class="box" style="left:${l}%;top:${t}%;width:${(s.bw / s.img_w) * 100}%;height:${(s.bh / s.img_h) * 100}%"><span>${(+s.confidence).toFixed(2)}</span></div>`;
    };
    const ai = (v) => (v === 1 ? 'AI: person' : v === 0 ? 'AI: no person' : 'AI: –');
    function renderSnaps() {
      const list = S.snapshots || [];
      const sel = $('incsel'),
        cur = sel.value;
      const ids = [...new Set(list.map((s) => s.incident_id))].sort((a, b) => a - b);
      if (sel.options.length - 1 !== ids.length)
        sel.innerHTML =
          '<option value="">All incidents</option>' +
          ids.map((i) => `<option value="${i}">Incident #${i}</option>`).join('');
      sel.value = cur;
      const minc = +$('minc').value;
      let rows = list.filter(
        (s) => s.confidence >= minc && (!sel.value || String(s.incident_id) === sel.value),
      );
      if ($('sort').value === 'conf') rows = [...rows].sort((a, b) => b.confidence - a.confidence);
      $('snapcount').textContent = `${rows.length} of ${list.length} detections`;
      const box = $('snaps');
      const sig =
        minc +
        '|' +
        sel.value +
        '|' +
        $('sort').value +
        '|' +
        rows
          .slice(0, 150)
          .map((s) => `${s.id}.${s.status}.${s.verified}`)
          .join(',');
      if (box.dataset.sig === sig) return;
      box.dataset.sig = sig;
      if (!rows.length) {
        box.innerHTML =
          '<p class="empty">No snapshots match. Detections appear here with their confidence.</p>';
        return;
      }
      box.innerHTML = rows
        .slice(0, 150)
        .map(
          (s, i) => `
        <button class="snap" data-i="${list.indexOf(s)}" aria-label="Detection ${i + 1}, confidence ${(+s.confidence).toFixed(2)}">
          <div class="frame"><img loading="lazy" src="${esc(A.img(s.image_path))}" alt="">${boxHtml(s)}</div>
          <div class="meta">
            <div class="row"><b>Incident #${s.incident_id}</b><span class="conf">${(+s.confidence).toFixed(2)}</span></div>
            <div class="confbar"><i style="width:${Math.max(0, Math.min(100, (s.confidence - 0.5) * 200))}%"></i></div>
            <div class="row muted"><span>${clock(s.frame_ts).slice(0, 8)}</span><span>${esc(s.source)} · ${ai(s.verified)}</span></div>
          </div>
        </button>`,
        )
        .join('');
    }
    $('snaps').addEventListener('click', (e) => {
      const b = e.target.closest('.snap');
      if (!b) return;
      const s = S.snapshots[+b.dataset.i];
      $('dlgt').textContent =
        `Incident #${s.incident_id} · confidence ${(+s.confidence).toFixed(3)}`;
      $('dlgb').innerHTML =
        `<div class="frame"><img src="${esc(A.img(s.image_path))}" alt="Snapshot">${boxHtml(s)}</div>
        <dl><dt>Time</dt><dd>${clock(s.frame_ts)}</dd><dt>Confidence</dt><dd>${(+s.confidence).toFixed(3)}</dd>
        <dt>Detector</dt><dd>${esc(s.source)} · ${esc(s.label)}</dd><dt>Pixel</dt><dd>${fmt(s.cx)}, ${fmt(s.cy)} (${fmt(s.bw)}×${fmt(s.bh)})</dd>
        <dt>Position</dt><dd><a href="https://maps.google.com/?q=${s.lat},${s.lon}" target="_blank" rel="noopener">${fmt(s.lat, 6)}, ${fmt(s.lon, 6)}</a></dd>
        <dt>Cloud AI</dt><dd>${ai(s.verified).slice(4)}</dd><dt>Status</dt><dd>${esc(s.status)}</dd><dt>Note</dt><dd>${esc(s.description || '–')}</dd>
        <dt>File</dt><dd style="word-break:break-all">${String(s.image_path).startsWith('data:') ? '(in-browser simulation)' : esc(s.image_path)}</dd></dl>`;
      $('dlg').showModal();
    });
    $('dlgx').addEventListener('click', () => $('dlg').close());
    $('dlg').addEventListener('click', (e) => {
      if (e.target === $('dlg')) $('dlg').close();
    });

    /* ---------- overview ---------- */
    function pill(k, html, cls) {
      const p = root.querySelector(`.bar [data-k="${k}"]`);
      p.innerHTML = (cls !== undefined ? `<i class="dot ${cls}"></i>` : '') + html;
    }
    function renderOverview() {
      const st = S.state,
        t = st.telemetry || {};
      const v = t.battery_v,
        fix = t.gps_fix;
      pill(
        'link',
        `link ${esc(st.link || '…')}`,
        st.link === 'ok' ? 'good' : st.link === 'down' ? 'crit' : 'warn',
      );
      pill('fmode', `mode ${esc(t.mode || '…')}${t.armed ? ' · armed' : ''}`);
      pill(
        'batt',
        `battery ${fmt(v, 2)} V`,
        v == null ? '' : v <= 10.6 ? 'crit' : v <= 11.1 ? 'warn' : 'good',
      );
      pill(
        'gps',
        `GPS ${fix >= 3 ? '3D' : fix === 2 ? '2D' : 'none'} · ${t.satellites ?? 0} sats`,
        fix >= 3 ? 'good' : 'crit',
      );
      pill('frames', `frames ${num(st.frames_analysed)}`);
      pill('inc', `incidents ${(st.incidents || []).length}`);
      const aiS = st.ai || {};
      pill(
        'ai',
        aiS.provider && aiS.provider !== 'none'
          ? `AI ${esc(aiS.provider)} · ₹${fmt(aiS.spent_inr, 2)}/${fmt(aiS.budget_inr, 0)}`
          : 'AI off',
      );
      pill('flight', `flight ${esc(st.flight_id || '…')}`);
      const ml = st.mode === 'simulation' || A.modeLabel === 'SIMULATION' ? 'SIMULATION' : 'DRONE';
      const mp = $('modepill');
      mp.textContent = ml;
      mp.className = `pill ${ml === 'SIMULATION' ? 'mode-sim' : 'mode-drone'}`;
      if (A.camera?.type !== 'canvas') {
        const img = $('cam').querySelector('img'),
          src = A.camera?.src?.(st);
        if (src && img.dataset.src !== src) {
          img.src = src;
          img.dataset.src = src;
        }
      }
      $('camnote').textContent = st.link === 'down' ? 'link down: last frame' : '';
      const tiles = [
        ['Latitude', fmt(t.lat, 6)],
        ['Longitude', fmt(t.lon, 6)],
        ['Height', `${fmt(t.alt_rel_m, 1)} m`],
        [
          'Heading',
          `${fmt(((t.yaw || 0) * 180) / Math.PI < 0 ? ((t.yaw || 0) * 180) / Math.PI + 360 : ((t.yaw || 0) * 180) / Math.PI)}°`,
        ],
        [
          'Roll / pitch',
          `${fmt(((t.roll || 0) * 180) / Math.PI, 1)}° / ${fmt(((t.pitch || 0) * 180) / Math.PI, 1)}°`,
        ],
        [
          'Telemetry age',
          t.ts ? `${fmt(Math.max(0, (S.now || Date.now() / 1000) - t.ts), 1)} s` : '–',
        ],
      ];
      $('tel').innerHTML = tiles
        .map(([k, val]) => `<div class="tile"><b>${k}</b><span>${val}</span></div>`)
        .join('');
      if (map && t.lat != null) {
        droneM.setLatLng([t.lat, t.lon]);
        trackL.setLatLngs(st.track || []);
        footL.setLatLngs(st.footprint || []);
        if (!centred) {
          map.setView([t.lat, t.lon], 18);
          centred = true;
        }
      }
      const incs = st.incidents || [];
      if (map)
        for (const i of incs) {
          if (!incM[i.id])
            incM[i.id] = L.circleMarker([i.lat, i.lon], {
              radius: 9,
              weight: 2,
              color: '#fff',
              fillColor: '#ff7a1a',
              fillOpacity: 0.95,
            })
              .addTo(map)
              .bindTooltip(`Incident #${i.id}`, {
                permanent: true,
                direction: 'right',
                offset: [10, 0],
              });
          else incM[i.id].setLatLng([i.lat, i.lon]);
        }
      if (incs.length) {
        const html = incs
          .map(
            (i) => `<div class="inc">
            <div class="thumb frame">${i.best_image ? `<img src="${esc(A.img(i.best_image))}" alt="Best frame of incident ${i.id}">` : ''}</div>
            <div><b>#${i.id}</b> <span class="badge">${esc(i.status)}</span> · confidence <span class="conf">${fmt(i.best_confidence, 2)}</span> · ${i.hits} sightings · ${ai(i.verified)}<br>
              <a href="https://maps.google.com/?q=${i.lat},${i.lon}" target="_blank" rel="noopener">${fmt(i.lat, 6)}, ${fmt(i.lon, 6)}</a>
              <span class="muted"> · first seen ${clock(i.first_seen).slice(0, 8)}</span>
              ${
                A.setStatus
                  ? `<div class="acts">${[
                      ['confirmed', 'Confirm'],
                      ['dismissed', 'Dismiss'],
                      ['rescued', 'Rescued'],
                    ]
                      .map(
                        ([s, l]) =>
                          `<button data-id="${i.id}" data-s="${s}" class="${i.status === s ? 'on' : ''}">${l}</button>`,
                      )
                      .join('')}</div>`
                  : ''
              }
            </div></div>`,
          )
          .join('');
        if ($('incs').dataset.h !== html) {
          $('incs').innerHTML = html;
          $('incs').dataset.h = html;
        }
      }
    }
    $('incs').addEventListener('click', async (e) => {
      const b = e.target.closest('button[data-s]');
      if (!b || !A.setStatus) return;
      await A.setStatus(+b.dataset.id, b.dataset.s);
      tick();
    });

    function render() {
      if (view === 'overview') renderOverview();
      else if (view === 'analytics') renderAnalytics();
      else if (view === 'snaps') renderSnaps();
      else renderLogs(false);
    }

    let busy = false;
    async function tick() {
      if (busy) return;
      busy = true;
      try {
        const r = await A.poll();
        S.state = r.state || S.state;
        S.now = r.now;
        if (r.analytics) S.analytics = r.analytics;
        if (r.snapshots) S.snapshots = r.snapshots;
        for (const e of r.events || []) {
          events.push(e);
          if (!sources.has(e.source)) {
            sources.add(e.source);
            $('src').insertAdjacentHTML('beforeend', `<option>${esc(e.source)}</option>`);
          }
        }
        if (events.length > 5000) {
          events.splice(0, events.length - 5000);
          logShown = Math.min(logShown, events.length);
        }
        root.querySelector('[data-c="logs"]').textContent =
          events.length > 999 ? Math.round(events.length / 100) / 10 + 'k' : events.length;
        root.querySelector('[data-c="snaps"]').textContent = (S.snapshots || []).length;
        renderOverview();
        if (view === 'logs') renderLogs(false);
        else if (view === 'analytics') renderAnalytics();
        else if (view === 'snaps' && r.snapshots) renderSnaps();
        A.onStatus?.(null);
      } catch (err) {
        A.onStatus?.(err);
      } finally {
        busy = false;
      }
    }
    tick();
    const timer = setInterval(tick, A.interval || 1000);
    return { stop: () => clearInterval(timer), tick };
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
