/* global SARSim, SARConsole -- loaded by index.html before this file */
/* Page 1 (index.html): Simulation view + Guide view with one chapter shown at a time.
   Addresses: #sim (default) · #<chapter> · #<chapter>--<section>. */
(() => {
  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s).replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
  const chapters = new Map(
    [...document.querySelectorAll('article.chapter')].map((a) => [a.dataset.ch, a]),
  );
  const prepared = new Set();
  let sim = null;

  /* ---------- simulation (started the first time it is shown) ---------- */
  function startSim() {
    if (sim) return;
    sim = SARSim.create();
    SARConsole.mount($('console'), sim.adapter);
    const speeds = document.querySelectorAll('[data-speed]');
    speeds.forEach((b) =>
      b.addEventListener('click', () => {
        sim.setSpeed(+b.dataset.speed);
        speeds.forEach((x) => x.classList.toggle('on', x === b));
      }),
    );
    const toggle = (btn, onText, offText, fn) =>
      btn.addEventListener('click', () => {
        const on = btn.getAttribute('aria-pressed') !== 'true';
        btn.setAttribute('aria-pressed', on);
        btn.classList.toggle('on', on);
        btn.textContent = on ? onText : offText;
        fn(on);
      });
    toggle($('ai'), 'On', 'Off', (on) => sim.setAI(on));
    $('ai').setAttribute('aria-pressed', 'true');
    toggle($('pause'), 'Resume', 'Pause', (p) => sim.pause(p));
    $('restart').addEventListener('click', sim.restart);
  }

  /* ---------- per-chapter extras, built the first time a chapter is opened ---------- */
  function prepare(art) {
    if (prepared.has(art)) return;
    prepared.add(art);
    const h2s = [...art.querySelectorAll('h2[id]')];
    if (h2s.length >= 3 && !('notoc' in art.dataset)) {
      const toc = document.createElement('nav');
      toc.className = 'toc';
      toc.setAttribute('aria-label', 'In this chapter');
      toc.innerHTML = `<b>In this chapter</b><ol>${h2s.map((h) => `<li><a href="#${h.id}">${esc(h.textContent)}</a></li>`).join('')}</ol>`;
      (art.querySelector('.lede') || art.querySelector('h1'))?.after(toc);
    }
    for (const pre of art.querySelectorAll('pre')) {
      const box = document.createElement('div');
      box.className = 'codebox';
      pre.before(box);
      box.appendChild(pre);
      const b = document.createElement('button');
      b.className = 'copy';
      b.type = 'button';
      b.textContent = 'Copy';
      b.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(pre.innerText);
          b.textContent = 'Copied';
        } catch {
          b.textContent = 'Select + copy';
        }
        setTimeout(() => (b.textContent = 'Copy'), 1500);
      });
      box.appendChild(b);
    }
    for (const t of art.querySelectorAll('table.stack')) {
      const heads = [...t.querySelectorAll('thead th')].map((th) => th.textContent);
      for (const tr of t.querySelectorAll('tbody tr'))
        [...tr.children].forEach((td, i) => (td.dataset.l = heads[i] || ''));
    }
    if (!('nolink' in art.dataset)) linkTerms(art);
  }

  /* ---------- glossary: first mention of each term in a chapter opens a definition ---------- */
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
      a.href = '#terms--' + p.key;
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
    if (e.target === dlg) dlg.close();
    if (e.target.closest('a[href^="#"]')) dlg.close();
  });
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a.t');
    if (!a || !T[a.dataset.t]) return;
    e.preventDefault();
    const t = T[a.dataset.t];
    $('tTitle').textContent = t.t;
    $('tCat').textContent = t.c;
    $('tBody').innerHTML =
      `<p>${esc(t.d)}</p><p><a href="#terms--${esc(a.dataset.t)}">See all terms</a></p>`;
    dlg.showModal();
  });

  /* ---------- router ---------- */
  function route() {
    const h = decodeURIComponent(location.hash.slice(1)) || 'sim';
    const cid = h.split('--')[0];
    const guide = chapters.has(cid);
    $('view-sim').hidden = guide;
    $('view-guide').hidden = !guide;
    document.querySelectorAll('.seg a').forEach((a) => {
      const on = a.dataset.view === (guide ? 'guide' : 'sim');
      a.classList.toggle('on', on);
      a.setAttribute('aria-selected', on);
    });
    document.body.classList.remove('menu');
    if (!guide) {
      document.title = 'SAR Drone · Simulation';
      startSim();
      dispatchEvent(new Event('resize')); // let the map re-measure after being hidden
      return;
    }
    const art = chapters.get(cid);
    for (const [id, a] of chapters) a.hidden = id !== cid;
    prepare(art);
    document.querySelectorAll('.side a.nav').forEach((a) => {
      const on = a.dataset.ch === cid;
      a.classList.toggle('on', on);
      if (on) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    });
    const title = art.querySelector('h1')?.textContent || cid;
    $('chTitle').textContent = title;
    document.title = `${title} · SAR Drone Guide`;
    document.querySelector('.seg a[data-view="guide"]').href = '#' + cid;
    const target = h.includes('--') && document.getElementById(h);
    if (target) setTimeout(() => target.scrollIntoView(), 0);
    else scrollTo(0, 0);
  }
  addEventListener('hashchange', route);

  $('menuBtn').addEventListener('click', () => {
    const open = document.body.classList.toggle('menu');
    $('menuBtn').setAttribute('aria-expanded', open);
  });
  $('navq').addEventListener('input', (e) => {
    const q = e.target.value.toLowerCase();
    for (const a of document.querySelectorAll('.side a.nav'))
      a.style.display = a.textContent.toLowerCase().includes(q) ? '' : 'none';
  });

  // after inline chapter scripts (e.g. the terms list) have run
  if (document.readyState === 'loading')
    addEventListener('DOMContentLoaded', () => setTimeout(route));
  else setTimeout(route);
})();
