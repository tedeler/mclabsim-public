# IDE in the web console – write, build and debug your own firmware

The web console contains an editor: **OpenVSCode Server** (Visual Studio Code in the browser) with
**Cortex-Debug** and **clangd**, the compiler **arm-none-eabi-gcc** and **gdb-multiarch**. Nothing has to be
installed apart from Docker; the projects stay in a Docker volume.

![Debugging in the editor, the simulator beside it](images/ide-debug-side-by-side.png)

## 1. Using it

Start the web console as usual (`./StartDocker.sh`, Windows `StartDocker.bat`) and open
<http://localhost:3000>.

| In the header | |
|---|---|
| **Simulator** / **IDE** | switch between the two views; the editor keeps its state |
| **◫ Side by side** | editor left, simulator right; drag the divider, double-click = half and half. Only in a window at least 1200 px wide – in a narrower window the two tabs apply again, the choice comes back when the window is wide enough. Stored in the browser. |
| **⧉ … in own window** | moves the IDE (or, while the IDE is shown, the simulator) into a window of its own – e.g. editor on one screen, simulator on the other. The other window keeps the remaining view. Direct addresses: <http://localhost:3000/?view=ide>, <http://localhost:3000/?view=sim>. Such a window shows only its view (the IDE window does not build the simulator at all) and offers **⧉ Simulator** / **⧉ IDE** to bring the other window forward. |
| **Experiment** | the experiment selected here is where *Build & load* starts the firmware. All windows of the web console in the same browser share one selection: choosing in one window switches the others. |

| In the editor | |
|---|---|
| <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>B</kbd> or **▷ Build & load** (status bar) | builds the project of the open file and starts it in the selected experiment |
| <kbd>F5</kbd> or **Debug** (status bar) | the same, then the debugger stops at `main()` – breakpoints (<kbd>F9</kbd>), single step (<kbd>F10</kbd>/<kbd>F11</kbd>), variables, call stack, CPU registers, peripheral registers (SVD) |
| Right-click in the code → **Open Disassembly View** (while debugging) | machine instructions with the C lines in between; while this view has the focus, <kbd>F10</kbd>/<kbd>F11</kbd> execute **one instruction** – click back into the C file to step whole lines again. Registers: *Variables → Registers*. |
| Explorer, right-click | new file/folder, rename, delete, download a file |
| Terminal | a shell in the container: `make`, `r4mc build`, `git` … |

The tool bar above the editor does the same for whoever prefers buttons:

| Tool bar | |
|---|---|
| **Project** + **▶ Build & load** | build the chosen project and start it; compiler errors appear right there (first error, *Show output* = full log) and in the editor (red marks, *Problems*) |
| **+ New project** | new project from the template (blinking LED D1); the editor opens its `main.c` |
| **⬇ &lt;project&gt;.zip** / **⬇ All projects** | download the sources as a ZIP file (without build results) |
| **?** | short help; **↻** reloads the editor |

![Compiler error: tool bar, red mark in the editor, Problems](images/ide-error.png)

### History – nothing is ever lost

Every change is saved automatically: a few seconds after typing stops (at the latest every 30 s while
typing continues), at every *Build & load*, and before and after every restore. **● saved 5 s ago** in the
tool bar shows it is working; if the backup does not work, a red **⚠ Backup not working** blinks there.

**🕘 History** opens the list of snapshots of the chosen project (any project that was ever saved can be
chosen – also one whose folder was deleted):

| | |
|---|---|
| **Deleted files** | every file that no longer exists, with its last version: *Show*, *Restore* |
| a snapshot | time, reason (*Auto-save*, *Build & load …: ok/error*, *Restored …*) and the changed files |
| *Show before* / *Restore before* | the version of a file **before** this change – after an accident this is the one you want |
| *↶ Undo this change (whole project)* | latest snapshot: back to the state before it |
| *↺ Restore the whole project to this state* | older snapshots: files of then are written, files that did not exist then are removed (build results stay) |
| *Save now* | snapshot at once (e.g. before trying something risky) |

Restoring is always safe: the current state is saved first, the notice offers **Undo**, and the restore
appears in the list itself. The editor shows restored files at once.

![History: deleted file, the version before the accident, undo](images/ide-history.png)

### Projects

One folder with a `Makefile` = one project. All `.c` files of the folder are compiled, the start-up code
(`common/startup_tm4c1294.c`) is added automatically; register names come from `tm4c1294ncpdt.h` as in all
examples. The template `Makefile`:

