// Visual check: opens the ChatDiff views on the recorded chat and holds.
const vscode = require('vscode');
const path = require('node:path');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function run() {
  const ext = vscode.extensions.all.find((e) => e.packageJSON.name === 'chatdiff');
  const api = await ext.activate();
  for (let i = 0; i < 100 && !(api.model.active && api.model.fileStates().length); i++)
    await sleep(100);
  await vscode.commands.executeCommand('workbench.view.extension.chatdiff');
  await vscode.commands.executeCommand('chatdiff.timeline.focus');
  await vscode.commands.executeCommand('chatdiff.tasks.focus');
  await vscode.commands.executeCommand('chatdiff.changes.focus');
  await vscode.commands.executeCommand(
    'chatdiff.openFile',
    vscode.Uri.file(
      path.join(process.env.CHATDIFF_IT_ROOT, process.env.DEMO_FILE || 'src/cart.ts'),
    ).toString(),
  );
  await sleep(Number(process.env.DEMO_HOLD_MS || 12000));
  if (process.env.DEMO_WALKTHROUGH) {
    await vscode.commands.executeCommand('chatdiff.walkthrough');
    await sleep(Number(process.env.DEMO_HOLD_MS || 12000));
  }
}
module.exports = { run };
