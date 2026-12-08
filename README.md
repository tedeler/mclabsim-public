# renode4mc-haw – programming and simulating the TM4C1294

<a href="https://github.com/tedeler/mclabsim-public/issues"><img src="docs/images/alpha-warning.svg" width="100%" alt="ALPHA VERSION – still under development. The simulator may still contain bugs, and the simulation can differ from the real hardware (EK-TM4C1294XL); when in doubt, the board and the TI data sheet are right. Please report bugs as an issue."></a>

Teaching material for the microcontroller lab at HAW Hamburg with the **EK-TM4C1294XL**
(TI Tiva C, ARM Cortex-M4F).

- **Program the way TI recommends:** Code Composer Studio (CCS) + TI Arm Clang. The examples
  use **direct register access** (data sheet, no driverlib).
- **Simulate as well:** the same `.out` file runs without a board in the simulator
  ([Renode](https://renode.io)); the LEDs appear on an HTML page in the browser.
- **Web console (Docker):** upload the `.out` file in the browser and operate the simulated hardware –
  LEDs, push buttons, UART terminal, OLED display, ultrasonic sensor, keypad
  ([docs/WEBCONSOLE.md](docs/WEBCONSOLE.md)). The simulation also runs a **GDB server on port 3030**
  (`target remote localhost:3030` in GDB) – load an application with `load` and debug it.
- **IDE in the browser (Docker):** write, build and debug your own firmware without installing anything –
  Visual Studio Code (OpenVSCode Server) with debugger, next to the simulator ([docs/IDE.md](docs/IDE.md)).

```
 CCS project ──build──▶ program.out ──┬─▶ Debug/Run ──▶ board (USB, DEBUG port)
                                      ├─▶ ucsim program.out ──▶ Renode ──▶ browser (LEDs)
                                      └─▶ upload ──▶ web console (Docker: Renode + control panel in the browser)
 IDE in the web console ──Ctrl+Shift+B──▶ build + start in the simulator ──F5──▶ debug (GDB)
```

## Getting started

You only need **Git** and **Docker** – the simulator, compiler and editor are inside the container.
Docker: on Windows and macOS [Docker Desktop](https://docs.docker.com/get-docker/) (start it and wait
until it is ready), on Linux Docker Engine with the Compose plugin.

**1. Download the release** (once):

```bash
git clone https://github.com/tedeler/mclabsim-public.git renode4mc-haw
cd renode4mc-haw
git checkout v0.09
```

The message about a "detached HEAD" after `git checkout` is normal.

**2. Start the web console** (in the folder `renode4mc-haw`):

```bash
./StartDocker.sh            # Linux/macOS
StartDocker.bat             # Windows (or double-click the file in the Explorer)
```

The first start builds the Docker image and takes a few minutes. Then the browser opens
**http://localhost:3000** (if not, open the address yourself). Upload an `.out` file there, or switch to
**IDE** and write your own program.

**3. Stop:** <kbd>Ctrl</kbd>+<kbd>C</kbd> in the terminal window. If the window is already closed:
`./StartDocker.sh stop` (Windows: `StartDocker.bat stop`).

**Later: switch to a newer release** (version number from the release page, e.g. `v0.07`):

```bash
git fetch --tags
git checkout vX.YY          # the new version
./StartDocker.sh            # Windows: StartDocker.bat – rebuilds the image
```

## Teaser: write, build and debug in the browser

![Editor and simulator side by side: the debugger stops at a breakpoint, LED D1 lights up](docs/images/ide-debug-side-by-side.png)

Switch the web console to **IDE** (or **◫ side by side**), edit `main.c`, press <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>B</kbd>:
the program is built and runs in the simulator. <kbd>F5</kbd> stops at `main()` – breakpoints, single step,
variables, registers. Several projects, new files, ZIP download of everything – and a **history** that
saves every change automatically, out of reach of the editor, so a wiped file or a deleted project can
always be restored ([docs/IDE.md](docs/IDE.md)).

| Build & load | Compiler errors where you need them |
|---|---|
| ![Build & load: the program runs in the selected experiment](docs/images/ide-build.png) | ![Compiler error in the tool bar, red mark in the editor](docs/images/ide-error.png) |

## Learning path and documentation

**➜ [Guide: installation, operation and new experiments](docs/GUIDE.md)** – the step-by-step
introduction (web console with Docker, local installation, how to use it, creating your own experiments).

1. [Installation on Linux](docs/INSTALL_LINUX.md) (CCS, Renode, `ucsim`, board)
2. [Example 01 – Blinky](examples/example01_blinky/README.md) (GPIO, clock gating, busy-wait loop)
7. **Lab sessions Lab 1–4** with their own simulator environment, reference solution and strict checking
   of the registers: [docs/LABS.md](docs/LABS.md). The reference solutions `lab01_hexkeypad_bcd` …
   `lab04_uart_leds` are included as ready-made ELF files (button "Reference solution")
   ([reference solutions](docs/LABS.md#reference-solutions)).

Short version when everything is installed:

```bash
cd examples/example01_blinky && make && ucsim example01_blinky.out
```

Web console (only Docker needed, Renode is inside the container):

```bash
./StartDocker.sh            # Linux/macOS – Windows: StartDocker.bat (double-click); opens http://localhost:3000
                            # runs in the terminal, Ctrl+C stops it
```

## Contents

| Path | Contents |
|---|---|
| `examples/example01_blinky` | example with `main.c`, CCS `.projectspec`, `Makefile`, README |
| `sim/solutions/` | reference solutions as ready-made ELF files for the web console (Lab 1–4, timer demo `example05_timer_ccp`, ADC demo `example06_adc`) |
| `tools/build-solutions.sh`, `tools/gcc/` | build the reference solutions with gcc for the web console (`sim/solutions/`); without their sources the ready-made ELFs are used |
| `tools/tm4c.mk` | common `make` rules: looks for TI Arm Clang (CCS), otherwise arm-none-eabi-gcc; `make toolchain` shows the result; `make load` starts the program in the web console |
| `tools/r4mc.mjs` | `r4mc build\|load\|clean`: build a project and load it into the web console (used by the IDE) |
| `webconsole/ide/` | IDE: project template, helper extension, editor defaults ([docs/IDE.md](docs/IDE.md)) |
| `webconsole/history/` | history service: automatic snapshots of the IDE projects, its own container ([docs/IDE.md](docs/IDE.md#history-two-containers)) |
| `StartDocker.sh`, `StartDocker.bat` | start/stop the web console with Docker (Linux/macOS, Windows) |
| `common/` | start-up code with the complete vector table, linker script (flash/SRAM of the TM4C1294) – **identical for board and simulator** |
| `sim/` | simulator: `ucsim` (start script), platform `.repl`, C# models (SYSCTL, GPIO, timer, UART, I2C, WebSocket bridge, OLED, ultrasonic sensor, keypad, pendulum display), LED page `visualizer/ek-tm4c1294xl.html`, experiments for the web console `experiments/` (one JSON file each with controls and pins, [docs/EXPERIMENTS.md](docs/EXPERIMENTS.md)) |
| `webconsole/` | web console: Node.js backend, React frontend, `Dockerfile`, `docker-compose.yml` |
| `tools/ccs-import.sh` | import and build a CCS project without the graphical user interface |
| `tools/check_header.py` | check the simulator hardware, vector table and examples against `common/tm4c1294ncpdt.h` |
| `tools/check_experiment.js` | check experiment files `sim/experiments/*.json` (pins, usage, fields) and show the generated Renode platform |
| `common/tm4c1294ncpdt.h` | register names and bit constants from TI (included by all examples) |
| `docs/` | `GUIDE.md` (start here: installation, operation, new experiments), `IDE.md` (editor, build and debugger in the web console), `SUPPORTED_HARDWARE.md` (modelled peripherals and limitations), `INSTALL_LINUX.md`, `TOOLCHAIN.md` (concept, debugging the simulator from CCS), `WEBCONSOLE.md` (web console: architecture, protocols, operation, tests), `EXPERIMENTS.md` (format of the experiment files), `UART_DATAFLOW.md` (UART path from the browser to the firmware, UART widgets), `LABS.md` (Lab 1–4) |

## Simulated hardware

| Component | Status |
|---|---|
| Cortex-M4F, NVIC, 1 MB flash, 256 KB SRAM, bit-banding | ✔ |
| SYSCTL: clock gating (`RCGC*`/`PR*`), warning if the clock is missing | ✔ (the system clock is computed from RSCLKCFG/PLLFREQ, ALTCLK from ALTCLKCFG; UART, timers and SysTick follow it; the PLL locks immediately; the CPU itself counts instructions, not clock cycles. 16 MHz after reset) |
| GPIO A–Q: outputs, inputs, pull-up/-down, interrupts, DEN as in the data sheet, lock/commit, warnings on misconfiguration | ✔ (ports P/Q with one interrupt per pin and GPIOSI) |
| Timer 0–7 (GPTM): periodic/one-shot, 32/16 bit, counting up/down, prescaler, TnR/TnV, interrupt, warnings; compare action (TCACT), PWM, input edge-time and edge-count on the CCP pins, RTC, wait-for-trigger, snapshot, GPTMSYNC | ✔ (timers 6/7 at 0x400E0000/0x400E1000; clock = system clock or ALTCLK; no µDMA) |
| UART 0–7: transmit/receive as signal edges with correct baud-rate timing, FIFOs, error bits, interrupts (incl. RX time-out after 32 bit periods); IBRD/FBRD only take effect with LCRH, warning on wrong baud rate/format; 9-bit mode, modem signals with RTS/CTS flow control, IrDA SIR | ✔ (no µDMA; ISO 7816 only the frame format; UART0 with pin check and PC terminal) |
| hex keypad 4×4, BCD display, HC-SR04, LED pendulum (HAW), printf → CCS console | ✔ (lab environments, [docs/LABS.md](docs/LABS.md)) |
| I2C 0–9 as master; devices SSD1306 OLED, MaxBotix MB1242 | ✔ (element types `oled`, `mb1242` in experiment files; MB1242 in Example 2) |
| keypad 4×3 with matrix wiring, key input in the browser | ✔ (web console) |
| pendulum display (8 LEDs, 10 Hz, sync signal), afterglow image in the browser | ✔ (Example 2 of the web console) |
| ADC0/1: 4 sample sequencers, FIFOs, triggers (processor, timer, GPIO, continuous), priorities, averaging, digital comparators, interrupts; inputs as pin voltages | ✔ (PLL handshake for `ADC0_CC_R` as on the chip; no µDMA) |
| SysTick (Renode NVIC, registers modelled in `TivaSysCtl.cs`): CLK_SRC system clock / PIOSC÷4, COUNT, STCURRENT, STRELOAD = 0 | ✔ |

Details per peripheral and the differences from the real chip: [docs/SUPPORTED_HARDWARE.md](docs/SUPPORTED_HARDWARE.md).

