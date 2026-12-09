// Scripted tour for the README demo GIF (`pnpm demo:gif`). It writes
// `ready` and `done` into DEMO_MARKERS so the capture script records only the tour.
const vscode = require('vscode');
const path = require('node:path');
const { writeFileSync } = require('node:fs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mark = (name) => {
  if (process.env.DEMO_MARKERS) writeFileSync(path.join(process.env.DEMO_MARKERS, name), '');
};
const uri = (rel) => vscode.Uri.file(path.join(process.env.CHANGETRAIL_IT_ROOT, rel));

async function run() {
  const ext = vscode.extensions.all.find((e) => e.packageJSON.name === 'changetrail');
  const api = await ext.activate();
  for (let i = 0; i < 100 && !(api.model.active && api.model.fileStates().length); i++)
    await sleep(100);
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await vscode.commands.executeCommand('workbench.view.extension.changetrail');
  await vscode.commands.executeCommand('changetrail.review.focus');
  // Room for the card's text.
  for (let i = 0; i < 6; i++)
    await vscode.commands.executeCommand('workbench.action.increaseViewWidth');
  await sleep(1500);
  await vscode.commands.executeCommand('notifications.clearAll');
  await sleep(300);
  mark('ready');

  // 1. The Review card: what is left, risky changes first.
  await sleep(3000);
  // 2. The risky change: a test skipped and an assertion removed.
  await vscode.commands.executeCommand('changetrail.openFile', uri('src/cart.test.ts').toString());
  await sleep(3500);
  // 3. Claude's real work, inline: accept one change, reject another.
  await vscode.commands.executeCommand('changetrail.openFile', uri('src/cart.ts').toString());
  await sleep(3000);
  const accept = async (i) => {
    const f = api.model.fileForUri(uri('src/cart.ts'));
    const ph = f && f.pending[i];
    if (ph)
      await vscode.commands.executeCommand(
        'changetrail.acceptChange',
        f.uri.toString(),
        ph.id,
        f.liveVersion,
      );
  };
  await accept(0);
  await sleep(1600);
  await accept(0);
  await sleep(1600);
  // 4. The Changes view: every file, by prompt.
  await vscode.commands.executeCommand('notifications.clearAll');
  await vscode.commands.executeCommand('changetrail.changes.focus');
  await sleep(3000);
  // 5. Accept the rest: nothing left to review.
  await vscode.commands.executeCommand('changetrail.acceptAll');
  await vscode.commands.executeCommand('changetrail.review.focus');
  await sleep(3000);
  mark('done');
  await sleep(500);
}
module.exports = { run };
