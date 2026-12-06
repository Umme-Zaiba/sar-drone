/* Hardware block diagram (both pages) + hardware setup simulator (sim-hardware page only). */
{
  const $ = (id) => document.getElementById(id);
  const svg = $('hwBlock');
  const colour = (n) => {
    const e = document.createElement('i');
    e.style.color = `var(${n})`;
    document.body.appendChild(e);
    const c = getComputedStyle(e).color;
    e.remove();
    return c;
  };
  const esc = (s) =>
    String(s).replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );

  /* nodes: id, label, sub, x, y (wide layout, 0..1), x, y (narrow layout), group */
  const NODES = [
    ['bat', 'LiPo 3S 1800 mAh', '11.1–12.6 V', 0.08, 0.12, 0.25, 0.05, 'power'],
    ['pm', 'Power module', 'V + A sense, 5 V', 0.3, 0.12, 0.75, 0.05, 'power'],
    ['ubec', 'UBEC 5 V / 3 A', 'Pi supply', 0.08, 0.52, 0.25, 0.3, 'power'],
    ['esc', 'PDB → 4 ESCs → motors', 'F450 frame', 0.3, 0.88, 0.75, 0.96, 'flight'],
    ['px', 'Pixhawk 2.4.8', 'ArduCopter', 0.52, 0.3, 0.75, 0.3, 'flight'],
    ['gps', 'GPS + compass', 'on mast', 0.76, 0.08, 0.25, 0.52, 'flight'],
    ['rc', 'FlySky receiver', 'FS-i6 radio', 0.76, 0.3, 0.75, 0.52, 'flight'],
    ['pi', 'Raspberry Pi 3B', 'sar_edge :5000', 0.3, 0.52, 0.25, 0.74, 'mission'],
    ['cam', 'Pi Camera V2', 'nadir, CSI', 0.3, 0.88, 0.25, 0.96, 'mission'],
    ['lap', 'Laptop', 'sar_ground :8000', 0.76, 0.62, 0.75, 0.74, 'ground'],
  ];
  /* edges: id, from, to, kind (power|data), label */
  const EDGES = [
    ['e_bpm', 'bat', 'pm', 'power', 'XT60'],
    ['e_bub', 'bat', 'ubec', 'power', 'battery'],
    ['e_besc', 'pm', 'esc', 'power', 'battery'],
    ['e_pmpx', 'pm', 'px', 'power', '5 V + sense'],
    ['e_ubpi', 'ubec', 'pi', 'power', '5 V → pin 2, GND → pin 6'],
    ['e_pxesc', 'px', 'esc', 'data', 'PWM ×4'],
    ['e_gps', 'gps', 'px', 'data', 'GPS + I²C'],
    ['e_rc', 'rc', 'px', 'data', 'PPM / iBUS'],
    ['e_uart', 'px', 'pi', 'data', 'TELEM2: TX→10, RX→8, GND→6'],
    ['e_cam', 'cam', 'pi', 'data', 'CSI ribbon'],
    ['e_wifi', 'pi', 'lap', 'data', 'Wi-Fi HTTP'],
  ];
  let status = {}; /* edge id -> 'ok' | 'bad' | 'warn' | 'off' */

  const draw = () => {
    if (!svg) return;
    const W = svg.clientWidth,
      H = svg.clientHeight;
    if (!W || !H) return;
    const narrow = W < 620;
    const bw = narrow ? Math.min(150, W * 0.44) : Math.min(170, W * 0.2),
      bh = 50;
    const pos = Object.fromEntries(
      NODES.map((n) => [
        n[0],
        {
          x: (narrow ? n[5] : n[3]) * (W - bw) + bw / 2,
          y: (narrow ? n[6] : n[4]) * (H - bh) + bh / 2,
          n,
        },
      ]),
    );
    const C = {
      ok: colour('--ok'),
      bad: colour('--bad'),
      warn: colour('--warn'),
      off: colour('--line'),
      ink: colour('--ink'),
      muted: colour('--muted'),
      power: colour('--or'),
      data: colour('--blue'),
      panel: colour('--panel'),
      bg: colour('--bg'),
      line: colour('--line'),
    };
    const edgePt = (a, b) => {
      /* point on a's box edge toward b */
      const dx = b.x - a.x,
        dy = b.y - a.y,
        sx = bw / 2 / Math.abs(dx || 1e-6),
        sy = bh / 2 / Math.abs(dy || 1e-6),
        s = Math.min(sx, sy);
      return [a.x + dx * s, a.y + dy * s];
    };
    let out = '';
    for (const [id, f, t, kind, label] of EDGES) {
      const a = pos[f],
        b = pos[t],
        [x1, y1] = edgePt(a, b),
        [x2, y2] = edgePt(b, a);
      const st = status[id];
      const col = st ? C[st] : C[kind];
      const dash = kind === 'data' ? ` stroke-dasharray="7 6"` : '';
      const anim =
        kind === 'data' && (!st || st === 'ok')
          ? `<animate attributeName="stroke-dashoffset" from="26" to="0" dur="1s" repeatCount="indefinite"/>`
          : '';
      out += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${col}" stroke-width="${kind === 'power' ? 4 : 2.5}"${dash}>${anim}</line>`;
      if (!narrow || id === 'e_uart' || id === 'e_ubpi') {
        const mx = (x1 + x2) / 2,
          my = (y1 + y2) / 2;
        out += `<text x="${mx}" y="${my - 6}" text-anchor="middle" fill="${C.muted}" style="paint-order:stroke;stroke:${C.panel};stroke-width:4px;font-size:12px">${esc(label)}</text>`;
      }
    }
    for (const { x, y, n } of Object.values(pos)) {
      const g = n[7],
        border = g === 'ground' ? C.power : g === 'mission' || g === 'flight' ? C.data : C.line;
      out += `<g><rect x="${x - bw / 2}" y="${y - bh / 2}" width="${bw}" height="${bh}" rx="9" fill="${C.bg}" stroke="${border}" stroke-width="1.5"/>
      <text x="${x}" y="${y - 3}" text-anchor="middle" fill="${C.ink}" style="font-weight:600;font-size:13px">${esc(n[1])}</text>
      <text x="${x}" y="${y + 14}" text-anchor="middle" fill="${C.muted}" style="font-size:12px">${esc(n[2])}</text></g>`;
    }
    out += `<text x="10" y="${H - 10}" fill="${C.muted}" style="font-size:12px">thick = power · dashed = data</text>`;
    svg.innerHTML = out;
  };
  if (svg) {
    const ro = new ResizeObserver(draw);
    ro.observe(svg);
  }

  /* ---------------- simulator ---------------- */
  const form = $('hwForm');
  if (form) {
    const PRESETS = {
      correct: {
        uart: 'crossed',
        gnd: 'yes',
        t5v: 'taped',
        pipower: 'ubec',
        cam: 'seated',
        console: 'off',
        bt: 'disabled',
        baud: '57600',
        proto: '2',
        band: '24',
        rcfs: 'set',
      },
      fresh: {
        uart: 'crossed',
        gnd: 'yes',
        t5v: 'taped',
        pipower: 'ubec',
        cam: 'seated',
        console: 'on',
        bt: 'default',
        baud: '57600',
        proto: '2',
        band: '24',
        rcfs: 'set',
      },
      mistakes: {
        uart: 'straight',
        gnd: 'no',
        t5v: 'tied',
        pipower: 'ubec',
        cam: 'loose',
        console: 'off',
        bt: 'disabled',
        baud: '57600',
        proto: '2',
        band: '5',
        rcfs: 'hold',
      },
    };
    const val = (name) => form.elements[name].value;
    const setPreset = (p) => {
      for (const [k, v] of Object.entries(PRESETS[p])) form.elements[k].value = v;
      evaluate(true);
    };
    const evaluate = (boot) => {
      const s = Object.fromEntries(
        [...form.elements].filter((e) => e.name).map((e) => [e.name, e.value]),
      );
      const log = [],
        res = {};
      status = {};
      /* power */
      let pi = 'ok';
      if (s.pipower === 'none') pi = 'off';
      else if (s.pipower === 'telem') pi = 'warn';
      status.e_ubpi = s.pipower === 'ubec' ? 'ok' : s.pipower === 'telem' ? 'warn' : 'bad';
      log.push(['Battery connected. Pixhawk boots from the power module.', 'ok']);
      if (pi === 'off')
        log.push(['Raspberry Pi has no power. Nothing on the mission side works.', 'bad']);
      else if (pi === 'warn')
        log.push([
          'Pi powered from Pixhawk TELEM 5 V: that rail is shared and current-limited. Expect brownouts and reboots when Wi-Fi and camera peak.',
          'warn',
        ]);
      else log.push(['Pi boots from the UBEC (5 V / 3 A). Stable.', 'ok']);
      if (s.t5v === 'tied' && s.pipower === 'ubec')
        log.push([
          'DF13 pin 1 (+5 V) tied to the Pi 5 V while the UBEC also feeds it: two supplies joined, risk of backfeed damage.',
          'bad',
        ]);
      /* UART */
      let hb = pi !== 'off';
      const why = [];
      if (s.gnd === 'no') {
        hb = false;
        why.push('no common ground: the Pi cannot read the voltage levels');
      }
      if (s.uart === 'straight') {
        hb = false;
        why.push("TX wired to TX: both sides talk into each other's mouths");
      }
      if (s.uart === 'open') {
        hb = false;
        why.push('TX/RX not connected');
      }
      if (s.proto !== '2') {
        hb = false;
        why.push('SERIAL2_PROTOCOL is not MAVLink 2: Pixhawk sends nothing useful');
      }
      if (s.baud !== '57600') {
        hb = false;
        why.push('baud mismatch: bytes arrive as garbage');
      }
      if (s.console === 'on') {
        hb = false;
        why.push(
          'Linux serial console owns the port: it sends a login prompt into the Pixhawk and eats MAVLink bytes',
        );
      }
      let flaky = false;
      if (hb && s.bt === 'default') {
        flaky = true;
      }
      status.e_uart = pi === 'off' ? 'off' : !hb ? 'bad' : flaky ? 'warn' : 'ok';
      if (pi !== 'off') {
        if (!hb)
          log.push(['MAVLink: waiting for heartbeat… timeout. ' + why.join('; ') + '.', 'bad']);
        else if (flaky)
          log.push([
            'MAVLink heartbeat received, but on the mini-UART (Bluetooth has the good PL011). Its speed drifts with CPU clock: expect checksum errors and dropouts.',
            'warn',
          ]);
        else
          log.push([
            'MAVLink HEARTBEAT from system 1. SET_MESSAGE_INTERVAL accepted. Telemetry at 10 Hz.',
            'ok',
          ]);
      }
      /* camera */
      const cam = pi !== 'off' && s.cam === 'seated';
      status.e_cam = pi === 'off' ? 'off' : cam ? 'ok' : 'bad';
      if (pi !== 'off')
        log.push([
          cam
            ? 'Camera detected: imx219 640×480 @10 fps.'
            : 'No camera detected: ribbon loose or reversed (blue side faces the Ethernet port on a Pi 3B).',
          cam ? 'ok' : 'bad',
        ]);
      /* wifi */
      const wifi = pi !== 'off' && s.band === '24';
      status.e_wifi = pi === 'off' ? 'off' : wifi ? (pi === 'warn' ? 'warn' : 'ok') : 'bad';
      if (pi !== 'off')
        log.push([
          wifi
            ? 'Wi-Fi joined the 2.4 GHz WPA2 hotspot. sardrone.local resolves.'
            : 'Hotspot is 5 GHz: the Pi 3B radio cannot see it.',
          wifi ? 'ok' : 'bad',
        ]);
      /* flight side */
      status.e_rc = s.rcfs === 'set' ? 'ok' : 'warn';
      if (s.rcfs === 'hold')
        log.push([
          'Receiver failsafe holds last sticks: on radio loss the Pixhawk keeps flying the last command instead of RTL.',
          'warn',
        ]);
      else log.push(['Receiver failsafe set: radio loss → Pixhawk RTL.', 'ok']);
      /* results */
      const frames = wifi && cam,
        pins = frames && hb && !flaky;
      res['Pi power'] =
        pi === 'ok' ? ['stable', 'good'] : pi === 'warn' ? ['brownouts', 'md'] : ['off', 'hi'];
      res['MAVLink'] =
        pi === 'off'
          ? ['—', 'lo']
          : hb
            ? flaky
              ? ['intermittent', 'md']
              : ['heartbeat OK', 'good']
            : ['no heartbeat', 'hi'];
      res['Camera'] = pi === 'off' ? ['—', 'lo'] : cam ? ['OK', 'good'] : ['missing', 'hi'];
      res['Laptop link'] = pi === 'off' ? ['—', 'lo'] : wifi ? ['OK', 'good'] : ['none', 'hi'];
      res['Live video'] = frames ? ['yes', 'good'] : ['no', 'hi'];
      res['GPS pins'] = pins ? ['yes', 'good'] : frames && hb ? ['unreliable', 'md'] : ['no', 'hi'];
      $('hwRes').innerHTML = Object.entries(res)
        .map(([k, [v, c]]) => `<div><b>${k}</b><span class="${c}">${v}</span></div>`)
        .join('');
      const L = $('hwLog');
      L.innerHTML = '';
      log.forEach(([m, c], i) => {
        const d = document.createElement('div');
        d.className = c === 'ok' ? 'good' : c === 'warn' ? 'md' : 'hi';
        d.style.whiteSpace = 'normal';
        d.style.fontWeight = '400';
        d.textContent = `[${(i * 0.7 + 0.4).toFixed(1)}s] ${m}`;
        if (boot) {
          d.style.opacity = 0;
          setTimeout(() => (d.style.opacity = 1), i * 180);
        }
        L.appendChild(d);
      });
      draw();
    };
    form.addEventListener('change', () => evaluate(false));
    for (const b of document.querySelectorAll('[data-preset]'))
      b.addEventListener('click', () => setPreset(b.dataset.preset));
    $('hwBoot').addEventListener('click', () => evaluate(true));
    setPreset('fresh');
  }
}
