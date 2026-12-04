/* Shared by every page: header, footer, account links, and small helpers */
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const api = async (u, o) => {
    try {
      const r = await fetch(u, o);
      return await r.json();
    } catch {
      return { error: 'Could not reach the server. Check your connection and try again.' };
    }
  };

  /* A cover made from the title: same title always gets the same colours */
  const hue = s => { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };
  const cover = (title, type, size = '', img = '') =>
    `<div class="cover t-${esc(type)} ${size}" style="--h:${hue(title)}" aria-hidden="true">
       <span class="cover-type">${esc(type)}</span><span class="cover-title">${esc(title)}</span>
       ${img ? `<img class="cover-img" src="${esc(img)}.jpg" data-base="${esc(img)}" data-i="0" alt="" loading="lazy" onerror="MG.nextImg(this)">` : ''}</div>`;

  /* Real pictures are optional. Try jpg, png, webp, jpeg; if none exist, the generated cover shows. */
  const EXT = ['jpg', 'png', 'webp', 'jpeg'];
  const nextImg = el => {
    const i = Number(el.dataset.i) + 1;
    if (i >= EXT.length) { el.remove(); return; }
    el.dataset.i = i;
    el.src = el.dataset.base + '.' + EXT[i];
  };
  const seriesImg = id => '/images/series/' + id;
  const mediaImg = id => '/images/media/' + id;

  /* Rating badge: green 7 and up, orange 5 to 6.9, red below 5 */
  const score = (v, big) => {
    const n = Number(v);
    const size = big ? ' big' : '';
    if (v == null || !isFinite(n) || n <= 0) return `<span class="score s-none${size}" title="Not rated yet">Not rated</span>`;
    const c = n >= 7 ? 's-high' : n >= 5 ? 's-mid' : 's-low';
    return `<span class="score ${c}${size}" title="${n.toFixed(1)} out of 10">${n.toFixed(1)}</span>`;
  };
  const meter = v => {
    const n = Number(v);
    if (!isFinite(n) || n <= 0) return '';
    const c = n >= 7 ? '' : n >= 5 ? ' s-mid' : ' s-low';
    return `<div class="bar-meter${c}" role="img" aria-label="${n.toFixed(1)} out of 10"><span style="width:${n * 10}%"></span></div>`;
  };
  const plural = (n, w) => `${n} ${w}${n == 1 ? '' : 's'}`;

  const tile = r => `
    <a class="tile t-${esc(r.media_type)}" href="/media.html?id=${r.media_id}">
      <span class="tile-art">${cover(r.title, r.media_type, '', mediaImg(r.media_id))}<span>${score(r.avg_rating)}</span></span>
      <span class="tile-title">${esc(r.title)}</span>
      <span class="mute">${esc(r.media_type)}${r.year ? ', ' + esc(r.year) : ''}</span>
    </a>`;

  /* Watch orders with tabs. Call after the markup is in place. */
  function mountOrders(el, orders, hereId, heading) {
    if (!orders.length) { el.innerHTML = ''; return; }
    let tab = 0;
    const draw = () => {
      const o = orders[tab];
      el.innerHTML = `<h2>${esc(heading)}</h2>
        ${orders.length > 1 ? `<div class="tabs">${orders.map((x, i) =>
          `<button type="button" data-t="${i}" aria-pressed="${i === tab}">${esc(x.order_name)}</button>`).join('')}</div>` : `<h3>${esc(o.order_name)}</h3>`}
        <p class="mute">${esc(o.description)}</p>
        <ol class="path">${o.entries.map(e => `
          <li class="${e.skip ? 'skip' : ''} ${e.media_id === hereId ? 'here' : ''}">
            <span class="n">${e.position}</span>
            <span><a href="/media.html?id=${e.media_id}">${esc(e.title)}</a>${e.media_id === hereId ? ' (this title)' : ''}${e.skip ? `<br><span class="mute">Optional: ${esc(e.note || 'can be skipped')}</span>` : ''}</span>
          </li>`).join('')}</ol>`;
    };
    el.onclick = e => { const b = e.target.closest('button[data-t]'); if (b) { tab = +b.dataset.t; draw(); } };
    draw();
  }

  const state = { me: null };

  function renderChrome() {
    const here = location.pathname.replace(/\/$/, '') || '/';
    const links = [['/', 'Home'], ['/browse.html', 'Browse'], ['/series.html', 'Series'], ['/mcu.html', 'Doomsday'], ['/about.html', 'About']];
    const nav = links.map(([h, t]) => `<a href="${h}"${here === h || (h === '/' && here === '/index.html') ? ' aria-current="page"' : ''}>${t}</a>`).join('');
    const hdr = $('#site-header');
    if (hdr) hdr.outerHTML = `
      <a class="skip-link" href="#app">Skip to content</a>
      <header class="site-header"><div class="bar wrap">
        <a class="brand" href="/"><img class="brand-logo" src="/images/logo.svg" alt="">Flicker</a>
        <button type="button" class="menu-btn" aria-expanded="false" aria-controls="site-nav">Menu</button>
        <nav class="nav" id="site-nav" aria-label="Main">
          <span class="acct" id="acct"></span>
          ${nav}
          <form class="hsearch" action="/browse.html" role="search">
            <input name="q" type="search" placeholder="Search titles" aria-label="Search titles">
            <button type="submit" class="hs-btn" aria-label="Search">
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="6.5" cy="6.5" r="4.7"/><path d="M10 10l4.5 4.5"/></svg>
            </button>
          </form>
        </nav>
      </div></header>`;
    const ftr = $('#site-footer');
    if (ftr) ftr.outerHTML = `
      <footer class="site-footer"><div class="wrap foot">
        <div><b>Flicker</b><br><span class="mute">Find out where to start, and what you can skip.</span></div>
        <nav aria-label="Footer">${links.map(([h, t]) => `<a href="${h}">${t}</a>`).join('')}<a id="foot-acct" href="/login.html">Log in</a></nav>
      </div></footer>`;
    const btn = $('.menu-btn');
    if (btn) btn.onclick = () => {
      const open = $('#site-nav').classList.toggle('open');
      btn.setAttribute('aria-expanded', open);
    };
  }

  function renderAcct() {
    const el = $('#acct');
    if (!el) return;
    el.innerHTML = state.me
      ? `<a href="/profile.html">${esc(state.me)}</a>
         <form method="POST" action="/logout"><button type="submit" class="quiet">Log out</button></form>`
      : `<a href="/login.html">Log in</a><a class="btn" href="/register.html">Register</a>`;
    const f = $('#foot-acct');
    if (f) { f.textContent = state.me ? 'Profile' : 'Log in'; f.href = state.me ? '/profile.html' : '/login.html'; }
  }

  /* Messages after login, logout and sign up, then tidy the address bar */
  const NOTICES = {
    loggedin: 'You are logged in.',
    loggedout: 'You have been logged out.',
    welcome: 'Welcome to Flicker. Your account is ready.'
  };
  function showNotice() {
    const p = new URLSearchParams(location.search);
    const msg = NOTICES[p.get('notice')];
    if (!msg) return;
    const t = document.createElement('div');
    t.className = 'toast';
    t.setAttribute('role', 'status');
    t.innerHTML = `<span>${esc(msg)}</span><button type="button" class="quiet" aria-label="Dismiss">Close</button>`;
    document.body.append(t);
    t.querySelector('button').onclick = () => t.remove();
    setTimeout(() => t.remove(), 6000);
    p.delete('notice');
    const q = p.toString();
    history.replaceState(null, '', location.pathname + (q ? '?' + q : '') + location.hash);
  }

  renderChrome();
  const ready = api('/api/me').then(d => {
    state.me = d.username || null;
    renderAcct();
    showNotice();
    return state;
  });

  window.MG = { $, esc, api, cover, nextImg, seriesImg, mediaImg, score, meter, plural, tile, mountOrders, ready, state };
})();
