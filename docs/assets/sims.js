/* Browser simulators: mission + software (sim-mission page) and geolocation (sim-geolocation page).
   They mirror the rules in the Python code so what you see here is what the software does. */
{
  const $ = (id) => document.getElementById(id);
  const R = (d) => (d * Math.PI) / 180;
  const colour = (n) => {
    const e = document.createElement('i');
    e.style.color = `var(${n})`;
    document.body.appendChild(e);
    const c = getComputedStyle(e).color;
    e.remove();
    return c;
  };
  const IW = 640,
    IH = 480,
    HF = R(62.2),
    VF = R(48.8),
    LAT0 = 14.4644,
    LON0 = 75.9218;
  const fx = IW / 2 / Math.tan(HF / 2),
    fy = IH / 2 / Math.tan(VF / 2);
  const rot = (r, p, y) => {
    const cr = Math.cos(r),
      sr = Math.sin(r),
      cp = Math.cos(p),
      sp = Math.sin(p),
      cy = Math.cos(y),
      sy = Math.sin(y);
    return [
      [cy * cp, cy * sp * sr - sy * cr, cy * sp * cr + sy * sr],
      [sy * cp, sy * sp * sr + cy * cr, sy * sp * cr - cy * sr],
      [-sp, cp * sr, cp * cr],
    ];
  };
  const rayNE = (u, v, h, r, p, y) => {
    const b = [-(v - IH / 2) / fy, (u - IW / 2) / fx, 1],
      M = rot(r, p, y);
    const n = M[0][0] * b[0] + M[0][1] * b[1] + M[0][2] * b[2],
      e = M[1][0] * b[0] + M[1][1] * b[1] + M[1][2] * b[2],
      d = M[2][0] * b[0] + M[2][1] * b[1] + M[2][2] * b[2];
    if (d <= 0.05) return null;
    const t = h / d;
    return [n * t, e * t];
  };
  const toLL = ([n, e]) => [LAT0 + n / 111320, LON0 + e / (111320 * Math.cos(R(LAT0)))];

  /* ================= geolocation simulator ================= */
  if ($('gFrame')) {
    let px = 400,
      py = 160;
    const docNE = (u, v, h, r, p, y) => {
      const W = 2 * h * Math.tan(HF / 2),
        H = 2 * h * Math.tan(VF / 2);
      const dx = ((u - IW / 2) / IW) * W + h * Math.tan(r),
        dy = ((IH / 2 - v) / IH) * H + h * Math.tan(p);
      return [dy * Math.cos(y) - dx * Math.sin(y), dy * Math.sin(y) + dx * Math.cos(y)];
    };
    const gs = $('gPlot');
    const geo = () => {
      const h = +$('gAlt').value,
        r = R(+$('gRoll').value),
        p = R(+$('gPitch').value),
        y = R(+$('gYaw').value);
      $('gAltO').textContent = h + ' m';
      $('gRollO').textContent = $('gRoll').value + '°';
      $('gPitchO').textContent = $('gPitch').value + '°';
      $('gYawO').textContent = $('gYaw').value + '°';
      $('gTgt').style.left = (px / IW) * 100 + '%';
      $('gTgt').style.top = (py / IH) * 100 + '%';
      const good = rayNE(px, py, h, r, p, y),
        bad = docNE(px, py, h, r, p, y);
      const corners = [
        [0, 0],
        [IW, 0],
        [IW, IH],
        [0, IH],
      ].map(([u, v]) => rayNE(u, v, h, r, p, y));
      const W = gs.clientWidth,
        H = gs.clientHeight;
      if (W && H) {
        const C = {
          blue: colour('--blue'),
          or: colour('--or'),
          muted: colour('--muted'),
          panel: colour('--panel'),
        };
        const pts = [[0, 0], bad, ...(good ? [good] : []), ...corners.filter(Boolean)];
        const ext = Math.max(10, ...pts.map(([n, e]) => Math.max(Math.abs(n), Math.abs(e)))) * 1.15;
        const s = Math.min(W, H) / 2 / ext,
          cx = W / 2,
          cy = H / 2 + 6;
        const X = ([n, e]) => cx + e * s,
          Y = ([n]) => cy - n * s;
        const quad = corners.every(Boolean)
          ? `<polygon points="${corners.map((c) => X(c) + ',' + Y(c)).join(' ')}" fill="${C.blue}" fill-opacity=".12" stroke="${C.blue}" stroke-width="1.5"/>`
          : '';
        const fwd = [Math.cos(y) * ext * 0.35, Math.sin(y) * ext * 0.35];
        const lbl = `style="paint-order:stroke;stroke:${C.panel};stroke-width:4px"`;
        gs.innerHTML = `${quad}
        <line x1="${cx}" y1="${cy}" x2="${X(fwd)}" y2="${Y(fwd)}" stroke="${C.blue}" stroke-width="2"/>
        <circle cx="${cx}" cy="${cy}" r="6" fill="${C.blue}"/><text x="${cx + 9}" y="${cy + 18}" fill="${C.blue}" ${lbl}>drone</text>
        <text x="12" y="20" fill="${C.muted}" ${lbl}>North ↑ · view ±${Math.round(ext)} m</text>
        <circle cx="${X(bad)}" cy="${Y(bad)}" r="7" fill="none" stroke="${C.muted}" stroke-width="2.5"/>
        ${good ? `<circle cx="${X(good)}" cy="${Y(good)}" r="7" fill="${C.or}"/>` : ''}
        <text x="12" y="${H - 12}" fill="${C.muted}" ${lbl}>shaded = what the camera sees · orange = correct · ring = old formula</text>`;
      }
      const err = good ? Math.hypot(good[0] - bad[0], good[1] - bad[1]) : NaN;
      const g = good ? toLL(good) : null,
        b = toLL(bad);
      $('gOut').innerHTML = [
        ['Correct (rotation)', g ? `${g[0].toFixed(6)}, ${g[1].toFixed(6)}` : 'ray misses ground'],
        ['Old document formula', `${b[0].toFixed(6)}, ${b[1].toFixed(6)}`],
        ['Offset N / E (correct)', good ? `${good[0].toFixed(1)} / ${good[1].toFixed(1)} m` : '–'],
        ['Error of old formula', isNaN(err) ? '–' : `${err.toFixed(1)} m`],
      ]
        .map(([k, v]) => `<div><b>${k}</b><span>${v}</span></div>`)
        .join('');
    };
    const pick = (ev) => {
      const bx = $('gFrame').getBoundingClientRect();
      px = Math.max(0, Math.min(IW, ((ev.clientX - bx.left) / bx.width) * IW));
      py = Math.max(0, Math.min(IH, ((ev.clientY - bx.top) / bx.height) * IH));
      geo();
    };
    $('gFrame').addEventListener('click', pick);
    $('gFrame').addEventListener('keydown', (ev) => {
      const k = { ArrowLeft: [-16, 0], ArrowRight: [16, 0], ArrowUp: [0, -16], ArrowDown: [0, 16] }[
        ev.key
      ];
      if (k) {
        ev.preventDefault();
        px = Math.max(0, Math.min(IW, px + k[0]));
        py = Math.max(0, Math.min(IH, py + k[1]));
        geo();
      }
    });
    for (const id of ['gAlt', 'gRoll', 'gPitch', 'gYaw']) $(id).addEventListener('input', geo);
    const geoRO = new ResizeObserver(geo);
    geoRO.observe(gs);
  }

  /* ================= mission + software simulator ================= */
  if ($('mc')) {
    const mc = $('mc'),
      ctx = mc.getContext('2d');
    const VICTIMS = [
        [60, 0],
        [40, 62],
        [95, 88],
      ],
      LEG = 120,
      GAP = 30,
      SPEED = 4,
      ALT = 30;
    const FW = 2 * ALT * Math.tan(HF / 2),
      FH = 2 * ALT * Math.tan(VF / 2);
    const FLIGHT = 'F20261211-101500';
    let S;
    const T0 = 1796561600;
    const fmtT = (t) =>
      `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
    const addLog = (where, m, cls) => {
      const L = where === 'sw' ? $('swLog') : $('mLog');
      const d = document.createElement('div');
      d.textContent = `${fmtT(S.t)}  ${m}`;
      if (cls) d.className = cls;
      L.prepend(d);
      while (L.childElementCount > 160) L.lastChild.remove();
    };
    const reset = () => {
      S = {
        t: 0,
        mode: S ? S.mode : 'hyb',
        wifi: true,
        uart: true,
        gps: true,
        volts: 12.6,
        flight: 'AUTO',
        n: 0,
        e: 0,
        yaw: 0,
        path: 0,
        analysed: 0,
        gem: 0,
        quotaHit: false,
        incidents: [],
        bbFrames: 0,
        histFrames: 0,
        hitFrames: 0,
        missed: 0,
        nextA: 0,
        nextG: 0,
        nextB: 0,
        nextH: 0,
        done: false,
        landT: 0,
        skips: {},
      };
      $('mLog').innerHTML = '';
      $('swLog').innerHTML = '';
      addLog('m', 'Armed. Takeoff to 30 m. AUTO lawnmower survey (4 legs × 120 m).');
      addLog('sw', `ground: flight ${FLIGHT} started · INSERT INTO flights`);
    };
    const inView = ([vn, ve]) => {
      const dn = vn - S.n,
        de = ve - S.e,
        c = Math.cos(S.yaw),
        s = Math.sin(S.yaw);
      const f = dn * c + de * s,
        r = -dn * s + de * c;
      return Math.abs(f) < (FH / 2) * 0.9 && Math.abs(r) < (FW / 2) * 0.9;
    };
    const toPixel = ([vn, ve]) => {
      const dn = vn - S.n,
        de = ve - S.e,
        c = Math.cos(S.yaw),
        s = Math.sin(S.yaw);
      const f = dn * c + de * s,
        r = -dn * s + de * c;
      return [Math.round(IW / 2 + (r / FW) * IW), Math.round(IH / 2 - (f / FH) * IH)];
    };
    const skip = (why) => {
      S.skips[why] = (S.skips[why] || 0) + 1;
    };
    const ms = () => Math.round((T0 + S.t) * 1000);
    const analyse = () => {
      const kb = 38 + Math.round(Math.random() * 8);
      if (!S.wifi) {
        addLog('sw', 'GET /snapshot → timeout (Wi-Fi down) · link: down', 'hi');
        if (VICTIMS.some(inView)) S.missed++;
        return;
      }
      const telAge = S.uart ? 0.05 : 3 + (S.t % 1);
      addLog(
        'sw',
        `GET /snapshot 200 · ${kb} KB · X-Telemetry lat=${toLL([S.n, S.e])[0].toFixed(5)} alt=${S.flight === 'LAND' ? '<30' : 30} fix=${S.gps ? 3 : 0}`,
      );
      if (!S.uart || telAge > 1) {
        skip('stale telemetry');
        addLog('sw', '  gate: telemetry not from shutter time → skip (no pin)', 'md');
        if (VICTIMS.some(inView)) S.missed++;
        return;
      }
      if (!S.gps) {
        skip('no 3D GPS fix');
        addLog('sw', '  gate: no 3D GPS fix → skip (no pin)', 'md');
        if (VICTIMS.some(inView)) S.missed++;
        return;
      }
      S.analysed++;
      const seen = VICTIMS.filter(inView);
      if (!seen.length) return;
      S.hitFrames++;
      addLog(
        'sw',
        `  write data/flights/${FLIGHT}/hits/${ms()}.jpg · INSERT INTO frames (kind='hit')`,
      );
      for (const v of seen) {
        const [u, w] = toPixel(v),
          conf = (0.72 + Math.random() * 0.07).toFixed(2);
        const ln = v[0] + (Math.random() - 0.5) * 3,
          le = v[1] + (Math.random() - 0.5) * 3;
        const [lat, lon] = toLL([ln, le]);
        addLog(
          'sw',
          `  detector: person conf=${conf} at pixel (${u}, ${w}) → geolocate ${lat.toFixed(6)}, ${lon.toFixed(6)}`,
        );
        const near = S.incidents.find((i) => Math.hypot(i.n - ln, i.e - le) <= 15);
        if (near) {
          near.hits++;
          addLog(
            'sw',
            `  within 15 m of incident #${near.id} → UPDATE incidents SET hits=${near.hits} (no new alert)`,
          );
          continue;
        }
        const inc = { id: S.incidents.length + 1, n: ln, e: le, hits: 1, verified: null };
        let extra = '';
        if (S.mode === 'hyb' && S.gem < +$('mQuota').value) {
          S.gem++;
          inc.verified = true;
          extra = ' · cloud AI: person_present=true';
        }
        S.incidents.push(inc);
        addLog(
          'sw',
          `  NEW incident #${inc.id} → INSERT INTO incidents${extra} · Telegram alert`,
          'good',
        );
        addLog('m', `Incident #${inc.id} found.`);
      }
    };
    const step = (dt) => {
      if (S.done) return;
      S.t += dt;
      const quota = +$('mQuota').value || 20;
      if (S.flight === 'AUTO') {
        S.path += SPEED * dt;
        if (S.path >= LEG * 4) {
          S.flight = 'RTL';
          addLog('m', 'Survey complete → RTL.');
        } else {
          const leg = Math.floor(S.path / LEG),
            a = S.path % LEG;
          S.n = leg % 2 ? LEG - a : a;
          S.e = leg * GAP;
          S.yaw = leg % 2 ? Math.PI : 0;
        }
        S.volts -= dt * 0.0045;
      } else if (S.flight === 'RTL') {
        const d = Math.hypot(S.n, S.e);
        if (d < 1) {
          S.flight = 'LAND';
          addLog('m', 'Over home → LAND.');
        } else {
          const k = Math.min(1, (SPEED * 1.5 * dt) / d);
          S.yaw = Math.atan2(-S.e, -S.n);
          S.n -= S.n * k;
          S.e -= S.e * k;
        }
        S.volts -= dt * 0.004;
      } else if (S.flight === 'LAND') {
        S.landT += dt;
        if (S.landT > 8) {
          S.flight = 'LANDED';
          S.done = true;
          addLog('m', 'Landed and disarmed.');
        }
      }
      if (S.flight === 'AUTO' && S.volts <= 10.6) {
        S.flight = 'RTL';
        addLog(
          'm',
          'Pixhawk: battery 10.6 V → RTL (BATT_FS_LOW_ACT=2). Software only shows a red warning.',
          'hi',
        );
      }
      if (S.flight !== 'LANDED') {
        while (S.nextB <= S.t) {
          S.nextB += 1;
          S.bbFrames++;
        }
        if (S.mode === 'hyb') {
          while (S.nextH <= S.t) {
            S.nextH += 2;
            if (S.wifi) {
              S.histFrames++;
              addLog(
                'sw',
                `write data/flights/${FLIGHT}/history/${ms()}.jpg · INSERT INTO frames (kind='history')`,
                'lo',
              );
            }
          }
          while (S.nextA <= S.t) {
            S.nextA += 0.5;
            analyse();
          }
        } else {
          while (S.nextG <= S.t) {
            S.nextG += 3.5;
            if (!S.wifi) {
              if (VICTIMS.some(inView)) S.missed++;
              continue;
            }
            if (S.gem >= quota) {
              if (!S.quotaHit) {
                S.quotaHit = true;
                addLog('m', `Gemini 429: daily quota of ${quota} used. Detection stops.`, 'hi');
                addLog('sw', 'POST generateContent → 429 Too Many Requests', 'hi');
              }
              if (VICTIMS.some(inView)) S.missed++;
              continue;
            }
            S.gem++;
            S.analysed++;
            addLog('sw', `Pi → POST Gemini generateContent (call ${S.gem}/${quota})`);
            for (const v of VICTIMS.filter(inView)) {
              const ln = v[0] + (Math.random() - 0.5) * 3,
                le = v[1] + (Math.random() - 0.5) * 3;
              if (!S.incidents.find((i) => Math.hypot(i.n - ln, i.e - le) <= 15)) {
                S.incidents.push({ id: S.incidents.length + 1, n: ln, e: le, hits: 1 });
                addLog('m', `Incident #${S.incidents.length} found by Gemini.`);
              }
            }
          }
        }
      }
    };
    const drawMission = () => {
      const dpr = window.devicePixelRatio || 1,
        W = mc.clientWidth,
        H = mc.clientHeight;
      if (!W || !H) return;
      if (mc.width !== Math.round(W * dpr) || mc.height !== Math.round(H * dpr)) {
        mc.width = Math.round(W * dpr);
        mc.height = Math.round(H * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const minN = -25,
        maxN = 145,
        minE = -30,
        maxE = 120,
        pad = 14;
      const s = Math.min((W - pad * 2) / (maxE - minE), (H - pad * 2) / (maxN - minN));
      const ox = (W - (maxE - minE) * s) / 2,
        oy = (H - (maxN - minN) * s) / 2;
      const X = (e) => ox + (e - minE) * s,
        Y = (n) => oy + (maxN - n) * s;
      ctx.fillStyle = '#58803f';
      ctx.fillRect(0, 0, W, H);
      ctx.strokeStyle = 'rgba(255,255,255,.12)';
      ctx.lineWidth = 1;
      for (let g = -20; g <= 140; g += 10) {
        ctx.beginPath();
        ctx.moveTo(X(minE), Y(g));
        ctx.lineTo(X(maxE), Y(g));
        ctx.stroke();
      }
      for (let g = -30; g <= 120; g += 10) {
        ctx.beginPath();
        ctx.moveTo(X(g), Y(minN));
        ctx.lineTo(X(g), Y(maxN));
        ctx.stroke();
      }
      ctx.strokeStyle = 'rgba(255,255,255,.45)';
      ctx.setLineDash([5, 5]);
      ctx.beginPath();
      for (let l = 0; l < 4; l++) {
        const e = l * GAP;
        ctx.moveTo(X(e), Y(l % 2 ? LEG : 0));
        ctx.lineTo(X(e), Y(l % 2 ? 0 : LEG));
        if (l < 3) ctx.lineTo(X(e + GAP), Y(l % 2 ? 0 : LEG));
      }
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#fff';
      ctx.font = '600 13px Geist, sans-serif';
      ctx.fillText('H', X(0) - 4, Y(0) + 18);
      for (const [n, e] of VICTIMS) {
        ctx.fillStyle = '#ff6a1a';
        ctx.fillRect(X(e) - 3, Y(n) - 6, 6, 12);
      }
      for (const i of S.incidents) {
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.arc(X(i.e), Y(i.n), 11, 0, 7);
        ctx.stroke();
        ctx.fillStyle = '#fff';
        ctx.fillText('#' + i.id, X(i.e) + 13, Y(i.n) - 8);
      }
      const c = Math.cos(S.yaw),
        sn = Math.sin(S.yaw);
      const corner = (f, r) => [S.n + f * c - r * sn, S.e + f * sn + r * c];
      const healthy = S.wifi && S.uart && S.gps;
      ctx.fillStyle = healthy ? 'rgba(90,162,255,.22)' : 'rgba(255,107,107,.22)';
      ctx.strokeStyle = healthy ? '#9cc6ff' : '#ff8a8a';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      [
        [FH / 2, -FW / 2],
        [FH / 2, FW / 2],
        [-FH / 2, FW / 2],
        [-FH / 2, -FW / 2],
      ].forEach(([f, r], k) => {
        const [n, e] = corner(f, r);
        k ? ctx.lineTo(X(e), Y(n)) : ctx.moveTo(X(e), Y(n));
      });
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#1f5fd1';
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(X(S.e), Y(S.n), 6, 0, 7);
      ctx.fill();
      ctx.stroke();
      const label = `${S.flight} · ${S.wifi ? 'Wi-Fi up' : 'Wi-Fi DOWN'}${S.uart ? '' : ' · UART OFF'}${S.gps ? '' : ' · NO GPS'}`;
      ctx.font = '500 13px Geist, sans-serif';
      const tw = ctx.measureText(label).width;
      ctx.fillStyle = 'rgba(0,0,0,.6)';
      ctx.fillRect(8, 8, tw + 16, 24);
      ctx.fillStyle = '#fff';
      ctx.fillText(label, 16, 25);
    };
    const mOut = () => {
      const v = S.volts,
        kb = 40,
        quota = +$('mQuota').value || 20;
      $('mOut').innerHTML = [
        ['Time', fmtT(S.t)],
        [
          'Battery',
          `<span class="${v <= 10.6 ? 'hi' : v <= 11.1 ? 'md' : 'good'}">${v.toFixed(2)} V</span>`,
        ],
        ['Incidents', `${S.incidents.length} / 3`],
        ['Missed sightings', String(S.missed)],
        ['Frames analysed', String(S.analysed)],
        ['Cloud AI calls', `${S.gem} / ${quota}`],
        ['Pi black box', `${((S.bbFrames * kb) / 1024).toFixed(1)} MB`],
        ['Laptop storage', `${(((S.histFrames + S.hitFrames) * kb) / 1024).toFixed(1)} MB`],
      ]
        .map(([k, val]) => `<div><b>${k}</b><span>${val}</span></div>`)
        .join('');
    };
    const setMode = (m) => {
      S.mode = m;
      $('mHyb').classList.toggle('on', m === 'hyb');
      $('mA').classList.toggle('on', m === 'A');
      reset();
    };
    $('mHyb').addEventListener('click', () => setMode('hyb'));
    $('mA').addEventListener('click', () => setMode('A'));
    $('mReset').addEventListener('click', reset);
    const toggle = (key, btn, onMsg, offMsg) => {
      S[key] = !S[key];
      $(btn).classList.toggle('on', !S[key]);
      addLog('m', S[key] ? offMsg : onMsg, S[key] ? 'good' : 'hi');
    };
    $('mWifi').addEventListener('click', () =>
      toggle(
        'wifi',
        'mWifi',
        'Wi-Fi lost. Drone keeps flying (Pixhawk + RC). Pi keeps writing the black box.',
        'Wi-Fi back. Laptop resumes; the black box covers the gap.',
      ),
    );
    $('mUart').addEventListener('click', () =>
      toggle(
        'uart',
        'mUart',
        'TELEM2 cable unplugged. Video continues; telemetry goes stale; no pins.',
        'TELEM2 reconnected; telemetry fresh again.',
      ),
    );
    $('mGps').addEventListener('click', () => {
      toggle(
        'gps',
        'mGps',
        'GPS fix lost. Pixhawk EKF failsafe → LAND. Software stops placing pins.',
        'GPS fix back.',
      );
      if (!S.gps && S.flight !== 'LANDED') S.flight = 'LAND';
    });
    $('mBatt').addEventListener('click', () => {
      if (S.flight === 'AUTO') {
        S.volts = Math.min(S.volts, 10.75);
        addLog('m', 'Battery sagging (simulated).', 'md');
      }
    });
    reset();
    let last = performance.now();
    const loop = (now) => {
      const dt = Math.min(0.1, (now - last) / 1000) * (+$('mSpd').value || 4);
      last = now;
      const sub = Math.ceil(dt / 0.05);
      for (let k = 0; k < sub; k++) step(dt / sub);
      drawMission();
      mOut();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    const mRO = new ResizeObserver(drawMission);
    mRO.observe(mc);
  }
}
