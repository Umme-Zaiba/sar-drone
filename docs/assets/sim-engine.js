/* In-browser simulation of the whole SAR software, for the docs "Simulation" tab.
   It mirrors the Python code step by step and produces the SAME data shapes as the ground
   station's /api/state, /api/events, /api/analytics and /api/snapshots, so the shared console
   (console.js) shows it exactly like the real dashboard.

   simulated Pixhawk  -> survey flight, battery, failsafes (RTL at 10.6 V, LAND at 10.2 V / GPS loss)
   simulated Pi       -> camera frames rendered from the drone's real pose, telemetry at shutter time
   ground pipeline    -> gates -> colour detector -> geolocation -> 15 m clustering -> cloud AI check
                         (budget-capped) -> storage -> alert, every 0.5 s, with structured events */
(function () {
  'use strict';
  const R = (d) => (d * Math.PI) / 180;
  const HOME = [14.4644, 75.9218];
  const M_LAT = 111320,
    M_LON = 111320 * Math.cos(R(HOME[0]));
  const toLL = (n, e) => [HOME[0] + n / M_LAT, HOME[1] + e / M_LON];
  const IW = 480,
    IH = 360,
    HF = R(62.2),
    VF = R(48.8);
  const FX = IW / 2 / Math.tan(HF / 2),
    FY = IH / 2 / Math.tan(VF / 2);
  const LEG = 120,
    GAP = 30,
    LEGS = 4,
    SPEED = 4,
    ALT = 30;
  /* Three people, each in a different state that is TRUE inside the simulation, so the
     Analysis view has something real to measure. Start positions match the Python synthetic
     camera. w/h = size seen from above in metres; base = detector score at image centre. */
  const VICTIMS = [
    { n: 60, e: 0, posture: 'lying', waving: false, w: 0.7, h: 1.9, base: 0.72 },
    { n: 40, e: 62, posture: 'sitting', waving: true, w: 0.9, h: 1.0, base: 0.7 },
    // walks 0.3 m/s west along a 24 m path and back, so its sightings really move
    {
      n: 95,
      e: 88,
      posture: 'standing',
      walk: { de: -1, len: 24, speed: 0.3 },
      w: 0.6,
      h: 0.6,
      base: 0.69,
    },
  ];
  function victimAt(v, el) {
    if (!v.walk) return [v.n, v.e];
    const d = (el * v.walk.speed) % (2 * v.walk.len),
      x = d < v.walk.len ? d : 2 * v.walk.len - d;
    return [v.n + (v.walk.dn || 0) * x, v.e + (v.walk.de || 0) * x];
  }
  /* What a careful vision model could honestly say from ONE photo of each target. Movement
     cannot be judged from a single still, so it stays "unknown" unless the person is waving. */
  const AI_VIEW = {
    lying: {
      conf: 0.91,
      description: 'Person lying on open grass, orange top; no movement visible in one photo',
      a: { posture: 'lying', signs_of_movement: 'unknown', waving_or_signalling: 'no' },
    },
    sitting: {
      conf: 0.86,
      description: 'Person sitting on grass with one arm raised, appears to be waving',
      a: { posture: 'sitting', signs_of_movement: 'yes', waving_or_signalling: 'yes' },
    },
    standing: {
      conf: 0.8,
      description: 'Person standing upright in open grass, orange top',
      a: { posture: 'standing', signs_of_movement: 'unknown', waving_or_signalling: 'no' },
    },
    decoy: {
      conf: 0.88,
      description: 'Orange tarpaulin on grass; no person visible',
      a: { posture: 'unknown', signs_of_movement: 'unknown', waving_or_signalling: 'no' },
    },
  };
  const DECOY = [112, 34]; // an orange tarpaulin: looks like a person to a colour detector
  const CFG = {
    minConf: 0.6,
    maxTilt: 25,
    minAlt: 5,
    maxTelAge: 1,
    radius: 15,
    historyEvery: 2,
    budget: 2000,
    costPerCall: 0.1,
    perMin: 6,
  };
  const rnd = (a, b) => a + Math.random() * (b - a);
  const BUSHES = Array.from({ length: 420 }, () => [
    rnd(-40, 160),
    rnd(-40, 130),
    rnd(0.6, 2.2),
    Math.random(),
  ]);

  function rot(r, p, y) {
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
  }
  /* ground point (n,e) -> pixel, using the inverse of geolocation.py's pixel -> ray */
  function project(n, e, P) {
    const M = rot(P.roll, P.pitch, P.yaw),
      d = [n - P.n, e - P.e, P.alt];
    const b = [0, 1, 2].map((i) => M[0][i] * d[0] + M[1][i] * d[1] + M[2][i] * d[2]); // R^T * d
    if (b[2] <= 0.1) return null;
    return [IW / 2 + (FX * b[1]) / b[2], IH / 2 - (FY * b[0]) / b[2], b[2]];
  }
  /* pixel -> ground (n,e): the same maths as ground/sar_ground/geolocation.py */
  function geolocate(u, v, T) {
    const M = rot(T.roll, T.pitch, T.yaw),
      b = [-(v - IH / 2) / FY, (u - IW / 2) / FX, 1];
    const w = [0, 1, 2].map((i) => M[i][0] * b[0] + M[i][1] * b[1] + M[i][2] * b[2]);
    if (w[2] <= 0.05) return null;
    const t = T.alt_rel_m / w[2];
    return [T.n + w[0] * t, T.e + w[1] * t];
  }

  function create() {
    const view = document.createElement('canvas');
    view.width = IW;
    view.height = IH;
    view.setAttribute('aria-label', 'Simulated downward camera');
    const shot = document.createElement('canvas');
    shot.width = IW;
    shot.height = IH;
    let S,
      Q,
      A,
      lastDets = [];

    function reset() {
      const t0 = Date.now() / 1000;
      S = {
        t: t0,
        start: t0,
        speed: 4,
        ai: true,
        phase: 'TAKEOFF',
        armed: true,
        n: 0,
        e: 0,
        alt: 0,
        roll: 0,
        pitch: 0,
        yaw: 0,
        path: 0,
        volts: 12.6,
        landT: 0,
        gust: 0,
        faults: { wifi_drop: false, telemetry_loss: false, gps_loss: false, camera_freeze: false },
        telTs: t0,
        frameId: 0,
        lastFrameId: -1,
        nextTick: t0 + 0.5,
        lastHistory: 0,
        link: 'starting',
        downSince: null,
        incidents: [],
        snapshots: [],
        track: [],
        lastTrack: 0,
        frozen: null,
        lastMode: null,
        skipLogged: {},
        aiCalls: [],
        aiSpent: 0,
        flight:
          'F' +
          new Date(t0 * 1000).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-'),
      };
      Q = [];
      lastDets = [];
      A = {
        totals: {
          polled: 0,
          analysed: 0,
          skipped: 0,
          detections: 0,
          incidents: 0,
          ai_calls: 0,
          alerts: 0,
          history_frames: 0,
          hit_frames: 0,
          bytes_saved: 0,
          link_down_s: 0,
        },
        skip: {},
        conf: Array(10).fill(0),
        buckets: {},
        fetch: [],
      };
      log('info', 'link', 'ground station started', {
        edge: 'simulated Pi (in browser)',
        mode: 'simulation',
        detector: 'color',
        verifier: S.ai ? 'gemini (simulated)' : 'none',
        flight: S.flight,
      });
    }
    let seq = 0;
    function log(level, source, event, data) {
      Q.push({ seq: ++seq, ts: +S.t.toFixed(3), level, source, event, data: data || {} });
    }
    function bucket() {
      const k = Math.floor(S.t / 10) * 10;
      return (A.buckets[k] ||= { t: k, analysed: 0, skipped: 0, detections: 0 });
    }
    function count(k, n = 1) {
      A.totals[k] += n;
      if (k in { analysed: 1, skipped: 1, detections: 1 }) bucket()[k] += n;
    }
    function skip(reason, data) {
      A.skip[reason] = (A.skip[reason] || 0) + 1;
      count('skipped');
      if (S.t - (S.skipLogged[reason] || 0) >= 5) {
        S.skipLogged[reason] = S.t;
        log('warn', 'gate', `frame skipped: ${reason}`, { total: A.skip[reason], ...data });
      }
    }

    /* ---------- simulated Pixhawk ---------- */
    function fly(dt) {
      const prev = S.phase;
      if (S.phase === 'TAKEOFF') {
        S.alt = Math.min(ALT, S.alt + 3 * dt);
        if (S.alt >= ALT) S.phase = 'AUTO';
      } else if (S.phase === 'AUTO') {
        S.path += SPEED * dt;
        if (S.path >= LEG * LEGS) S.phase = 'RTL';
        else {
          const leg = Math.floor(S.path / LEG),
            a = S.path % LEG;
          S.n = leg % 2 ? LEG - a : a;
          S.e = leg * GAP;
          const targetYaw = leg % 2 ? Math.PI : 0;
          S.yaw +=
            Math.atan2(Math.sin(targetYaw - S.yaw), Math.cos(targetYaw - S.yaw)) *
            Math.min(1, dt * 1.5);
          const turning = Math.abs(Math.sin(targetYaw - S.yaw)) > 0.05 || a < 6;
          S.roll = turning ? R(12) : R(rnd(-1.5, 1.5));
          S.pitch = R(-4 + rnd(-1, 1));
        }
        S.volts -= dt * 0.0042;
      } else if (S.phase === 'RTL') {
        const d = Math.hypot(S.n, S.e);
        if (d < 1) S.phase = 'LAND';
        else {
          const k = Math.min(1, (SPEED * 1.5 * dt) / d);
          S.yaw = Math.atan2(-S.e, -S.n);
          S.n -= S.n * k;
          S.e -= S.e * k;
          S.roll = R(rnd(-2, 2));
          S.pitch = R(-6);
        }
        S.volts -= dt * 0.004;
      } else if (S.phase === 'LAND') {
        S.alt = Math.max(0, S.alt - 1.5 * dt);
        S.roll = S.pitch = 0;
        if (S.alt <= 0) {
          S.landT += dt;
          if (S.landT > 2) {
            S.phase = 'LANDED';
            S.armed = false;
          }
        }
      }
      if (S.gust > 0) {
        S.gust -= dt;
        S.roll = R(29);
      } else if (S.phase === 'AUTO' && Math.random() < dt / 70) S.gust = 1.2;
      if (S.faults.battery_volts) {
        S.volts = S.faults.battery_volts;
        S.faults.battery_volts = null;
      }
      if ((S.phase === 'AUTO' || S.phase === 'TAKEOFF') && S.volts <= 10.6) S.phase = 'RTL';
      if (S.phase !== 'LANDED' && S.phase !== 'LAND' && (S.volts <= 10.2 || S.faults.gps_loss))
        S.phase = 'LAND';
      if (S.phase !== prev)
        log(
          S.phase === 'LAND' || S.phase === 'RTL' ? 'warn' : 'info',
          'telemetry',
          `flight mode ${S.phase === 'LANDED' ? 'LAND (disarmed)' : S.phase}`,
          {
            battery_v: +S.volts.toFixed(2),
            reason:
              S.phase === 'RTL' && S.volts <= 10.6
                ? 'battery failsafe'
                : S.phase === 'LAND' && S.faults.gps_loss
                  ? 'GPS failsafe'
                  : S.phase === 'RTL'
                    ? 'survey complete'
                    : undefined,
            armed: S.armed,
          },
        );
      if (!S.faults.telemetry_loss) S.telTs = S.t;
    }
    function telemetry() {
      const [lat, lon] = toLL(S.n + rnd(-0.8, 0.8), S.e + rnd(-0.8, 0.8));
      return {
        ts: S.telTs,
        lat: S.faults.gps_loss ? null : lat,
        lon: S.faults.gps_loss ? null : lon,
        alt_rel_m: +S.alt.toFixed(2),
        roll: S.roll,
        pitch: S.pitch,
        yaw: S.yaw,
        battery_v: +S.volts.toFixed(3),
        mode: S.phase === 'LANDED' ? 'LAND' : S.phase === 'TAKEOFF' ? 'GUIDED' : S.phase,
        armed: S.armed,
        gps_fix: S.faults.gps_loss ? 0 : 3,
        satellites: S.faults.gps_loss ? 0 : 12,
        n: S.n,
        e: S.e,
      };
    }

    /* ---------- simulated Pi camera ---------- */
    function draw(cv, P, dets) {
      const g = cv.getContext('2d');
      g.fillStyle = '#56783f';
      g.fillRect(0, 0, IW, IH);
      if (P.alt < 1) {
        g.fillStyle = '#3b3b3b';
        g.fillRect(0, 0, IW, IH);
        g.fillStyle = '#ddd';
        g.font = '16px system-ui';
        g.fillText('on the ground', 16, 28);
        return;
      }
      for (const [n, e, r, c] of BUSHES) {
        const p = project(n, e, P);
        if (!p || p[0] < -20 || p[0] > IW + 20 || p[1] < -20 || p[1] > IH + 20) continue;
        g.fillStyle = c < 0.5 ? '#4a6a35' : '#6a8a4a';
        g.beginPath();
        g.arc(p[0], p[1], (r * FX) / p[2], 0, 7);
        g.fill();
      }
      g.strokeStyle = 'rgba(255,255,255,.18)';
      g.lineWidth = 1;
      const seg = (a, b) => {
        const p1 = project(a[0], a[1], P),
          p2 = project(b[0], b[1], P);
        if (p1 && p2) {
          g.beginPath();
          g.moveTo(p1[0], p1[1]);
          g.lineTo(p2[0], p2[1]);
          g.stroke();
        }
      };
      for (let k = -40; k <= 160; k += 10) {
        seg([k, -40], [k, 130]);
        if (k <= 130) seg([-40, k], [160, k]);
      }
      const s = (m, p) => (m * FX) / p[2];
      {
        const p = project(DECOY[0], DECOY[1], P);
        if (p) {
          g.fillStyle = '#ff7a1a';
          g.save();
          g.translate(p[0], p[1]);
          g.rotate(-P.yaw + 0.4);
          g.fillRect(-s(1.1, p), -s(0.8, p), s(2.2, p), s(1.6, p));
          g.restore();
        }
      }
      const el = S.t - S.start;
      for (const v of VICTIMS) {
        const [n, e] = victimAt(v, el);
        const p = project(n, e, P);
        if (!p) continue;
        g.save();
        g.translate(p[0], p[1]);
        g.rotate(-P.yaw);
        const skin = '#e8c39e',
          top = '#ff5a14',
          legs = '#2f3b63';
        const disc = (x, y, r, c) => {
          g.fillStyle = c;
          g.beginPath();
          g.arc(s(x, p), s(y, p), s(r, p), 0, 7);
          g.fill();
        };
        if (v.posture === 'lying') {
          g.fillStyle = top;
          g.fillRect(-s(0.3, p), -s(0.6, p), s(0.6, p), s(1.2, p));
          disc(0, -0.75, 0.17, skin);
          g.fillStyle = legs;
          g.fillRect(-s(0.25, p), s(0.6, p), s(0.5, p), s(0.5, p));
        } else if (v.posture === 'sitting') {
          g.fillStyle = legs; // legs stretched out in front
          g.fillRect(-s(0.22, p), s(0.05, p), s(0.44, p), s(0.55, p));
          disc(0, 0, 0.33, top);
          disc(0, -0.05, 0.15, skin);
          const a = Math.sin(el * 7) * 0.6; // waving arm
          g.save();
          g.translate(s(0.3, p), -s(0.05, p));
          g.rotate(-1.2 + a);
          g.fillStyle = top;
          g.fillRect(0, -s(0.06, p), s(0.55, p), s(0.12, p));
          g.restore();
        } else {
          const sw = Math.sin(el * 5) * 0.18; // stride
          disc(0.06, sw, 0.09, legs);
          disc(-0.06, -sw, 0.09, legs);
          g.fillStyle = top;
          g.fillRect(-s(0.25, p), -s(0.12, p), s(0.5, p), s(0.24, p));
          disc(0, 0, 0.12, skin);
        }
        g.restore();
      }
      g.fillStyle = 'rgba(0,0,0,.5)';
      g.fillRect(0, 0, IW, 22);
      g.fillStyle = '#fff';
      g.font = '12px ui-monospace, Menlo, monospace';
      g.fillText(
        `SIM  alt ${P.alt.toFixed(1)} m  hdg ${(((P.yaw * 180) / Math.PI + 360) % 360).toFixed(0)}°  roll ${((P.roll * 180) / Math.PI).toFixed(0)}°`,
        8,
        15,
      );
      for (const d of dets || []) {
        g.strokeStyle = '#ffb000';
        g.lineWidth = 2;
        g.strokeRect(d.cx - d.w / 2 - 3, d.cy - d.h / 2 - 3, d.w + 6, d.h + 6);
        g.fillStyle = '#ffb000';
        g.fillText(d.confidence.toFixed(2), d.cx - d.w / 2 - 3, d.cy - d.h / 2 - 7);
      }
    }

    /* ---------- colour detector (finds orange things; cannot tell a tarp from a person) ---------- */
    function detect(P) {
      const out = [];
      const consider = (n, e, wM, hM, base, label, who) => {
        const p = project(n, e, P);
        if (!p) return;
        const [u, v] = p,
          m = 6;
        if (u < m || u > IW - m || v < m || v > IH - m) return;
        const edge = Math.hypot((u - IW / 2) / (IW / 2), (v - IH / 2) / (IH / 2)) / Math.SQRT2;
        const conf = Math.min(
          0.95,
          base + 0.12 * (1 - edge) - Math.max(0, P.alt - 35) * 0.01 + rnd(-0.03, 0.03),
        );
        out.push({
          cx: u + rnd(-1.5, 1.5),
          cy: v + rnd(-1.5, 1.5),
          w: (wM * FX) / p[2],
          h: (hM * FX) / p[2],
          confidence: +conf.toFixed(3),
          label: 'high-vis object',
          source: 'color',
          truth: label,
          who,
        });
      };
      const el = S.t - S.start;
      for (const v of VICTIMS) {
        const [n, e] = victimAt(v, el);
        consider(n, e, v.w, v.h, v.base, 'person', v.posture);
      }
      consider(DECOY[0], DECOY[1], 2.4, 1.8, 0.53, 'tarpaulin', 'decoy');
      return out;
    }

    /* ---------- ground pipeline, one poll of /snapshot ---------- */
    function pipeline() {
      count('polled', S.faults.wifi_drop ? 0 : 1);
      if (S.faults.wifi_drop) {
        if (S.link !== 'down') {
          S.downSince = S.t;
          log('error', 'link', 'cannot reach drone', {
            error: 'ConnectTimeout: GET /snapshot timed out after 2 s',
          });
        }
        S.link = 'down';
        return;
      }
      if (S.link !== 'ok') {
        if (S.downSince) {
          const d = S.t - S.downSince;
          A.totals.link_down_s += d;
          log('info', 'link', 'link restored', { down_s: +d.toFixed(1) });
        } else log('info', 'link', 'connected to drone', { edge: 'simulated Pi' });
        S.link = 'ok';
        S.downSince = null;
      }
      A.fetch.push(rnd(18, 45));
      if (A.fetch.length > 200) A.fetch.shift();
      const tel = telemetry();
      if (tel.mode !== S.lastMode) {
        S.lastMode = tel.mode;
      }
      if (!S.faults.camera_freeze) {
        S.frameId++;
        S.frozen = { n: S.n, e: S.e, alt: S.alt, roll: S.roll, pitch: S.pitch, yaw: S.yaw };
      }
      const P = S.faults.camera_freeze && S.frozen ? S.frozen : S;
      if (S.frameId === S.lastFrameId) return skip('duplicate frame');
      S.lastFrameId = S.frameId;
      if (S.t - S.lastTrack >= 1 && tel.lat != null) {
        S.track.push([tel.lat, tel.lon]);
        S.lastTrack = S.t;
        if (S.track.length > 900) S.track.shift();
      }
      const kb = Math.round(rnd(34, 46));
      if (S.t - S.lastHistory >= CFG.historyEvery) {
        S.lastHistory = S.t;
        count('history_frames');
        count('bytes_saved', kb * 1024);
        log('debug', 'storage', 'history frame saved', {
          path: `flights/${S.flight}/history/${Math.round(S.t * 1000)}.jpg`,
          kb,
        });
      }
      const age = Math.abs(S.t - tel.ts);
      if (age > CFG.maxTelAge) return skip('stale telemetry', { age_s: +age.toFixed(2) });
      if (tel.lat == null || tel.gps_fix < 3)
        return skip('no 3D GPS fix', { gps_fix: tel.gps_fix });
      if (tel.alt_rel_m < CFG.minAlt) return skip('too low', { alt_m: tel.alt_rel_m });
      const tilt = (Math.max(Math.abs(tel.roll), Math.abs(tel.pitch)) * 180) / Math.PI;
      if (tilt > CFG.maxTilt) return skip('tilted too far', { tilt_deg: +tilt.toFixed(1) });
      const raw = detect(P);
      count('analysed');
      for (const d of raw)
        if (d.confidence < CFG.minConf)
          log('debug', 'detector', 'candidate below threshold', {
            confidence: d.confidence,
            threshold: CFG.minConf,
          });
      const dets = raw.filter((d) => d.confidence >= CFG.minConf);
      lastDets = dets;
      if (!dets.length) return;
      draw(shot, P, []);
      const img = shot.toDataURL('image/jpeg', 0.72);
      count('hit_frames');
      count('bytes_saved', kb * 1024);
      log('debug', 'storage', 'hit frame saved', {
        path: `flights/${S.flight}/hits/${Math.round(S.t * 1000)}.jpg`,
        people: dets.length,
      });
      for (const d of dets) {
        A.conf[Math.min(9, Math.max(0, Math.floor((d.confidence - 0.5) / 0.05)))]++;
        count('detections');
        const g = geolocate(d.cx, d.cy, { ...tel, n: tel.n + rnd(-1, 1), e: tel.e + rnd(-1, 1) });
        if (!g) {
          skip('ray misses ground');
          continue;
        }
        const [lat, lon] = toLL(g[0], g[1]);
        log('info', 'detector', 'person detected', {
          confidence: d.confidence,
          label: d.label,
          source: d.source,
          pixel: [Math.round(d.cx), Math.round(d.cy)],
          lat: +lat.toFixed(7),
          lon: +lon.toFixed(7),
          ms: Math.round(rnd(12, 30)),
        });
        handle(d, g, lat, lon, img);
      }
    }
    function handle(d, g, lat, lon, img) {
      const near = S.incidents.find((i) => Math.hypot(i.nn - g[0], i.ee - g[1]) <= CFG.radius);
      const snap = {
        id: S.snapshots.length + 1,
        frame_ts: S.t,
        lat,
        lon,
        confidence: d.confidence,
        source: d.source,
        label: d.label,
        image_path: img,
        cx: d.cx,
        cy: d.cy,
        bw: d.w,
        bh: d.h,
        img_w: IW,
        img_h: IH,
      };
      if (near) {
        const moved = Math.hypot(near.nn - g[0], near.ee - g[1]);
        near.nn = (near.nn * near.hits + g[0]) / (near.hits + 1);
        near.ee = (near.ee * near.hits + g[1]) / (near.hits + 1);
        [near.lat, near.lon] = toLL(near.nn, near.ee);
        near.hits++;
        near.last_seen = S.t;
        if (d.confidence > near.best_confidence) {
          near.best_confidence = d.confidence;
          near.best_image = img;
        }
        S.snapshots.unshift({
          ...snap,
          incident_id: near.id,
          status: near.status,
          verified: near.verified,
          description: near.description,
        });
        log('debug', 'incident', `incident #${near.id} seen again`, {
          sightings: near.hits,
          offset_m: +moved.toFixed(1),
        });
      } else {
        const inc = {
          id: S.incidents.length + 1,
          nn: g[0],
          ee: g[1],
          lat,
          lon,
          hits: 1,
          first_seen: S.t,
          last_seen: S.t,
          best_confidence: d.confidence,
          best_image: img,
          verified: null,
          status: 'new',
          description: `${d.label} (${d.source})`,
          ai_confidence: null,
          assessment: null,
          truth: d.truth,
          who: d.who,
        };
        if (S.ai) {
          S.aiCalls = S.aiCalls.filter((t) => S.t - t < 60);
          if (S.aiCalls.length >= CFG.perMin)
            log('warn', 'ai', 'cloud check skipped', { reason: 'skipped: rate limit' });
          else if (S.aiSpent + CFG.costPerCall > CFG.budget)
            log('warn', 'ai', 'cloud check skipped', { reason: 'skipped: monthly budget reached' });
          else {
            S.aiCalls.push(S.t);
            S.aiSpent += CFG.costPerCall;
            count('ai_calls');
            const person = d.truth === 'person';
            const view = AI_VIEW[d.who] || AI_VIEW.decoy;
            const conf = +Math.min(0.99, view.conf + rnd(-0.03, 0.03)).toFixed(2);
            inc.verified = person ? 1 : 0;
            inc.description = view.description;
            inc.ai_confidence = conf;
            inc.assessment = {
              ...view.a,
              in_water: 'no',
              partly_covered: 'no',
              visible_hazards: '',
            };
            log('info', 'ai', 'cloud check answered', {
              provider: 'gemini (simulated)',
              person_present: person,
              confidence: conf,
              assessment: inc.assessment,
              spent_inr: +S.aiSpent.toFixed(2),
              ms: Math.round(rnd(700, 1400)),
            });
          }
        }
        S.incidents.unshift(inc);
        count('incidents');
        S.snapshots.unshift({
          ...snap,
          incident_id: inc.id,
          status: inc.status,
          verified: inc.verified,
          description: inc.description,
        });
        log('alert', 'incident', `NEW incident #${inc.id}`, {
          lat: +lat.toFixed(7),
          lon: +lon.toFixed(7),
          confidence: d.confidence,
          verified: inc.verified,
          image: `flights/${S.flight}/hits/${Math.round(S.t * 1000)}.jpg`,
        });
        if (inc.verified !== 0) {
          count('alerts');
          log('info', 'alert', 'Telegram alert sent (simulated)', { incident: inc.id });
        } else log('info', 'alert', 'no alert: cloud check says no person', { incident: inc.id });
      }
      if (S.snapshots.length > 300) S.snapshots.length = 300;
    }

    /* ---------- time ----------
       Physics + pipeline run on a wall-clock timer, so the flight keeps real pace even when
       the browser slows screen refreshes (background tab, busy laptop). Drawing uses rAF. */
    let last = performance.now(),
      running = true;
    function step() {
      const now = performance.now();
      const real = Math.min(1.5, (now - last) / 1000);
      last = now;
      if (!running) return;
      let dt = real * S.speed;
      while (dt > 0) {
        const h = Math.min(0.05, dt);
        S.t += h;
        dt -= h;
        fly(h);
        while (S.t >= S.nextTick) {
          S.nextTick += 0.5;
          if (S.phase !== 'LANDED') pipeline();
        }
      }
    }
    function frame() {
      draw(
        view,
        S.faults.camera_freeze && S.frozen ? S.frozen : S,
        S.link === 'ok' ? lastDets : [],
      );
      requestAnimationFrame(frame);
    }
    reset();
    setInterval(step, 50);
    requestAnimationFrame(frame);

    function footprint() {
      const P = S,
        pts = [
          [0, 0],
          [IW, 0],
          [IW, IH],
          [0, IH],
        ].map(([u, v]) => geolocate(u, v, { ...P, alt_rel_m: P.alt }));
      return pts.every(Boolean) && P.alt > 1 ? pts.map(([n, e]) => toLL(n, e)) : [];
    }
    function analytics() {
      const el = Math.max(1, S.t - S.start),
        fm = [...A.fetch].sort((a, b) => a - b);
      const byStatus = {};
      for (const i of S.incidents) byStatus[i.status] = (byStatus[i.status] || 0) + 1;
      return {
        elapsed_s: +el.toFixed(1),
        totals: {
          ...A.totals,
          link_up_pct: +(
            100 *
            (1 - (A.totals.link_down_s + (S.downSince ? S.t - S.downSince : 0)) / el)
          ).toFixed(1),
          fetch_ms_p50: fm.length ? fm[fm.length >> 1] : null,
          ai_spent_inr: +S.aiSpent.toFixed(2),
        },
        skip_reasons: { ...A.skip },
        confidence_bins: A.conf.map((c, i) => ({
          lo: +(0.5 + i * 0.05).toFixed(2),
          hi: +(0.55 + i * 0.05).toFixed(2),
          count: c,
        })),
        timeline: Object.keys(A.buckets)
          .sort((a, b) => a - b)
          .slice(-60)
          .map((k) => A.buckets[k]),
        incidents_by_status: byStatus,
      };
    }

    const adapter = {
      title: 'SAR Ground Station',
      modeLabel: 'SIMULATION',
      threshold: CFG.minConf,
      interval: 700,
      camera: { type: 'canvas', el: view },
      img: (p) => p,
      async poll() {
        const ev = Q.splice(0, Q.length);
        const T = telemetry();
        return {
          now: S.t,
          state: {
            mode: 'simulation',
            link: S.link === 'starting' ? 'starting' : S.link,
            flight_id: S.flight,
            edge_url: '',
            telemetry: { ...T, ts: S.telTs },
            track: S.track,
            footprint: footprint(),
            frames_analysed: A.totals.analysed,
            // eslint-disable-next-line no-unused-vars -- drop the sim-only fields
            incidents: S.incidents.map(({ nn, ee, truth, who, ...i }) => i),
            ai: S.ai
              ? {
                  provider: 'gemini',
                  status: 'ok',
                  spent_inr: +S.aiSpent.toFixed(2),
                  budget_inr: CFG.budget,
                }
              : { provider: 'none', status: 'off' },
          },
          events: ev,
          analytics: analytics(),
          snapshots: S.snapshots.map((s) => {
            const i = S.incidents.find((x) => x.id === s.incident_id);
            return i
              ? { ...s, status: i.status, verified: i.verified, description: i.description }
              : s;
          }),
        };
      },
      async setStatus(id, status) {
        const i = S.incidents.find((x) => x.id === id);
        if (i) {
          i.status = status;
          log('info', 'incident', `incident #${id} marked ${status}`, { by: 'operator' });
        }
      },
      faults: {
        get: async () => ({ simulation: true, ...S.faults }),
        set: async (b) => {
          for (const [k, v] of Object.entries(b)) {
            if (k === 'battery_volts') {
              S.faults.battery_volts = v;
              log('warn', 'sim', 'fault injected: battery sag', { volts: v });
            } else if (k in S.faults) {
              S.faults[k] = v;
              log(
                v ? 'warn' : 'info',
                'sim',
                `${v ? 'fault injected' : 'fault cleared'}: ${k.replace('_', ' ')}`,
                {},
              );
            }
          }
          return { simulation: true, ...S.faults };
        },
      },
    };
    return {
      adapter,
      setSpeed: (x) => (S.speed = x),
      setAI: (on) => {
        S.ai = on;
        log(
          'info',
          'ai',
          on
            ? 'cloud check turned on (simulated Gemini Flash-Lite, ₹0.10/check)'
            : 'cloud check turned off',
          {},
        );
      },
      pause: (p) => (running = !p),
      restart: () => location.reload(),
      state: () => S,
    };
  }
  window.SARSim = { create };
})();