```make
SRCS = $(wildcard *.c)
HDRS = $(wildcard *.h)
OPT  = -O0                 # no optimisation: C and assembler in step, all variables visible
R4MC_ROOT ?= /opt/renode4mc
include $(R4MC_ROOT)/tools/tm4c.mk
```

`-O0` is the default of every gcc build (`tools/tm4c.mk`: examples, labs, reference solutions, IDE projects;
`tools/build-solutions.sh`; the CI test firmware). It keeps every C line as its own block of instructions in
source order – what the Disassembly view and stepping need. `-Og`/`-Os` make smaller, faster code, but the debugger then jumps between lines and hides
variables. Projects created with an older template (`OPT  = -Og` with the old comment line, unchanged)
are switched to `-O0` when the web console starts; a Makefile with a changed optimisation is left alone.

For the C lines in the Disassembly view the gcc build puts 832 bytes of `nop`s (`r4mc_disasm_pad`,
`tools/gcc/disasm_pad.c`) between the vector table and the program – you see them only when you scroll up.
Reason: Cortex-Debug asks GDB for the range from 800 bytes before the PC on, and GDB shows C lines only if
the first address of the range has line information; in a small program that address would otherwise lie
in the vector table.

At home with your own clone of the repository: `make R4MC_ROOT=/path/to/renode4mc-haw`, then `make load`
loads the program into a running web console (`R4MC_URL`, default `http://localhost:3000`).

### Where the projects are

In the Docker volume `webconsole_renode4mc-data` (folder `/data/projects` in the container; the editor's
settings are in `/data/vscode`), the history in `webconsole_renode4mc-history`. Both survive restarts and
new images. Extra copy: **⬇ All projects**. Delete everything (with the web console stopped):
`docker volume rm webconsole_renode4mc-data webconsole_renode4mc-history`.

## 2. How it works

```
Browser ──http://localhost:3000──▶ backend (Node.js)
   │  /            web console (React)
   │  /api/…       simulator, IDE functions (projects, build-load, zip)
   │  /ide/…  ─────▶ OpenVSCode Server 127.0.0.1:3100 (HTTP + WebSocket, proxied)
   │                   ├─ tasks: r4mc load <file>  ──make──▶ <project>.elf ──POST /api/firmware──▶ Renode
   │                   └─ F5: Cortex-Debug ──gdb-multiarch──▶ GDB server of the simulation :3030
```

- **One port.** The editor runs inside the container on `127.0.0.1:3100` and is reached only through the
  backend under `/ide/` (`webconsole/backend/lib/ide.js`). The backend starts it with the web console and
  restarts it if it ends.
- **`r4mc`** (`tools/r4mc.mjs`): finds the project of a file (folder with a `Makefile`), runs `make`, prints
  compiler messages with absolute paths (problem matcher in `.vscode/tasks.json`) and sends the ELF to
  `POST /api/firmware`. Without `experiment_id` the backend starts the experiment selected in the web
  console. `r4mc build|load|clean [path]`, also usable in the terminal. `make load` uses it too.
- **Debugging**: `.vscode/launch.json` (Cortex-Debug, `servertype: external`, `gdbTarget: localhost:3030`).
  The pre-launch task *Build & load* restarts the experiment with the new firmware; then
  `monitor sysbus.sysctl ResetMcu` restarts it from the reset vector and `runToEntryPoint: main` stops at
  `main()`. The ELF for the debugger is copied to `/data/projects/.debug/firmware.elf` (hidden in the
  explorer), so the same configuration works for every project.
- **While GDB is connected**, the simulator's own *Pause/Step* buttons (Simulation panel) are replaced by a
  note – the debugger in the IDE controls the CPU.
- **Workspace files** `.vscode/tasks.json`, `launch.json`, `settings.json` and `.clangd` are written by the
  backend. Their first line `// renode4mc-managed vN` means: updated by newer versions. Delete this line
  and the file is yours (it is no longer touched).
- **Editor defaults** (dark theme, no start page, no workspace-trust question, no AI chat, auto-save):
  the browser part of VS Code reads them from the start page (`serveWorkbench()` in `ide.js` adds them to
  the workbench options) and from `product.json` (`webconsole/ide/patch-product.js`); the server part from
  `/data/vscode/Machine/settings.json`. Students can change all of them in their settings.
- **Helper extension** `webconsole/ide/extension` (status bar buttons, opens `main.c` of the most recent
  project when nothing is open, command `r4mc.currentFile` for the tasks, so they also run without an
  open editor).
