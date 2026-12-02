# UART data flow: from the browser to the firmware

This document follows a character from the browser to the firmware (and back), station by
station. It is the reference for anyone who adds a UART widget, changes the UART models or writes an
experiment file with UART devices.


**Two rules:**

1. **Every device on a UART line sets its own baud rate and frame format**, like a real terminal
   program or a USB-to-serial adapter. No device takes its setting from the firmware. If the
   firmware is configured differently, the receiver gets garbage, framing errors or nothing –
   exactly as on the board.
2. **One device, one transport.** A UART device is one element in the experiment file and one
   channel between browser and simulation. Terminal window and input line are only two views of
   the same device; both use that channel.

Contents

1. [Overview](#1-overview)
2. [The UART device in the experiment JSON](#2-the-uart-device-in-the-experiment-json)
3. [Browser → firmware, station by station](#3-browser--firmware-station-by-station)
4. [Firmware → browser](#4-firmware--browser)
5. [Who sets baud rate and format?](#5-who-sets-baud-rate-and-format)
6. [Examples](#6-examples)
7. [Old experiment format (deprecated)](#7-old-experiment-format-deprecated)
8. [Idle machine (GDB without experiment)](#8-idle-machine-gdb-without-experiment)
9. [Renode monitor, ucsim and tests](#9-renode-monitor-ucsim-and-tests)

---

## 1. Overview

```text
 BROWSER                          BACKEND (Node.js)                RENODE (simulation)                     FIRMWARE
 ───────                          ─────────────────                ───────────────────                     ────────

 UART panel of device "PC"
 (UartDevice.jsx)
 ┌──────────────────────────┐
 │ terminal window (xterm)  │──┐
 │ input line (UartInput)   │──┼─► UART WebSocket :3333 ─► TCP :3335+N ─► UartHostTerminal "hostN"
 │ settings (baud, format)  │  │   channel ?id=PC         uartBridge.js   (simulated PC, OWN setting)
 └──────────────────────────┘  │   (both directions)                     WriteChar → UartEncoder
                               │                                              │ edges (ns)
                               │                                              ▼
                               │                                         TivaUART "uartN"
                               │                                         RX pin configured?
                               │                                         decode with FIRMWARE ───► UARTx_DR_R
                               │                                         setting                   (main / ISR)
                               │
                               └─ settings only: control WebSocket :3334 { type: "uartconfig", id, baud, format }
                                                  → monitor "sysbus.uartN.hostN TerminalBaudRate / Format"
```

- **One device per UART**, defined by one element `{ "type": "uart", … }` in the experiment file.
- **One channel per device**: `ws://<host>:3333/?id=<device id>` → TCP port `3335 + N` of the
  device on UART N. Everything the user sends (keyboard in the terminal window, input line, preset
  buttons, hex bytes) and everything the device receives from the firmware goes over this channel.
- **The control WebSocket carries no characters**, only the device's setting (`uartconfig`).
- Terminal window and input line are switched on per device (`"terminal"`, `"input"`). They share
  the device, its setting and its line bookkeeping: keyboard and input line can never produce
  overlapping frames.

## 2. The UART device in the experiment JSON

```jsonc
{
  "type": "uart",
  "id": "PC",                    // required: name of the device (channel ?id=PC, panel title)
  "label": "UART0 – terminal",   // optional: subtitle of the panel
  "rx": "PA0", "tx": "PA1",      // required: RX/TX pins of the chip; they select the UART (UART0)
  "baud": 9600, "format": "7N1", // setting of THIS device (default 115200 8N1); changeable in the browser
  "terminal": true,              // terminal window: shows what the device receives, keyboard sends (default true)
  "input": true,                 // input line: text, CR, hex, history, preset buttons (default false)
  "buttons": ["leds +1+3"],      // input line: preset strings
  "cr": true,                    // input line: append CR (default true)
  "localEcho": true,             // terminal window: show sent characters locally (Tera Term "local echo")
  "crlf": true                   // terminal window: show a received CR as a new line
}
```

| Field | Effect in Renode | Effect in the browser |
|---|---|---|
| `rx`, `tx` | UART number N (pins: [EXPERIMENTS.md, UART pins](EXPERIMENTS.md#uart-pins)); `SetPins` unless UART0 on PA0/PA1 | – |
| `id` | – | channel `?id=…`, panel "UART monitor PC" / "UART input PC" |
| `baud`, `format` | start value of `hostN` (`$uartNBaud`, `$uartNFormat`) | settings row of the panel (changeable) |
| `terminal` | – (the device always receives) | terminal window on/off |
| `input`, `buttons`, `cr` | – | input line on/off and its options |
| `localEcho`, `crlf` | – | display options of the terminal window |

Rules (checked by `tools/check_experiment.js` and the backend):

- One device per UART; several devices per experiment (on different UARTs).
- At least one of `terminal` and `input` must be on.
- No `uart` element → the experiment has no UART device (note).

What the backend generates from it, for a device `PC` on UART0:

```text
.repl:  host0: UART.UartHostTerminal @ uart0
            baudRate: 9600
            format: "7N1"
.resc:  $uart0Baud?=9600   $uart0Format?="7N1"   $uart0Port?=3335
        sysbus.uart0.host0 TerminalBaudRate $uart0Baud
        sysbus.uart0.host0 Format $uart0Format
        sysbus.uart0.host0 ServeTcp $uart0Port
```

The backend sets `$uart0Baud`/`$uart0Format` to the setting chosen in the browser and `$uart0Port`
to `RENODE_UART_PORT + 0` before it loads the `.resc`.

## 3. Browser → firmware, station by station

Example: the user types `leds +1` into the input line of device "PC" and presses *Send* (Lab 4,
UART0, firmware 9600 7N1).

| # | Station | File | What happens | Data |
|---|---|---|---|---|
| 1 | Input line | `webconsole/frontend/src/components/UartInput.jsx` | Text → one byte per character (Latin-1), optional CR; or hex input `41 42 0x0D` → bytes (`uartHex.js`). No setting of the line here. | `6c 65 64 73 20 2b 31 0d` |
| 1′ | Terminal window (alternative) | `UartDevice.jsx` (xterm.js `onData`) | Typed keys → bytes. Same path from station 2 on. | bytes |
| 2 | Device channel | `UartDevice.jsx` → `ws://<host>:3333/?id=PC` | One WebSocket per device panel, binary frames. | bytes |
| 3 | UART bridge | `webconsole/backend/lib/uartBridge.js` | Finds the channel by `id` (without id: first device) and writes the bytes unchanged into its TCP connection. | bytes |
| 4 | TCP port of the device | `RENODE_UART_PORT + N` (3335 for UART0) | `UartHostTerminal.ServeTcp`, `ReadLoop` → `HandleTimeDomainEvent(WriteChar)` per byte | bytes |
| 5 | Simulated PC | `sim/models/UartHostTerminal.cs` (`WriteChar`) | Encodes each byte with **its own** `TerminalBaudRate`/`Format` (`UartEncoder`). The frame starts when the previous one has ended (`lineFreeNs`) and not before the receiver's `DecodedUntilNs`. | level changes with ns timestamps |
| 6 | Line | `sim/models/UartLine.cs` (`IUartLineEndpoint.LineEdges`) | Edges go to the UART the device is registered at (`hostN @ uartN`). | `SignalEdge[]` |
| 7 | Receiving UART | `sim/models/TivaUART.cs` | RX pin configured (GPIOAFSEL, GPIODEN, GPIOPCTL)? If not: nothing arrives, Diagnostics message. Otherwise: edges to the oscilloscope/signal stream (`uartN.rx`), then decoding in the middle of each bit with the **firmware's** IBRD/FBRD/LCRH. Wrong setting → wrong characters, FE/PE/BE. | RX FIFO entries (data + error bits) |
| 8 | Firmware | e.g. Lab 4 solution | Polls `UARTx_FR_R` (RXFE) or gets the RX/RT interrupt, reads `UARTx_DR_R`. | `'l' 'e' 'd' 's' …` |

The **setting** of the device takes a separate, small path: settings row → control WebSocket
`{ "type": "uartconfig", "id": "PC", "baud": 9600, "format": "7N1" }` → `controlBridge.js` →
monitor `sysbus.uart0.host0 TerminalBaudRate 9600` / `Format "7N1"`. Before the start (preview) it
is remembered via `POST /api/terminal` and applied through the `.resc` variables.

## 4. Firmware → browser

| # | Station | What happens |
|---|---|---|
| 1 | Firmware writes `UARTx_DR_R` | `TivaUART` encodes with the firmware's setting, checks the TX pin, puts the edges on the TX pin (oscilloscope) and to the registered device (`LineEdges`). |
| 2 | `UartHostTerminal` | Decodes with **its own** setting. Errors (framing, parity, break) are reported in the Diagnostics panel, including a hint when the firmware's and the device's settings differ. |
| 3 | Device channel | `ServeTcp` (TCP 3335+N) → `uartBridge.js` → every browser connected to `?id=<device>` (the last 16 KB are replayed to new clients). |
| 4 | Panel | Terminal window shows the bytes. A device with `"terminal": false` receives them too, but has no window to show them. |

## 5. Who sets baud rate and format?

| Device | Setting | Can be changed | Taken from the firmware? |
|---|---|---|---|
| `TivaUART` (the chip) | IBRD, FBRD, LCRH, CTL.HSE, CC | by the firmware | – (it *is* the firmware's setting) |
| UART device (`sysbus.uartN.hostN`) | `baud`/`format` of the `uart` element | in the settings row of its panel (`uartconfig`), also before the start | **no** |

Consequences, as on real hardware:

- Firmware 9600 7N1, device 115200 8N1: the firmware receives garbage or nothing; the LEDs of Lab 4
  do not react. Terminal window and input line of that device are affected alike.
- The firmware has not configured the UART (IBRD = 0, LCRH not written): it receives nothing. The
  device still sends correctly – it does not care about the firmware.

## 6. Examples

Check a file with `node tools/check_experiment.js sim/experiments/<id>.json`.

### 6.1 Terminal only (Lab 4)

```json
{ "type": "uart", "id": "PC", "rx": "PA0", "tx": "PA1", "baud": 9600, "format": "7N1",
  "localEcho": true, "crlf": true }
```

### 6.2 Terminal and input line on the same device (example1)

```json
{ "type": "uart", "id": "PC", "rx": "PD4", "tx": "PD5", "baud": 115200, "format": "8N1",
  "terminal": true, "input": true, "buttons": ["help", "status"] }
```

One panel with terminal window, input line and settings; one channel `?id=PC`.

### 6.3 Second device with input line only (e.g. a GPS module on UART3)

```json
{ "type": "uart", "id": "PC",  "rx": "PA0", "tx": "PA1" },
{ "type": "uart", "id": "GPS", "label": "GPS module (UART3, PA4 RX / PA5 TX)",
  "rx": "PA4", "tx": "PA5", "baud": 9600, "format": "8N1",
  "terminal": false, "input": true, "buttons": ["$GPGGA,123519,4807.038,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,*47"] }
```

Two panels, two channels (`?id=PC` → TCP 3335, `?id=GPS` → TCP 3338), two devices `host0`, `host3`.

### 6.4 Two terminals

```json
{ "type": "uart", "id": "PC",  "rx": "PA0", "tx": "PA1" },
{ "type": "uart", "id": "BT",  "label": "Bluetooth module HC-05 (UART2)", "rx": "PA6", "tx": "PA7",
  "baud": 38400, "format": "8N1", "terminal": true, "input": true }
```

## 7. Old experiment format (deprecated)

Experiment files written before 12/2026 describe the terminal as top-level `"uart"`, input lines as
elements `"uarttx"` and a target `"uartSend"`. They still run: the backend translates them into
`uart` elements and **warns** – in `tools/check_experiment.js` (`WARNING: DEPRECATED …`), in the
backend log and in the Diagnostics panel of the web console. Each warning shows the replacement.
Change such files as soon as possible.

| Old | Translated to |
|---|---|
| `"uart": { "rx", "tx", "baud", "format", "label", "localEcho", "crlf" }` | `{ "type": "uart", "id": "PC", …, "terminal": true }` (default PA0/PA1) |
| `{ "type": "uarttx", "rx", "tx", … }` on a UART that has a device | `"input": true` (+ `buttons`, `cr`) on that device |
| `{ "type": "uarttx", … }` on another UART | `{ "type": "uart", …, "terminal": false, "input": true }` |
| `"uartSend": { … }` | ignored |

## 8. Idle machine (GDB without experiment)

When no experiment runs and a GDB client starts the idle simulation, the idle platform
(`generated/idle.repl`, written by `server.js`) has a device `hostN` on **every** UART
(`sysbus.uartN.hostN`, TCP `RENODE_UART_PORT + N`) – the same names and ports as in an experiment.
The UART bridge opens the channels of the devices of the experiment selected in the preview and
gives those devices their setting, so the panels work as in a running experiment.

## 9. Renode monitor, ucsim and tests

```text
sysbus.uart0.host0 TerminalBaudRate 9600 # setting of the device
sysbus.uart0.host0 Format "7N1"
sysbus.uart0.host0 Send "leds +1"        # send as the device, like typing (for ucsim and tests;
sysbus.uart0.host0 SendChar 13           #   the web console sends over the TCP port)
```

There is deliberately **no** `Send` on the UART itself (`sysbus.uart0`): it would have to guess a
setting, and the only one available there is the firmware's. `sim/ucsim` therefore adds a device
`host0` (115200 8N1) on UART0.

