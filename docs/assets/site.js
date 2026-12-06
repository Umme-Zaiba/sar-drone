/* Shared behaviour for every page: top tabs (Docs | Simulation | Drone), sidebar index,
   page contents, prev/next, term popups, copy buttons.
   App pages (<body data-app>) get only the top tabs: they are full-width consoles. */
(() => {
  const NAV = [
    ['Start', [['index', 'Home']]],
    [
      '1 · Software guide',
      [
        ['guide-start', 'Start here: the big picture'],
        ['guide-hardware', 'Drone hardware for software people'],
        ['guide-architecture', 'Software architecture'],
        ['guide-connection', 'How the drone connects to the software'],
        ['guide-images', 'How images reach the laptop'],
        ['guide-modes', 'Simulation mode vs drone mode'],
        ['guide-ai', 'Choosing the AI (≤ ₹2,000)'],
        ['guide-next', 'What to do next'],
      ],
    ],
    [
      'Simulators',
      [
        ['sim-hardware', 'Hardware setup simulator'],
        ['sim-geolocation', 'Geolocation simulator'],
      ],
    ],
    [
      '2 · Documentation',
      [
        ['doc-research', 'Research summary'],
        ['doc-review', 'Design review & fixes'],
        ['doc-storage', 'Storage & flight history'],
        ['doc-stack', 'Tech stack'],
        ['doc-safety', 'Safety, failsafes & rules'],
        ['doc-sources', 'Sources'],
      ],
    ],
    ['3 · Command book', [['commands', 'Windows 11 command book']]],
    [
      '4 · The software',
      [
        ['build', 'What is built & how to run it'],
        ['gaps', 'Known gaps & risks'],
      ],
    ],
    ['Reference', [['terms', 'All terms (A–Z)']]],
  ];
  const FLAT = NAV.flatMap(([, items]) => items);
  const page = document.body.dataset.page || 'index';
  const esc = (s) =>
    String(s).replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );

  /* ---- top tabs: the three parts of the site ---- */
  const TABS = [
    ['docs', 'Docs', 'index.html', 'Developer guide, documentation, command book'],
    ['sim', 'Simulation', 'app-sim.html', 'The whole software running in your browser'],
    ['drone', 'Drone', 'app-drone.html', 'Connect the real drone, step by step'],
  ];
  const app = document.body.dataset.app || 'docs';
  const tabs = document.createElement('header');
  tabs.className = 'apptabs';
  tabs.innerHTML = `<a class="brand" href="index.html"><i>S</i><span>SAR Drone</span></a><nav aria-label="Site sections">${TABS.map(
    ([id, label, href, tip]) =>
      `<a href="${href}" title="${esc(tip)}"${id === app ? ' class="on" aria-current="page"' : ''}>${esc(label)}</a>`,
  ).join('')}</nav><a class="gh" href="https://github.com/Umme-Zaiba/sar-drone">GitHub</a>`;
  document.body.prepend(tabs);
  if (document.body.dataset.app) return;

  /* ---- layout shell ---- */
  const main = document.querySelector('main.content');
  const shell = document.createElement('div');
  shell.className = 'shell';
  const side = document.createElement('aside');
  side.className = 'side';
  side.setAttribute('aria-label', 'Site index');
  side.innerHTML = `<a class="brand" href="index.html"><i>S</i>SAR Drone Docs</a>
  <input type="search" id="navq" placeholder="Filter pages…" aria-label="Filter pages">
  ${NAV.map(
    ([g, items]) =>
      `<h4>${esc(g)}</h4>${items
        .map(
          ([id, label]) =>
            `<a class="nav${id === page ? ' on' : ''}" href="${id}.html">${esc(label)}</a>`,
        )
        .join('')}`,
  ).join('')}`;
  const top = document.createElement('div');
  top.className = 'topbar';
  top.innerHTML = `<button type="button" id="menuBtn" aria-label="Open the index">☰ Index</button><b>SAR Drone Docs</b>`;
  document.body.insertBefore(shell, main);
  const right = document.createElement('div');
  right.appendChild(top);
  right.appendChild(main);
  shell.appendChild(side);
  shell.appendChild(right);
  document
    .getElementById('menuBtn')
    .addEventListener('click', () => document.body.classList.toggle('menu'));
  main.addEventListener('click', () => document.body.classList.remove('menu'));
  document.getElementById('navq').addEventListener('input', (e) => {
    const q = e.target.value.toLowerCase();
    for (const a of side.querySelectorAll('a.nav'))
      a.style.display = a.textContent.toLowerCase().includes(q) ? '' : 'none';
  });

  /* ---- breadcrumb + contents (index of this page) ---- */
  const group = NAV.find(([, items]) => items.some(([id]) => id === page));
  const h1 = main.querySelector('h1');
  if (h1 && group && page !== 'index') {
    const c = document.createElement('div');
    c.className = 'crumb';
    c.textContent = group[0];
    h1.before(c);
  }
  const h2s = [...main.querySelectorAll('h2')];
  h2s.forEach((h, i) => {
    if (!h.id)
      h.id =
        's' +
        (i + 1) +
        '-' +
        h.textContent
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .slice(0, 40);
  });
  if (h2s.length >= 3 && !main.dataset.notoc) {
    const toc = document.createElement('nav');
    toc.className = 'toc';
    toc.setAttribute('aria-label', 'On this page');
    toc.innerHTML = `<b>On this page</b><ol>${h2s.map((h) => `<li><a href="#${h.id}">${esc(h.textContent)}</a></li>`).join('')}</ol>`;
    const after = main.querySelector('.lede') || h1;
    (after || main.firstChild).after(toc);
  }

  /* ---- previous / next ---- */
  const idx = FLAT.findIndex(([id]) => id === page);
  if (idx >= 0) {
    const pg = document.createElement('nav');
    pg.className = 'pager';
    const prev = FLAT[idx - 1],
      next = FLAT[idx + 1];
    pg.innerHTML =
      (prev
        ? `<a href="${prev[0]}.html"><small>Previous</small>${esc(prev[1])}</a>`
        : '<span></span>') +
      (next
        ? `<a href="${next[0]}.html" style="text-align:right"><small>Next</small>${esc(next[1])}</a>`
        : '');
    main.appendChild(pg);
  }

  /* ---- term popups ---- */
  const T = window.TERMS || {};
  const dlg = document.createElement('dialog');
  dlg.className = 'term';
  dlg.innerHTML =
    '<div class="hd"><b id="tTitle"></b><button type="button" id="tClose">Close</button></div><div class="cat" id="tCat"></div><div class="bd" id="tBody"></div>';
  document.body.appendChild(dlg);
  document.getElementById('tClose').addEventListener('click', () => dlg.close());
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg) dlg.close();
  });
  const openTerm = (key) => {
    const t = T[key];
    if (!t) return;
    document.getElementById('tTitle').textContent = t.t;
    document.getElementById('tCat').textContent = t.c;
    document.getElementById('tBody').innerHTML =
      `<p>${esc(t.d)}</p><p><a href="terms.html#${key}">See all terms</a></p>`;
    dlg.showModal();
  };
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a.t');
    if (!a) return;
    e.preventDefault();
    openTerm(a.dataset.t);
  });
  /* auto-link the first mention of each term on the page */
  if (!main.dataset.nolink) {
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
    const done = new Set([...main.querySelectorAll('a.t')].map((a) => a.dataset.t));
    const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT, {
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
      let text = node.nodeValue,
        found = null;
      for (const p of pats) {
        if (done.has(p.key)) continue;
        const m = p.re.exec(text);
        if (m && (!found || m.index < found.m.index)) found = { p, m };
      }
      if (!found) continue;
      const { p, m } = found,
        start = m.index + m[1].length,
        end = start + m[2].length;
      const a = document.createElement('a');
      a.className = 't';
      a.href = '#';
      a.dataset.t = p.key;
      a.textContent = text.slice(start, end);
      const after = document.createTextNode(text.slice(end));
      node.nodeValue = text.slice(0, start);
      node.after(a, after);
      done.add(p.key);
      nodes.splice(nodes.indexOf(node) + 1, 0, after);
    }
  }

  /* ---- copy buttons ---- */
  for (const pre of main.querySelectorAll('pre')) {
    const box = document.createElement('div');
    box.className = 'codebox';
    pre.parentNode.insertBefore(box, pre);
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

  /* ---- phone tables: label cells ---- */
  for (const t of main.querySelectorAll('table.stack')) {
    const heads = [...t.querySelectorAll('thead th')].map((th) => th.textContent);
    for (const tr of t.querySelectorAll('tbody tr'))
      [...tr.children].forEach((td, i) => (td.dataset.l = heads[i] || ''));
  }

  /* ---- footer ---- */
  const f = document.createElement('footer');
  f.className = 'foot';
  f.textContent =
    'SAR drone software documentation · source in the sar-drone GitHub repository · dotted words open a definition.';
  main.appendChild(f);
})();
