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

  /** @param {number} n */
  function plural(n) {
    return n === 1 ? '' : 's';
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
    const flags = r.attention || [];
    li.title = `${r.dir ? `${r.dir}/` : ''}${r.name}${r.pending ? '' : ' · reviewed'}${flags.length ? `\n⚠ ${flags.join(' · ')}` : ''}`;
    if (flags.length) li.classList.add('attention');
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
    if (flags.length) {
      const why = el('div', 'why');
      for (const f of flags) why.append(el('span', 'flag', f));
      li.append(why);
    }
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
    if (s.toReview === 0) {
      // Everything is reviewed: no rows, no Accept/Reject, just the chat's totals.
      const done = el('section', 'card done-card');
      done.setAttribute('aria-label', 'Chat changes');
      const summary = el('div', 'summary');
      summary.append(
        el('span', 'what', '✓ All changes reviewed'),
        button(
          'Open all changes',
          'btn',
          'openAll',
          'See every change of this chat in one diff view',
        ),
      );
      const chat = el(
        'div',
        'chat muted',
        `${s.title} · ${s.files} file${plural(s.files)} changed `,
      );
      chat.append(stats(s.added, s.removed));
      done.append(summary, chat);
      app.append(done);
      return;
    }

    const card = el('section', `card${collapsed ? ' collapsed' : ''}`);
    card.setAttribute('aria-label', 'Changes to review');

    const summary = el('div', 'summary');
    const what = el('span', 'what', `${s.toReview} file${plural(s.toReview)} to review `);
    what.append(stats(s.pendingAdded, s.pendingRemoved));
    summary.append(what, button('Review', 'btn', 'review', 'Go to the next change'));

    const reviewed = s.files - s.toReview;
    const chat = el(
      'div',
      'chat muted',
      `${s.title}${reviewed ? ` · ${reviewed} file${plural(reviewed)} already reviewed` : ''}`,
    );

    const list = el('ul', 'rows');
    // Risky changes first, under their own heading.
    const flagged = s.rows.filter((r) => r.attention && r.attention.length);
    if (flagged.length) {
      const head = el(
        'li',
        'section-head',
        `⚠ Needs attention · ${flagged.length} file${plural(flagged.length)}`,
      );
      head.title =
        'Tests changed or skipped, checks silenced, leftovers, dependency or CI changes, large deletions';
      list.append(head);
      for (const r of flagged) list.append(row(r));
      if (flagged.length < s.rows.length) list.append(el('li', 'section-head', 'Other changes'));
    }
    for (const r of s.rows) if (!flagged.includes(r)) list.append(row(r));

    const footer = el('div', 'footer');
    const count = /** @type {HTMLButtonElement} */ (el('button', 'count'));
    count.type = 'button';
    count.setAttribute('aria-expanded', String(!collapsed));
    count.append(
      el('span', '', `${s.toReview} File${plural(s.toReview)} To Review`),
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
    footer.append(count, reject, accept);

    card.append(summary, chat, list, footer);
    app.append(card);
  }

  window.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'state') render(e.data.state);
  });
  send('ready');
})();