- **Peripheral registers**: TI's SVD file `TM4C1294NCPDT.svd` from the CMSIS pack `Keil.TM4C_DFP`, loaded
  while the image is built (Dockerfile stage `svd`). If the download fails, the image is built anyway and
  the debugger has no peripheral view (the **?** help says so).

### History (two containers)

```
 webconsole container                          history container (same image)
 ├─ backend ── /api/history/* ──HTTP :3200──▶  webconsole/history/server.js
 │    restore: writes the files                 ├─ /data/projects   READ-ONLY (volume renode4mc-data)
 ├─ OpenVSCode Server + terminal                └─ /history/work    git (volume renode4mc-history)
 └─ /data/projects (read/write)
```

- **Out of reach of the students.** The history lives in its own container with its own volume and sees
  the projects read-only. The IDE terminal (a shell in the web console container) can delete the projects
  but not the history; `git reset` in a project does not touch it either.
- **Only reading and adding.** The API of the service has no request that deletes or rewrites anything.
  git runs with `gc.auto=0` and reflogs that never expire. Restoring is done by the backend (it may
  write to the projects): snapshot *Before restoring …*, write the old contents, snapshot *Restored …*.
- **What is saved:** all files of the projects up to 2 MiB, without build results (`*.elf *.out *.map *.o
  *.d *.a *.bin *.hex`) and without `.git`, `.debug`, `node_modules`. The projects are mirrored into
  `/history/work` and committed there, so a `git init` in a project changes nothing.
- **When:** file events (inotify) with 5 s debounce and at most 30 s wait, a scan every 30 s as a safety
  net, labelled snapshots from the backend (*Build & load*), *Start/Stop of the web console*. Unchanged
  states add nothing; three hours of typing are a few hundred snapshots, a few MB.
- **Without the service** everything else keeps working; the tool bar warns.
- **Central server:** one compose project per student (`docker compose -p <name> …`) gives everyone
  their own containers and volumes. Back up the `*_renode4mc-history` volumes like any other data.
- In addition the editor keeps its own *Local History* (Timeline view, up to 200 versions per file) in
  `/data/vscode`; deleting in the explorer asks first.

### API

| Request | |
|---|---|
| `GET /api/ide/status` | `{ available, running, url, workspace, projects: [{ name, mtime }], svd, gdbPort }` |
| `POST /api/ide/projects` `{ name }` | new project from the template (`[A-Za-z][A-Za-z0-9_-]{0,39}`; 409 if it exists) |
| `POST /api/ide/build-load` `{ project, experiment_id? }` | build and start; `{ ok, output, experiment }`, error 422 `{ error, output }` (`error` = first compiler error) |
| `GET /api/ide/projects/<name>/zip`, `GET /api/ide/zip` | ZIP of one project / all projects, without `*.elf *.out *.map *.o *.d .debug/` |
| `POST /api/firmware` (multipart `file`, `experiment_id?`) | like `/upload`, without `experiment_id` = experiment selected in the web console |
| `/ide/…` | OpenVSCode Server (HTTP and WebSocket) |
| `GET /api/history/status` | `{ enabled, ok, error, count, last: { rev, time, label } }` |
| `GET /api/history/projects` | `[{ name, exists }]` – every project that was ever saved |
| `GET /api/history/log?project=` | `[{ rev, parent, time, label, changes: [{ status: A\|M\|D, path }] }]`, newest first |
| `GET /api/history/deleted?project=` | `[{ path, rev, time }]` – deleted files with the snapshot of their last version |
| `GET /api/history/diff?rev=&path=`, `GET /api/history/file?rev=&path=` | snapshot → current file (unified diff), contents |
| `POST /api/history/restore` `{ rev, path }` / `{ rev, project }` | restore a file / a project; `{ restored, removed, before }` (`before` = snapshot for undo) |
| `POST /api/history/snapshot` | snapshot now |

### Configuration (environment of the backend)

