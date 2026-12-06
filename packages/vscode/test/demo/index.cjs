// Visual check: opens the ChangeTrail views on the recorded chat and holds.
const vscode = require('vscode');
const path = require('node:path');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function run() {
  const ext = vscode.extensions.all.find((e) => e.packageJSON.name === 'changetrail');
  const api = await ext.activate();
  for (let i = 0; i < 100 && !(api.model.active && api.model.fileStates().length); i++)
    await sleep(100);
  await vscode.commands.executeCommand('workbench.view.extension.changetrail');
  await vscode.commands.executeCommand('changetrail.review.focus');
  await vscode.commands.executeCommand(
    'changetrail.openFile',
    vscode.Uri.file(
      path.join(process.env.CHANGETRAIL_IT_ROOT, process.env.DEMO_FILE || 'src/cart.ts'),
    ).toString(),
  );
  await sleep(Number(process.env.DEMO_HOLD_MS || 12000));
  if (process.env.DEMO_WALKTHROUGH) {
    await vscode.commands.executeCommand('changetrail.walkthrough');
    await sleep(Number(process.env.DEMO_HOLD_MS || 12000));
  }
}
module.exports = { run };
