// ChangeTrail walkthrough card. Renders messages from the extension with
// textContent only (never innerHTML), so prompt/code text cannot inject markup.
(function () {
  const vscode = acquireVsCodeApi();
  const app = document.getElementById('app');

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function button(label, key, cls, type) {
    const b = el('button', cls);
    b.type = 'button';
    b.append(el('span', '', label));
    if (key) b.append(el('kbd', '', key));
    b.addEventListener('click', () => send(type));
    return b;
  }

  function send(type) {
    const note = document.getElementById('note');
    vscode.postMessage({ type, note: note && note.value.trim() ? note.value.trim() : undefined });
  }

  function diff(removed, added) {
    const pre = el('div', 'diff');
    pre.setAttribute('role', 'figure');
    pre.setAttribute('aria-label', `${removed.length} lines removed, ${added.length} lines added`);
    for (const l of removed) pre.append(el('div', 'line del', l === '' ? ' ' : l));
    for (const l of added) pre.append(el('div', 'line add', l === '' ? ' ' : l));
    if (!removed.length && !added.length) pre.append(el('div', 'line', '(no visible lines)'));
    return pre;
  }

  function renderStep(m) {
    app.replaceChildren();
    const head = el('header', 'head');
    head.append(el('div', 'eyebrow', `Walkthrough · step ${m.index + 1} of ${m.total}`));
    const fileRow = el('div', 'file');
    fileRow.append(el('span', `status s-${m.status}`, m.status));
    fileRow.append(el('span', 'path', m.file));
    fileRow.append(el('span', 'muted', m.fileStats));
    head.append(fileRow);
    const meta = [m.turn ? `T${m.turn}` : '', m.chips].filter(Boolean).join(' · ');
    if (meta) head.append(el('div', 'chips', meta));
    const progress = el('div', 'progress');
    const bar = el('div', 'bar');
    bar.style.width = `${Math.round(((m.index + 1) / m.total) * 100)}%`;
    progress.append(bar);
    head.append(progress);
    app.append(head);

    if (m.prompt) {
      const s = el('section', 'quote');
      s.append(el('h2', '', 'Prompt'), el('p', '', m.prompt));
      app.append(s);
    }
    if (m.summary) {
      const s = el('section', 'quote claude');
      s.append(el('h2', '', 'Claude'), el('p', '', m.summary));
      app.append(s);
    }
    app.append(diff(m.removed, m.added));

    const note = el('input', 'note');
    note.id = 'note';
    note.placeholder = 'Optional note for Claude if you reject…';
    note.setAttribute('aria-label', 'Optional note for Claude if you reject this change');
    app.append(note);

    const actions = el('nav', 'actions');
    actions.append(
      button('Prev', 'K', 'secondary', 'prev'),
      button('Accept & next', 'Y', 'primary', 'accept'),
      button('Reject & next', 'N', 'danger', 'reject'),
      button('Skip', 'J', 'secondary', 'skip'),
    );
    app.append(actions);
  }

  function renderDone(m) {
    app.replaceChildren();
    const s = el('section', 'done');
    s.append(el('div', 'check', '✓'), el('h1', '', 'All changes reviewed'));
    if (m.title) s.append(el('p', 'muted', m.title));
    const b = button('Close', '', 'secondary', 'close');
    s.append(b);
    app.append(s);
  }

  window.addEventListener('message', (e) => {
    const m = e.data;
    if (m.type === 'step') renderStep(m);
    else if (m.type === 'done') renderDone(m);
  });

  window.addEventListener('keydown', (e) => {
    if (e.target && e.target.id === 'note') return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const map = { y: 'accept', n: 'reject', j: 'skip', k: 'prev', Escape: 'close' };
    const type = map[e.key];
    if (type) {
      e.preventDefault();
      send(type);
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