| Variable | Docker | Meaning |
|---|---|---|
| `IDE_BIN` | `/opt/openvscode-server/bin/openvscode-server` | not found = no IDE (the IDE view explains how to get it) |
| `IDE_PORT` | `3100` | internal port of the editor |
| `WORKSPACE_DIR` | `/data/projects` | projects |
| `IDE_DATA_DIR` | `/data/vscode` | settings and state of the editor |
| `IDE_EXTENSIONS_DIR` | `/opt/openvscode-extensions` | extensions (in the image) |
| `R4MC_ROOT` | `/opt/renode4mc` | `tools/` and `common/` for the projects |
| `SVD_PATH` | `/opt/renode4mc/svd/TM4C1294NCPDT.svd` | register description for the debugger |
| `IDE_GDB`, `IDE_CLANGD` | `gdb-multiarch`, `clangd` | programs for Cortex-Debug and clangd |
| `IDE_ASSETS_DIR` | `/app/ide` | template, helper extension, `patch-product.js` |
| `HISTORY_URL` | `http://history:3200` | history service; empty = no history (the tool bar says so) |
| `HISTORY_SOURCE`, `HISTORY_DIR` (history container) | `/data/projects`, `/history` | projects (read-only), history |
| `DEBOUNCE_MS`, `MAX_WAIT_MS`, `SCAN_MS`, `MAX_FILE_BYTES` (history container) | 5000, 30000, 30000, 2 MiB | when to save, largest file |

Without Docker (development): download OpenVSCode Server, install Cortex-Debug
(`openvscode-server --extensions-dir <dir> --install-extension marus25.cortex-debug`) and start the backend
with `IDE_BIN=…/bin/openvscode-server IDE_EXTENSIONS_DIR=<dir> IDE_GDB=arm-none-eabi-gdb`.

## 3. Security

The editor has a terminal – a shell in the container – and nothing asks for a password. Therefore:

- `docker-compose.yml` publishes all ports on **127.0.0.1 only**. On a trusted network (e.g. a lab
  computer shown on a projector): `R4MC_BIND=0.0.0.0 ./StartDocker.sh`. On a shared or public network
  the web console belongs behind a reverse proxy with authentication (as before).
- The backend refuses WebSocket connections and non-GET requests to `/ide/` from other origins, so a
  different web page in the same browser cannot reach the editor.
- Over plain HTTP from another computer some editor views (webviews, e.g. Cortex-Debug's memory view)
  do not work: browsers allow them only on `localhost` or HTTPS.

## 4. Decisions

| Decision | Reason |
|---|---|
| OpenVSCode Server (Gitpod), not Microsoft's "VS Code Server" | Microsoft's server may only be used through vscode.dev tunnels, not hosted yourself; OpenVSCode Server is VS Code itself (MIT) with Open VSX as gallery. code-server would work the same way. |
| One container, always included | one `StartDocker.sh`, nothing to choose; costs ≈ 700 MB of image and a few minutes on the first build |
| Projects in a Docker volume | user's choice; survives restarts/new images; ZIP download for backups |
| Several projects (folders) in one workspace | *Build & load*/*Debug* use the project of the open file, the tool bar a chosen project |
| arm-none-eabi-gcc (`TOOLCHAIN=gcc`), `-O0` in all gcc builds | TI Arm Clang is not freely redistributable in an image; `-O0` (user's choice, was `-Og` in the IDE, `-Os` elsewhere): C and assembler in step for the Disassembly view, every variable visible. The TI build (CCS) keeps `-Oz`. |
| Filler `r4mc_disasm_pad` after the vector table (gcc build) | without it the Disassembly view shows no C lines in small programs (see *Projects*); 832 bytes of 1 MB flash |
| Cortex-Debug `servertype: external` + `monitor sysbus.sysctl ResetMcu` | Renode's GDB server forwards `monitor` to the Renode monitor; reset + `runToEntryPoint` stops reliably at `main()` |
| TI SVD from the CMSIS pack | user's choice: official TI register descriptions with bit fields |
| Simulator \| IDE as tabs, side by side optional from 1200 px | user's choice; below that the panels of the simulator get too narrow |
| Own windows via `?view=ide\|sim`, one shared selection (BroadcastChannel) | user's wish (two screens); without a shared selection every window reported its own choice and the target of *Build & load*/F5 changed with whichever window polled last |
| Ports only on 127.0.0.1 | the IDE terminal is a shell; opening up is one variable (`R4MC_BIND`) |
| History in its own container, projects read-only there, API without delete | the IDE terminal is a shell: whatever it can reach, it can destroy |
| Mirror + git instead of git directly in the projects | students' own `.git` folders, `git reset`, `rm -rf .git` cannot affect it |
| File actions restore the version *before* a change | after an accident the latest snapshot already contains the damage |
| Folders without a `Makefile` stay listed | a deleted Makefile must not make the project unreachable |
| Problem matcher of our own instead of `$gcc` | `$gcc` comes from Microsoft's C/C++ extension, which is not on Open VSX |

