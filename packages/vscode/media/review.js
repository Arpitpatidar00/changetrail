// ChangeTrail review card. Every text value from the extension goes through
// textContent; the only messages sent back are the fixed action names.
// @ts-check
(function () {
  // eslint-disable-next-line no-undef
  const vscode = acquireVsCodeApi();
  const app = /** @type {HTMLElement} */ (document.getElementById('app'));
  let collapsed = Boolean((vscode.getState() || {}).collapsed);

  /** @param {string} tag @param {string} [cls] @param {string} [text] */
  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  /** @param {string} type @param {string} [uri] */
  function send(type, uri) {
    vscode.postMessage(uri ? { type, uri } : { type });
  }

  /** @param {string} label @param {string} cls @param {string} type @param {string} [title] */
  function button(label, cls, type, title) {
    const b = /** @type {HTMLButtonElement} */ (el('button', cls, label));
    b.type = 'button';
    if (title) b.title = title;
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      send(type);
    });
    return b;
  }

  /** @param {number} added @param {number} removed */
  function stats(added, removed) {
    const s = el('span', 'stat');
    s.append(el('span', 'add', `+${added}`), ' ', el('span', 'del', `-${removed}`));
    return s;
  }

  /** @param {any} r */
  function row(r) {
    const li = el('li', `row${r.pending ? '' : ' done'}${r.status === 'D' ? ' deleted' : ''}`);
    li.tabIndex = 0;
    li.setAttribute('role', 'button');
    li.title = `${r.dir ? `${r.dir}/` : ''}${r.name}${r.pending ? '' : ' · reviewed'}`;
    li.addEventListener('click', () => send('open', r.uri));
    li.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        send('open', r.uri);
      }
    });

    const dir = el('span', 'dir');
    dir.append(el('bdi', '', r.dir));

    const actions = el('span', 'actions');
    for (const [label, type, title] of [
      ['✓', 'acceptFile', 'Accept file'],
      ['✕', 'rejectFile', 'Reject file'],
    ]) {
      const b = /** @type {HTMLButtonElement} */ (el('button', 'icon', label));
      b.type = 'button';
      b.title = title;
      b.setAttribute('aria-label', `${title} ${r.name}`);
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        send(type, r.uri);
      });
      actions.append(b);
    }

    li.append(
      el('span', 'dot'),
      stats(r.added, r.removed),
      el('span', 'name', r.name),
      dir,
      actions,
    );
    return li;
  }

  /** @param {any} s */
  function render(s) {
    app.replaceChildren();
    if (!s || s.files === 0) {
      app.append(
        el(
          'p',
          'muted empty',
          s ? 'This chat has not changed any files yet.' : 'No Claude Code chat recorded here yet.',
        ),
      );
      return;
    }
    const card = el('section', `card${collapsed ? ' collapsed' : ''}`);
    card.setAttribute('aria-label', 'Chat changes');

    const summary = el('div', 'summary');
    const what = el('span', 'what', `${s.files} file${s.files === 1 ? '' : 's'} changed `);
    what.append(stats(s.added, s.removed));
    summary.append(
      what,
      button('Review', 'btn', s.toReview ? 'review' : 'walkthrough', 'Go to the next change'),
    );

    const chat = el(
      'div',
      'chat muted',
      `${s.title} · ${s.toReview ? `${s.toReview} to review` : 'all reviewed'}`,
    );

    const list = el('ul', 'rows');
    for (const r of s.rows) list.append(row(r));

    const footer = el('div', 'footer');
    const count = /** @type {HTMLButtonElement} */ (el('button', 'count'));
    count.type = 'button';
    count.setAttribute('aria-expanded', String(!collapsed));
    count.append(
      el('span', '', `${s.files} File${s.files === 1 ? '' : 's'} With Changes`),
      el('span', 'chevron', '⌃'),
    );
    count.addEventListener('click', () => {
      collapsed = !collapsed;
      vscode.setState({ collapsed });
      card.classList.toggle('collapsed', collapsed);
      count.setAttribute('aria-expanded', String(!collapsed));
    });
    const reject = button('Reject all', 'btn text', 'rejectAll', 'Undo every change of this chat');
    const accept = button('Accept all', 'btn primary', 'acceptAll', 'Mark every change reviewed');
    reject.disabled = accept.disabled = s.toReview === 0;
    footer.append(count, reject, accept);

    card.append(summary, chat, list, footer);
    app.append(card);
  }

  window.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'state') render(e.data.state);
  });
  send('ready');
})();
