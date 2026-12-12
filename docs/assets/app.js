/* global SARSim, SARConsole, SARAnalysis -- loaded by index.html before this file */
/* SAR Drone site shell: router, data sources (practice flight + live drone), alerts bell,
   settings and theme. Addresses: #/home · #/docs[/chapter[/section]] · #/sim · #/live ·
   #/analysis. Old addresses (#sim, #chapter--section) still work. */
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s ?? '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );

  /* ---------------- settings ---------------- */
  const VIEWS = [
    ['home', 'Home'],
    ['docs', 'Documentation'],
    ['sim', 'Simulation'],
    ['live', 'Live drone'],
    ['analysis', 'Analysis'],
  ];
  const DEFAULTS = {
    theme: 'system',
    menus: { home: true, docs: true, sim: true, live: true, analysis: true },
    coordFormat: 'both',
    gpsAccuracyM: 2.5,
    highThreshold: 0.8,
    mediumThreshold: 0.6,
    liveUrl: 'http://127.0.0.1:8000',
    autoConnect: false,
    simAutostart: false,
    simSpeed: 4,
    bellSystem: true,
  };
  const read = (k, d) => {
    try {
      const v = localStorage.getItem(k);
      return v == null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  };
  const write = (k, v) => {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch {
      /* private mode: settings last for this visit only */
    }
  };
  const stored = read('sar.settings', {});
  const settings = {
    ...DEFAULTS,
    ...stored,
    menus: { ...DEFAULTS.menus, ...(stored.menus || {}) },
  };
  const save = () => {
    write('sar.settings', settings);
    emit('settings');
    dispatchEvent(new Event('sar:settings')); // the consoles re-read sar.notify / sound / size
  };

  /* ---------------- events between parts of the page ---------------- */
  const listeners = {};
  const on = (type, fn) => {
    (listeners[type] ||= new Set()).add(fn);
    return () => listeners[type].delete(fn);
  };
  function emit(type, detail) {
    for (const fn of listeners[type] || []) {
      try {
        fn(detail);
      } catch (e) {
        console.error(e);
      }
    }
  }

  /* ---------------- theme ---------------- */
  const media = matchMedia('(prefers-color-scheme: dark)');
  const applyTheme = () => {
    const t = settings.theme === 'system' ? (media.matches ? 'dark' : 'light') : settings.theme;
    document.documentElement.dataset.theme = t;
    $('themeBtn').setAttribute(
      'aria-label',
      t === 'dark' ? 'Switch to light mode' : 'Switch to dark mode',
    );
    dispatchEvent(new Event('sar:theme'));
  };
  media.addEventListener('change', () => settings.theme === 'system' && applyTheme());
  $('themeBtn').addEventListener('click', () => {
    settings.theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme();
    save();
    renderSettings();
  });

  /* ---------------- data sources ---------------- */
  const blankSource = (id, label) => ({
    id,
    label,
    connected: false,
    state: null,
    analytics: null,
    snapshots: [],
    events: [],
    img: () => '',
    setStatus: null,
    updatedAt: 0,
  });
  const sources = {
    sim: blankSource('sim', 'Practice flight'),
    live: blankSource('live', 'Live drone'),
  };
  /** Wrap a console adapter so every poll also lands in sources[id]. */
  function track(id, adapter) {
    const src = sources[id];
    src.img = (p) => adapter.img(p);
    src.setStatus = adapter.setStatus ? (i, s) => adapter.setStatus(i, s) : null;
    const poll = adapter.poll.bind(adapter);
    adapter.poll = async () => {
      const r = await poll();
      src.connected = true;
      src.state = r.state;
      if (r.analytics) src.analytics = r.analytics;
      if (r.snapshots) src.snapshots = r.snapshots;
      if (r.events?.length) {
        src.events.push(...r.events);
        if (src.events.length > 3000) src.events.splice(0, src.events.length - 3000);
      }
      src.updatedAt = Date.now();
      ingest(id, r);
      emit('data', id);
      return r;
    };
    return adapter;
  }

  /* ---------------- alerts bell ---------------- */
  const SYSTEM = /link|connection|battery|gps|camera|edge|telemetry/i;
  let alerts = [];
  const seenInc = { sim: new Set(), live: new Set() };
  function ingest(id, r) {
    const src = sources[id];
    for (const i of r.state?.incidents || []) {
      const key = i.id;
      if (seenInc[id].has(key)) {
        const a = alerts.find((x) => x.source === id && x.inc === key);
        if (a) a.verified = i.verified;
        continue;
      }
      seenInc[id].add(key);
      if (i.verified === 0) continue; // the AI double-check said "no person": no alert
      alerts.unshift({
        key: `${id}-inc-${key}`,
        source: id,
        kind: 'person',
        inc: key,
        title: `Possible person #${key}`,
        text: `${src.label} · ${Math.round((i.best_confidence ?? i.confidence ?? 0) * 100)}% detector score · ${(+i.lat).toFixed(6)}, ${(+i.lon).toFixed(6)}`,
        t: Date.now(),
        read: false,
        verified: i.verified,
      });
    }
    if (settings.bellSystem)
      for (const e of r.events || []) {
        if (!(e.level === 'error' || (e.level === 'warn' && SYSTEM.test(`${e.source} ${e.event}`))))
          continue;
        if (
          alerts.some(
            (a) =>
              a.kind === 'system' &&
              a.source === id &&
              a.text === e.event &&
              Date.now() - a.t < 60000,
          )
        )
          continue;
        alerts.unshift({
          key: `${id}-ev-${e.seq}`,
          source: id,
          kind: 'system',
          title: e.level === 'error' ? 'Problem' : 'Warning',
          text: e.event,
          detail: src.label,
          t: Date.now(),
          read: false,
        });
      }
    if (alerts.length > 100) alerts.length = 100;
    renderBell();
  }
  function renderBell() {
    const unread = alerts.filter((a) => !a.read).length;
    $('bellCount').hidden = !unread;
    $('bellCount').textContent = unread > 99 ? '99+' : unread;
    $('bellBtn').setAttribute('aria-label', unread ? `Alerts, ${unread} unread` : 'Alerts');
    $('bellBtn').classList.toggle('ring', unread > 0);
    if ($('bellPanel').hidden) return;
    $('bellList').innerHTML = alerts.length
      ? alerts
          .map(
            (
              a,
            ) => `<button type="button" class="alertrow ${a.kind}${a.read ? '' : ' unread'}" data-key="${esc(a.key)}">
              <i class="ico" aria-hidden="true">${a.kind === 'person' ? '●' : '!'}</i>
              <span><b>${esc(a.title)}</b>${a.verified === 1 ? ' <em class="tag">AI: person</em>' : ''}<small>${esc(a.text)}</small><small class="when">${esc(a.detail || '')} ${ago(a.t)}</small></span>
            </button>`,
          )
          .join('')
      : '<p class="empty">No alerts yet. When the drone spots a possible person, it shows up here.</p>';
    $('bellAll').hidden = !settings.menus.analysis;
  }
  const ago = (t) => {
    const s = Math.round((Date.now() - t) / 1000);
    return s < 60
      ? 'just now'
      : s < 3600
        ? `${Math.round(s / 60)} min ago`
        : `${Math.round(s / 3600)} h ago`;
  };
  function closeMenus(except) {
    if (except !== 'bell') {
      $('bellPanel').hidden = true;
      $('bellBtn').setAttribute('aria-expanded', 'false');
    }
    if (except !== 'nav') {
      document.body.classList.remove('navopen');
      $('navToggle').setAttribute('aria-expanded', 'false');
    }
  }
  $('bellBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const open = $('bellPanel').hidden;
    closeMenus('bell');
    $('bellPanel').hidden = !open;
    $('bellBtn').setAttribute('aria-expanded', open);
    renderBell();
  });
  $('bellRead').addEventListener('click', () => {
    alerts.forEach((a) => (a.read = true));
    renderBell();
  });
  $('bellList').addEventListener('click', (e) => {
    const row = e.target.closest('.alertrow');
    if (!row) return;
    const a = alerts.find((x) => x.key === row.dataset.key);
    if (!a) return;
    a.read = true;
    closeMenus();
    if (a.kind === 'person' && settings.menus.analysis) {
      ctx.focusPerson = { source: a.source, id: a.inc };
      go('#/analysis');
      analysis?.refresh();
    } else go(a.source === 'live' ? '#/live' : '#/sim');
    renderBell();
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.bellwrap') && !e.target.closest('#navToggle')) closeMenus();
  });
  addEventListener('keydown', (e) => e.key === 'Escape' && closeMenus());
  setInterval(() => !$('bellPanel').hidden && renderBell(), 30000);

  /* ---------------- simulation ---------------- */
  let sim = null;
  function startSim() {
    if (sim) return;
    sim = SARSim.create();
    sim.setSpeed(settings.simSpeed);
    document
      .querySelectorAll('[data-speed]')
      .forEach((x) => x.classList.toggle('on', +x.dataset.speed === settings.simSpeed));
    SARConsole.mount($('simConsole'), track('sim', sim.adapter));
    $('hSim').textContent = 'Running';
  }
  document.querySelectorAll('[data-speed]').forEach((b) =>
    b.addEventListener('click', () => {
      startSim();
      settings.simSpeed = +b.dataset.speed;
      sim.setSpeed(settings.simSpeed);
      document.querySelectorAll('[data-speed]').forEach((x) => x.classList.toggle('on', x === b));
      save();
    }),
  );
  const toggle = (btn, onText, offText, fn) =>
    btn.addEventListener('click', () => {
      startSim();
      const v = btn.getAttribute('aria-pressed') !== 'true';
      btn.setAttribute('aria-pressed', v);
      btn.classList.toggle('on', v);
      btn.textContent = v ? onText : offText;
      fn(v);
    });
  toggle($('ai'), 'On', 'Off', (v) => sim.setAI(v));
  toggle($('pause'), 'Resume', 'Pause', (p) => {
    sim.pause(p);
    $('hSim').textContent = p ? 'Paused' : 'Running';
  });
  $('restart').addEventListener('click', () => {
    startSim();
    sim.restart();
    Object.assign(sources.sim, { state: null, analytics: null, snapshots: [], events: [] });
    seenInc.sim.clear();
    alerts = alerts.filter((a) => a.source !== 'sim');
    renderBell();
    emit('data', 'sim');
  });

  /* ---------------- live drone ---------------- */
  let live = null,
    failures = 0;
  const liveMsg = (cls, html) => {
    $('liveMsg').className = 'connmsg ' + cls;
    $('liveMsg').innerHTML = html;
  };
  function setChip() {
    const c = sources.live.connected;
    $('liveChip').classList.toggle('on', c);
    $('liveChip').querySelector('span').textContent = c ? 'Drone connected' : 'Not connected';
    $('hLive').textContent = c ? 'Connected' : live ? 'Connecting…' : 'Not connected';
  }
  function stopLive() {
    live?.stop();
    live = null;
    $('liveConsole').replaceChildren();
    $('liveConsole').className = '';
    $('liveGo').hidden = false;
    $('liveStop').hidden = true;
    sources.live.connected = false;
    setChip();
    emit('data', 'live');
  }
  function connectLive() {
    stopLive();
    const base = $('liveUrl').value.trim().replace(/\/$/, '');
    settings.liveUrl = base;
    save();
    $('liveOpen').href = base;
    failures = 0;
    liveMsg('idle', `Connecting to ${esc(base)} …`);
    const a = SARConsole.groundAdapter(base, {
      title: 'Live flight',
      readOnly: true,
      onStatus(err) {
        if (!err) {
          if (failures !== -1)
            liveMsg(
              'ok',
              'Connected to the ground station. If the camera picture stays blank, open it on the laptop: browsers block the drone video inside this page.',
            );
          failures = -1;
          setChip();
          return;
        }
        if (failures === -1) failures = 0;
        sources.live.connected = false;
        setChip();
        if (++failures === 3)
          liveMsg(
            'bad',
            `Cannot reach the ground station at <b>${esc(base)}</b>. Check that <code>python sar.py drone</code> is running on this laptop, and that you chose <b>Allow</b> when Chrome asked about your local network. You can always <a href="${esc(base)}" target="_blank" rel="noopener">open it on the laptop</a>.`,
          );
      },
    });
    live = SARConsole.mount($('liveConsole'), track('live', a));
    $('liveGo').hidden = true;
    $('liveStop').hidden = false;
    setChip();
  }
  $('liveUrl').value = settings.liveUrl;
  $('liveOpen').href = settings.liveUrl;
  $('liveGo').addEventListener('click', connectLive);
  $('liveStop').addEventListener('click', () => {
    stopLive();
    liveMsg('idle', 'Disconnected.');
  });
  $('liveChip').addEventListener('click', () => go('#/live'));

  /* live setup checklist: ticks are remembered in this browser */
  (() => {
    const KEY = 'sar-setup-v2';
    const saved = read(KEY, {});
    const items = [...document.querySelectorAll('details.step[data-k]')];
    if (!items.length) return;
    const refresh = () => {
      const n = items.filter((d) => d.querySelector('input').checked).length;
      $('prog').textContent = `${n} of ${items.length} done`;
      items.forEach((d) => d.classList.toggle('done', d.querySelector('input').checked));
    };
    items.forEach((d) => {
      const box = d.querySelector('input');
      box.checked = !!saved[d.dataset.k];
      box.addEventListener('click', (e) => e.stopPropagation());
      box.addEventListener('change', () => {
        saved[d.dataset.k] = box.checked;
        write(KEY, saved);
        refresh();
      });
    });
    refresh();
    const first = items.find((d) => !d.querySelector('input').checked);
    if (first) first.open = true;
    $('expand')?.addEventListener('click', () => {
      const all = [...document.querySelectorAll('#view-live details.step')];
      const open = !all.every((d) => d.open);
      all.forEach((d) => (d.open = open));
      $('expand').textContent = open ? 'Close all' : 'Open all';
    });
  })();

  /* copy buttons: setup commands and every <pre> in the docs */
  function addCopy(pre, holder) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'copy';
    b.textContent = 'Copy';
    b.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(pre.innerText.replace(/\n$/, ''));
        b.textContent = 'Copied';
      } catch {
        b.textContent = 'Select + copy';
      }
      setTimeout(() => (b.textContent = 'Copy'), 1500);
    });
    holder.appendChild(b);
  }
  document
    .querySelectorAll('#view-live .cmd pre')
    .forEach((pre) => addCopy(pre, pre.parentElement));

  /* ---------------- documentation ---------------- */
  const chapters = new Map(
    [...document.querySelectorAll('article.chapter')].map((a) => [a.dataset.ch, a]),
  );
  const prepared = new Set();
  const docHref = (id) => {
    const i = id.indexOf('--');
    return i < 0 ? `#/docs/${id}` : `#/docs/${id.slice(0, i)}/${id.slice(i + 2)}`;
  };
  function prepare(art) {
    if (prepared.has(art)) return;
    prepared.add(art);
    const h2s = [...art.querySelectorAll('h2[id]')];
    if (h2s.length >= 3 && !('notoc' in art.dataset)) {
      const toc = document.createElement('nav');
      toc.className = 'toc';
      toc.setAttribute('aria-label', 'In this chapter');
      toc.innerHTML = `<b>In this chapter</b><ol>${h2s.map((h) => `<li><a href="${docHref(h.id)}">${esc(h.textContent)}</a></li>`).join('')}</ol>`;
      (art.querySelector('.lede') || art.querySelector('h1'))?.after(toc);
    }
    for (const pre of art.querySelectorAll('pre')) {
      const box = document.createElement('div');
      box.className = 'codebox';
      pre.before(box);
      box.appendChild(pre);
      addCopy(pre, box);
    }
    for (const t of art.querySelectorAll('table.stack')) {
      const heads = [...t.querySelectorAll('thead th')].map((th) => th.textContent);
      for (const tr of t.querySelectorAll('tbody tr'))
        [...tr.children].forEach((td, i) => (td.dataset.l = heads[i] || ''));
    }
    // links written by chapter scripts at run time (e.g. the terms list) use the old #a--b form
    for (const a of art.querySelectorAll('a[href^="#"]:not([href^="#/"])'))
      a.setAttribute('href', docHref(a.getAttribute('href').slice(1)));
    if (!('nolink' in art.dataset)) linkTerms(art);
  }

  /* glossary: the first mention of each term in a chapter opens a short definition */
  const T = window.TERMS || {};
  const pats = [];
  for (const [key, t] of Object.entries(T))
    for (const a of t.a || []) {
      const cs = a.length < 6 || /[A-Z]{2}/.test(a);
      pats.push({
        key,
        a,
        re: new RegExp(
          '(^|[^A-Za-z0-9])(' + a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')(?![A-Za-z0-9])',
          cs ? '' : 'i',
        ),
      });
    }
  pats.sort((x, y) => y.a.length - x.a.length);
  function linkTerms(root) {
    const done = new Set([...root.querySelectorAll('a.t')].map((a) => a.dataset.t));
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) =>
        n.parentElement.closest(
          'a,code,pre,h1,h2,h3,button,script,style,.toc,.pager,.crumb,.nolink,svg,canvas,select,label,output,.readout,.log,th',
        )
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT,
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
      const text = node.nodeValue;
      let found = null;
      for (const p of pats) {
        if (done.has(p.key)) continue;
        const m = p.re.exec(text);
        if (m && (!found || m.index < found.m.index)) found = { p, m };
      }
      if (!found) continue;
      const { p, m } = found;
      const start = m.index + m[1].length,
        end = start + m[2].length;
      const a = document.createElement('a');
      a.className = 't';
      a.href = `#/docs/terms/${p.key}`;
      a.dataset.t = p.key;
      a.textContent = text.slice(start, end);
      const after = document.createTextNode(text.slice(end));
      node.nodeValue = text.slice(0, start);
      node.after(a, after);
      done.add(p.key);
      nodes.splice(nodes.indexOf(node) + 1, 0, after);
    }
  }
  const dlg = document.createElement('dialog');
  dlg.className = 'term';
  dlg.innerHTML =
    '<div class="hd"><b id="tTitle"></b><button type="button" id="tClose">Close</button></div><div class="cat" id="tCat"></div><div class="bd" id="tBody"></div>';
  document.body.appendChild(dlg);
  $('tClose').addEventListener('click', () => dlg.close());
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg || e.target.closest('a[href^="#"]')) dlg.close();
  });
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a.t');
    if (!a || !T[a.dataset.t]) return;
    e.preventDefault();
    const t = T[a.dataset.t];
    $('tTitle').textContent = t.t;
    $('tCat').textContent = t.c;
    $('tBody').innerHTML =
      `<p>${esc(t.d)}</p><p><a href="#/docs/terms/${esc(a.dataset.t)}">See all terms</a></p>`;
    dlg.showModal();
  });
  $('menuBtn').addEventListener('click', () => {
    const open = document.body.classList.toggle('menu');
    $('menuBtn').setAttribute('aria-expanded', open);
  });
  $('navq').addEventListener('input', (e) => {
    const q = e.target.value.toLowerCase();
    for (const a of document.querySelectorAll('.side a.nav'))
      a.style.display = a.textContent.toLowerCase().includes(q) ? '' : 'none';
  });
  let lastChapter = 'overview';
  function showChapter(cid, frag) {
    if (!chapters.has(cid)) cid = 'overview';
    lastChapter = cid;
    const art = chapters.get(cid);
    for (const [id, a] of chapters) a.hidden = id !== cid;
    prepare(art);
    document.querySelectorAll('.side a.nav').forEach((a) => {
      const sel = a.dataset.ch === cid;
      a.classList.toggle('on', sel);
      if (sel) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    });
    const title = art.querySelector('h1')?.textContent || cid;
    $('chTitle').textContent = title;
    document.title = `${title} · SAR Drone`;
    const target = frag && document.getElementById(`${cid}--${frag}`);
    if (target) setTimeout(() => target.scrollIntoView(), 0);
    else scrollTo(0, 0);
  }

  /* ---------------- analysis ---------------- */
  let analysis = null;
  const ctx = {
    sources,
    settings,
    on,
    focusPerson: null,
    activeSource: () => (sources.live.connected ? 'live' : 'sim'),
    startSim,
  };
  window.SARApp = ctx;
  function startAnalysis() {
    if (analysis || !window.SARAnalysis) return;
    if (!sources.live.connected) startSim();
    analysis = SARAnalysis.mount($('analysisRoot'), ctx);
  }

  /* home summary */
  on('data', () => {
    let found = 0,
      action = 0;
    for (const s of Object.values(sources))
      for (const i of s.state?.incidents || []) {
        if (i.verified === 0 || i.status === 'dismissed') continue;
        found++;
        if (i.status === 'new') action++;
      }
    $('hFound').textContent = found;
    $('hAction').textContent = action;
    if (sources.live.connected !== $('liveChip').classList.contains('on')) setChip();
  });

  /* ---------------- router ---------------- */
  const go = (h) => {
    if (location.hash === h) route();
    else location.hash = h;
  };
  function parse() {
    let h = decodeURIComponent(location.hash.slice(1));
    if (!h) return ['home'];
    if (h.startsWith('/')) return h.slice(1).split('/');
    // old addresses: #sim, #<chapter>, #<chapter>--<section>
    if (h === 'sim') return ['sim'];
    const [c, ...rest] = h.split('--');
    if (c === 'home') return ['docs', 'overview'];
    return chapters.has(c) ? ['docs', c, rest.join('--')] : ['home'];
  }
  function route() {
    let [view, a, b] = parse();
    if (!VIEWS.some(([v]) => v === view)) view = 'home';
    if (!settings.menus[view]) view = VIEWS.find(([v]) => settings.menus[v])?.[0] || 'home';
    for (const [v] of VIEWS) $('view-' + v).hidden = v !== view;
    document.querySelectorAll('.mainnav a').forEach((x) => {
      const sel = x.dataset.route === view;
      x.classList.toggle('on', sel);
      if (sel) x.setAttribute('aria-current', 'page');
      else x.removeAttribute('aria-current');
    });
    document.body.dataset.view = view;
    document.body.classList.remove('menu');
    closeMenus();
    const name = VIEWS.find(([v]) => v === view)[1];
    if (view === 'docs') return showChapter(a || lastChapter, b);
    document.title = view === 'home' ? 'SAR Drone · Search & rescue' : `${name} · SAR Drone`;
    if (view === 'sim') startSim();
    if (view === 'analysis') {
      startAnalysis();
      analysis?.refresh();
    }
    scrollTo(0, 0);
    dispatchEvent(new Event('resize')); // maps re-measure after being hidden
  }
  addEventListener('hashchange', route);

  /* ---------------- settings sheet ---------------- */
  const sw = (id, label, checked, hint = '') =>
    `<label class="sw"><input type="checkbox" id="${id}"${checked ? ' checked' : ''}><span class="track" aria-hidden="true"></span><span><b>${label}</b>${hint ? `<small>${hint}</small>` : ''}</span></label>`;
  const radios = (name, opts, cur) =>
    `<div class="segset" role="radiogroup">${opts.map(([v, l]) => `<label><input type="radio" name="${name}" value="${v}"${String(cur) === String(v) ? ' checked' : ''}><span>${l}</span></label>`).join('')}</div>`;
  function renderSettings() {
    const size = read('sar.size', 16);
    $('settingsBody').innerHTML = `
      <section><h3>Appearance</h3>
        <div class="field"><span>Theme</span>${radios(
          'theme',
          [
            ['system', 'System'],
            ['light', 'Light'],
            ['dark', 'Dark'],
          ],
          settings.theme,
        )}</div>
        <div class="field"><span>Text size</span>${radios(
          'size',
          [
            [16, 'A'],
            [18, 'A+'],
            [20, 'A++'],
          ],
          size,
        )}</div>
      </section>
      <section><h3>Menus</h3><p class="hint">Turn off sections you don't need. They disappear from the top bar.</p>
        ${VIEWS.map(([v, l]) => sw('m-' + v, l, settings.menus[v])).join('')}
      </section>
      <section><h3>Alerts</h3>
        ${sw('s-notify', 'Browser notifications', read('sar.notify', false), 'Shows a system notification when a possible person is found. Your browser will ask first.')}
        ${sw('s-sound', 'Sound', read('sar.sound', false), 'A short beep with each new alert.')}
        ${sw('s-toasts', 'Pop-up cards', read('sar.toasts', true), 'The cards that slide in at the top right.')}
        ${sw('s-system', 'Drone problems in the bell', settings.bellSystem, 'Link lost, low battery, weak GPS, camera stopped.')}
      </section>
      <section><h3>Analysis</h3>
        <div class="field"><span>Coordinates</span>${radios(
          'coord',
          [
            ['both', 'Both'],
            ['decimal', 'Decimal'],
            ['dms', 'Deg-min-sec'],
          ],
          settings.coordFormat,
        )}</div>
        <label class="field"><span>GPS accuracy (m)<small>Used for the error circle. 2.5 m is u-blox's figure for the NEO-7 (CEP: half of fixes within it, open sky).</small></span><input type="number" id="s-gps" min="0.5" max="50" step="0.5" value="${settings.gpsAccuracyM}"></label>
        <label class="field"><span>"High" from (%)</span><input type="number" id="s-high" min="50" max="99" step="1" value="${Math.round(settings.highThreshold * 100)}"></label>
        <label class="field"><span>"Medium" from (%)</span><input type="number" id="s-med" min="10" max="95" step="1" value="${Math.round(settings.mediumThreshold * 100)}"></label>
      </section>
      <section><h3>Connections</h3>
        <label class="field"><span>Ground station address</span><input type="url" id="s-url" value="${esc(settings.liveUrl)}" spellcheck="false"></label>
        ${sw('s-auto', 'Connect to the live drone when the page opens', settings.autoConnect)}
        ${sw('s-simauto', 'Start the practice flight when the page opens', settings.simAutostart)}
      </section>
      <section><h3>Data in this browser</h3>
        <p class="hint">Settings and setup ticks are stored only in this browser. Nothing is sent anywhere.</p>
        <button type="button" id="s-reset" class="btn">Reset all settings</button>
      </section>`;
  }
  $('settingsBtn').addEventListener('click', () => {
    closeMenus();
    renderSettings();
    $('settings').showModal();
  });
  $('settings').addEventListener(
    'click',
    (e) => e.target === $('settings') && $('settings').close(),
  );
  $('settingsBody').addEventListener('change', async (e) => {
    const t = e.target;
    if (t.name === 'theme') {
      settings.theme = t.value;
      applyTheme();
    } else if (t.name === 'size') write('sar.size', +t.value);
    else if (t.name === 'coord') settings.coordFormat = t.value;
    else if (t.id.startsWith('m-')) {
      settings.menus[t.id.slice(2)] = t.checked;
      if (!Object.values(settings.menus).some(Boolean)) {
        settings.menus.home = true;
        renderSettings();
      }
      applyMenus();
    } else if (t.id === 's-notify') {
      let v = t.checked;
      if (v && 'Notification' in window && Notification.permission !== 'granted')
        v = (await Notification.requestPermission()) === 'granted';
      if (!v) t.checked = false;
      write('sar.notify', v);
    } else if (t.id === 's-sound') write('sar.sound', t.checked);
    else if (t.id === 's-toasts') write('sar.toasts', t.checked);
    else if (t.id === 's-system') settings.bellSystem = t.checked;
    else if (t.id === 's-gps') settings.gpsAccuracyM = Math.min(50, Math.max(0.5, +t.value || 2.5));
    else if (t.id === 's-high')
      settings.highThreshold = Math.min(0.99, Math.max(0.5, +t.value / 100));
    else if (t.id === 's-med')
      settings.mediumThreshold = Math.min(
        settings.highThreshold - 0.01,
        Math.max(0.1, +t.value / 100),
      );
    else if (t.id === 's-url') {
      settings.liveUrl = t.value.trim().replace(/\/$/, '') || DEFAULTS.liveUrl;
      $('liveUrl').value = settings.liveUrl;
      $('liveOpen').href = settings.liveUrl;
    } else if (t.id === 's-auto') settings.autoConnect = t.checked;
    else if (t.id === 's-simauto') settings.simAutostart = t.checked;
    save();
  });
  $('settingsBody').addEventListener('click', (e) => {
    if (e.target.id !== 's-reset') return;
    for (const k of ['sar.settings', 'sar.size', 'sar.notify', 'sar.sound', 'sar.toasts'])
      localStorage.removeItem(k);
    Object.assign(settings, structuredClone(DEFAULTS));
    applyTheme();
    applyMenus();
    save();
    renderSettings();
  });
  function applyMenus() {
    document
      .querySelectorAll('.mainnav a')
      .forEach((a) => (a.hidden = !settings.menus[a.dataset.route]));
    document
      .querySelectorAll('[data-needs]')
      .forEach((el) => (el.hidden = !settings.menus[el.dataset.needs]));
    route();
  }

  /* mobile nav */
  $('navToggle').addEventListener('click', (e) => {
    e.stopPropagation();
    const open = !document.body.classList.contains('navopen');
    closeMenus('nav');
    document.body.classList.toggle('navopen', open);
    $('navToggle').setAttribute('aria-expanded', open);
  });

  /* ---------------- start ---------------- */
  applyTheme();
  renderBell();
  const boot = () => {
    applyMenus(); // also routes
    if (settings.simAutostart) startSim();
    if (settings.autoConnect) connectLive();
  };
  // after inline chapter scripts (e.g. the terms list) have run
  if (document.readyState === 'loading')
    addEventListener('DOMContentLoaded', () => setTimeout(boot));
  else setTimeout(boot);
})();
