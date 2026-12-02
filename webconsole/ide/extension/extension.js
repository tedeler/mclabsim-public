// Renode4MC helper for the web console IDE (OpenVSCode Server):
//  - status bar buttons "Build & load" and "Debug"
//  - command r4mc.currentFile: path of the active editor or "" – used by the tasks in
//    .vscode/tasks.json, so they also work without an open editor (unlike ${file})
'use strict';
const vscode = require('vscode');

const TASK = 'Build & load into the simulator';
const LAUNCH = 'Debug in the simulator';

async function runTask() {
  const tasks = await vscode.tasks.fetchTasks();
  const t = tasks.find((x) => x.name === TASK);
  if (t) return vscode.tasks.executeTask(t);
  vscode.window.showErrorMessage(`Task "${TASK}" not found in .vscode/tasks.json`);
}

function startDebug() {
  const folder = vscode.workspace.workspaceFolders?.[0];
  return vscode.debug.startDebugging(folder, LAUNCH);
}

/** Nothing open (first start, new project folder): open main.c of the most recently changed project */
async function openSomething() {
  const open = vscode.window.tabGroups.all.some((g) => g.tabs.length > 0);
  if (open) return;
  const files = await vscode.workspace.findFiles('*/main.c', null, 50);
  if (!files.length) return;
  let best = files[0];
  let bestTime = -1;
  for (const f of files) {
    try {
      const st = await vscode.workspace.fs.stat(f);
      if (st.mtime > bestTime) {
        best = f;
        bestTime = st.mtime;
      }
    } catch {
      /* removed meanwhile */
    }
  }
  await vscode.window.showTextDocument(best, { preview: false });
  await vscode.commands.executeCommand('revealInExplorer', best);
}

function activate(context) {
  const build = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  build.text = '$(play) Build & load';
  build.tooltip = 'Build the project of the open file and start it in the simulator (Ctrl+Shift+B)';
  build.command = 'r4mc.buildAndLoad';
  build.show();
  const debug = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
  debug.text = '$(debug-alt) Debug';
  debug.tooltip = 'Build, load and debug in the simulator – stops at main() (F5)';
  debug.command = 'r4mc.debug';
  debug.show();

  // a new project (e.g. from the web console's tool bar): show its main.c
  const folder = vscode.workspace.workspaceFolders?.[0];
  const watcher = vscode.workspace.createFileSystemWatcher(
    folder ? new vscode.RelativePattern(folder, '*/main.c') : '**/main.c',
    false,
    true,
    true,
  );
  watcher.onDidCreate((uri) => vscode.window.showTextDocument(uri, { preview: false }).then(
    () => vscode.commands.executeCommand('revealInExplorer', uri),
    () => {},
  ));
  setTimeout(() => openSomething().catch(() => {}), 1500);

  context.subscriptions.push(
    build,
    debug,
    vscode.commands.registerCommand('r4mc.buildAndLoad', runTask),
    vscode.commands.registerCommand('r4mc.debug', startDebug),
    watcher,
    vscode.commands.registerCommand('r4mc.currentFile', () => {
      const doc = vscode.window.activeTextEditor?.document;
      return doc && doc.uri.scheme === 'file' ? doc.uri.fsPath : '';
    }),
  );
}

module.exports = { activate, deactivate() {} };
