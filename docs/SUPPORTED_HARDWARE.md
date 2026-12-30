# Supported hardware

This document lists what the simulator models of the **TM4C1294NCPDT** (board **EK-TM4C1294XL**) and
where the simulation differs from the real chip. The platform is described in
[`sim/platforms/tm4c1294ncpdt.repl`](../sim/platforms/tm4c1294ncpdt.repl); the peripheral models are
in [`sim/models/`](../sim/models). Addresses, clock bits and IRQ numbers are taken from
`common/tm4c1294ncpdt.h` and are checked with `python3 tools/check_header.py`.

Reference: data sheet TM4C1294NCPDT (SPMS433). Chapter numbers below refer to it.

**Rule of thumb:** everything that the labs need (clock gating, GPIO, timers, UART, ADC, interrupts)
behaves like the data sheet at register level. The simulator is **not cycle-accurate**, and apart from
the ADC inputs it does not model the analogue side, the bus fabric or most of the "big" peripherals
(SSI, USB, Ethernet, …).
Where the firmware uses something that is not modelled or is misconfigured, the models print a warning
(web console: panel **Diagnostics**) instead of failing silently – on the board the program would simply
not work.

## 1. Platform `tm4c1294ncpdt.repl`

| Component | Renode name | Address | Model | Notes |
|---|---|---|---|---|
| CPU Cortex-M4F (with FPU) | `cpu` | – | Renode `CPU.CortexM` | `PerformanceInMips: 11` (≈ 16 MHz / 1.5 clocks per instruction) |
| NVIC | `nvic` | `0xE000E000` | Renode `IRQControllers.NVIC` | SysTick registers taken over by `TivaSysCtl.cs` (2.1) |
| Flash 1 MB | `flash` | `0x00000000` | Renode `Memory.MappedMemory` | loaded from the `.out`/ELF file |
| SRAM 256 KB | `sram` | `0x20000000` | Renode `Memory.MappedMemory` | |
| Bit-banding peripherals | `bbPeripherals` | `0x42000000` (32 MB) | Renode `Miscellaneous.BitBanding` | alias of `0x40000000…` |
| Bit-banding SRAM | `bbSram` | `0x22000000` (2 MB) | Renode `Miscellaneous.BitBanding` | alias of `0x20000000…` |
| System control (SYSCTL) | `sysctl` | `0x400FE000` | `TivaSysCtl.cs` | clock gating, system clock, IDs |
| GPIO ports A–H, J–N, P, Q (15 ports) | `gpioA` … `gpioQ` | `0x40058000` … `0x40066000` (AHB) | `TivaGPIOPort.cs` | |
| General-purpose timers 0–7 | `timer0` … `timer7` | `0x40030000` … `0x40035000`, `0x400E0000`, `0x400E1000` | `TivaTimer.cs` | |
| ADC 0–1 | `adc0`, `adc1` | `0x40038000`, `0x40039000` | `TivaADC.cs` | 4 sample sequencers each, inputs AIN0–19 shared |
| UART 0–7 | `uart0` … `uart7` | `0x4000C000` … `0x40013000` | `TivaUART.cs` (+ `UartLine.cs`) | UART0 = virtual COM port of the board |
| I2C 0–9 | `i2c0` … `i2c9` | `0x40020000` … `0x40023000`, `0x400C0000` … `0x400C3000`, `0x400B8000`, `0x400B9000` | `TivaI2C.cs` | master only |
| Oscilloscope (simulator only) | `scope` | `0xF0001000` (placeholder) | `Oscilloscope.cs` | not part of the chip, used by the web console |

Clock after reset: PIOSC = 16 MHz. The main oscillator (MOSC) of the board is set to 25 MHz.

### Interrupt assignment

`nvic@N` in the `.repl` file is the IRQ number, i.e. `INT_<name> − 16` (the `INT_` constants of the
header count the vector table entries).

| Peripheral | IRQ number(s) |
|---|---|
| GPIO A, B, C, D, E | 0, 1, 2, 3, 4 |
| GPIO F, G, H | 30, 31, 32 |
| GPIO J, K, L | 51, 52, 53 |
| GPIO M, N | 72, 73 |
| GPIO P0–P7 (P0 = summary), Q0–Q7 (Q0 = summary) | 76–83, 84–91 (per pin, see 2.3) |
| Timer 0A/0B, 1A/1B, 2A/2B | 19/20, 21/22, 23/24 |
| Timer 3A/3B, 4A/4B, 5A/5B | 35/36, 63/64, 65/66 |
| Timer 6A/6B, 7A/7B | 98/99, 100/101 |
| UART 0, 1, 2, 3–7 | 5, 6, 33, 56–60 |
| I2C 0, 1, 2, 3 | 8, 37, 61, 62 |
| I2C 4, 5, 6, 7, 8, 9 | 70, 71, 102, 103, 109, 110 |
| SysTick | exception 15 (Renode NVIC) |

## 2. Modelled peripherals

### 2.1 CPU, NVIC, memory (Renode built-ins)

**Modelled:** Cortex-M4F instruction set including FPU, NVIC with priorities, SysTick, flash and SRAM
with the sizes of the TM4C1294NCPDT, bit-banding for peripherals and SRAM (driverlib uses it, e.g. in
`SysCtlPeripheralEnable`).

**SysTick** (data sheet 3.1.1, registers 1–3) is modelled in `TivaSysCtl.cs`, because Renode's built-in
SysTick differs from the TM4C (it ignores `CLK_SRC`, reads `CLK_SRC = 1` after reset, reloads instead of
clearing on a write to `STCURRENT` and does not stop with `STRELOAD = 0`). Hooks on the NVIC registers
`STCTRL`/`STRELOAD`/`STCURRENT` implement: clock `CLK_SRC = 1` system clock (follows clock changes),
`CLK_SRC = 0` PIOSC/4 = 4 MHz; period `STRELOAD + 1`; `COUNT` set at 0 and cleared by reading `STCTRL`;
writing `STCURRENT` clears the counter and `COUNT` without an exception; `STRELOAD = 0` stops the
counter at the next wrap; `ENABLE = 0` holds the value.

**Limitations compared with the real hardware:**

- **Not cycle-accurate.** Renode counts instructions, not clock cycles. Every instruction takes
  1/`PerformanceInMips` ≈ 91 ns. Busy-wait loops (`for(i = 0; i < 5000000; i++)`, `SysCtlDelay`) only
  take roughly as long as on the board, pipeline effects, flash wait states and bus contention do not
  exist. Time measurement with timers or SysTick is reliable.
- **The CPU speed does not follow the system clock.** If the firmware switches to the PLL
  (e.g. `SysCtlClockFreqSet(120 MHz)`), the CPU in the simulator still executes about 11 million
  instructions per second.
- **Flash** is plain memory: there is no flash controller (no erase/program via `FMA`/`FMD`/`FMC`,
  no protection), and writes to the flash area do not cause a fault.
- **No ROM** at `0x01000000`: `ROM_*` functions of TivaWare do not exist in the simulation – link
  driverlib from flash instead.
- **Accesses to addresses without a model** (e.g. SSI, PWM) do not cause a bus fault; Renode logs them
  and reads 0.
- Low-power modes: `WFI` is supported (the CPU sleeps until the next interrupt, the web console shows
  awake/sleeping time). Sleep and deep-sleep clock gating (`SCGC*`/`DCGC*`) are only stored.

### 2.2 System control – `TivaSysCtl.cs`

**Modelled:**

- Clock gating: `RCGC*` (run mode), `SCGC*`/`DCGC*` (stored), `PR*` (peripheral ready).
- **`PR*` is set only some µs after `RCGC*`** (default 5 µs, `sysbus.sysctl PeripheralReadyDelayUs`;
  0 = at once). Until then the module counts as "without clock": reads return 0, writes are ignored and
  a warning "access … before the port/module is ready" is printed. A program without a wait loop on
  `PRGPIO`/`PRTIMER`/… therefore does not work in the simulator either. Clearing the `RCGC*` bit clears
  `PR*` at once.
- **Several modules switched on together** (in one write, or while another one is not ready yet) become
  ready one after the other, about 100 instructions apart (`sysbus.sysctl
  PeripheralReadyStaggerInstructions`, 0 = all at once). The module switched on first – in one write the
  lowest bit – takes longest. A wait loop that checks several `PR*` bits in one go with `!= 0` instead
  of `== mask` therefore ends too early, and the next access to a module that is not ready yet is
  ignored with a warning. Correct: `while ((SYSCTL_PRGPIO_R & mask) != mask) {}`.
- On the board the delay is only a few clock cycles (with `-O0` code a missing wait loop
  sometimes goes unnoticed there – the simulator is deliberately stricter).
- System clock calculated from `RSCLKCFG`, `PLLFREQ0`, `PLLFREQ1` (sources PIOSC 16 MHz, MOSC 25 MHz,
  LFIOSC, RTC oscillator); `ALTCLKCFG` (PIOSC, RTCOSC 32.768 kHz, LFIOSC). The UART baud rate, the
  timers (2.4) and SysTick with `CLK_SRC = 1` (2.1) use it and follow a change at once.
- `PLLSTAT.LOCK` and `RIS.PLLLRIS`/`MOSCPUPRIS` always read as 1, so that `SysCtlClockFreqSet()` does
  not hang.
- Identification `DID0`/`DID1` (TM4C129, revision A2).
- Reset push-button of the board (`sysbus.sysctl ResetMcu`): resets the CPU and all on-chip
  peripherals, keeps the flash contents.
- All other SYSCTL registers are stored and read back without a function.

**Limitations:**

- **Access to a peripheral without its clock:** reads return 0, writes are ignored and a warning is
  printed. On the board this causes a **bus fault** (`FaultISR`).
- **The PLL locks immediately**; `MEMTIM0` (flash/EEPROM wait states) has no effect.
- The CPU speed does not follow the system clock (see 2.1); only the peripherals do.
- Reset cause (`RESC`) is only stored; no brown-out, no watchdog reset, no MOSC failure detection.

### 2.3 GPIO ports A–Q – `TivaGPIOPort.cs` (data sheet chapter 10)

**Modelled:**

- `GPIODATA` with address mask (bits 9:2 of the address select the pins), `GPIODIR`, `GPIOAFSEL`,
  `GPIODEN`, `GPIOPUR`/`GPIOPDR` (setting one clears the other).
- Interrupts: `GPIOIS`, `GPIOIBE`, `GPIOIEV`, `GPIOIM`, `GPIORIS`, `GPIOMIS`, `GPIOICR` (edge and level).
- **Ports P and Q: one interrupt per pin** (10.3.2.1, table 2-9: `INT_GPIOP0…7`, `INT_GPIOQ0…7`) and
  `GPIOSI` (register 25): `SUM = 1` – every pin on its own vector; `SUM = 0` (reset) – vector P0/Q0 is
  the summary interrupt (OR of all pins), the pin interrupts 1–7 still become pending and must be
  disabled in the NVIC (`DISn`) as the data sheet says. `GPIOSI` only exists on P and Q.
- `GPIOLOCK`/`GPIOCR`: commit protection of PC0–3 (JTAG/SWD), PD7 and PE7.
- Data sheet behaviour of the input: an input is only read with `DEN = 1`; an input that nobody
  drives and that has no pull-up/pull-down reads as 0.
- A pin only drives as an output with `DIR = 1`, `DEN = 1`, `AFSEL = 0`. With `AFSEL = 1` and the
  right `GPIOPCTL` value a peripheral model can take the pin over (UART TX/RX, timer CCP).
- Resistors on the board (e.g. the pull-ups of buttons) are set by the experiment.
- Strict checks (warnings): input read with `DEN = 0`, floating input read, output written with
  `DEN = 0`, interrupt enabled with `DEN = 0`, protected pin changed without unlock.

**Limitations:**

- **Only digital levels** for the digital side: 0, 1 or "floating". No rise times, no drive strength
  (`GPIODR2R/4R/8R/12R`), no open-drain (`GPIOODR`), no slew rate – these registers are only stored.
  For the ADC a pin can carry a voltage (`SetAnalogInput`, see 2.8); `GPIOAMSEL` is evaluated by the
  ADC.
- A floating input reads as a deterministic 0; on the board it is undefined.
- `GPIOPCTL` is only evaluated by the peripherals that use pins (UART, timer CCP). All other
  alternate functions (SSI, I2C, PWM, …) have no effect on the pins.
- `GPIOADCCTL` (ADC trigger, 10.3.2.2) is modelled: an interrupt event of a pin with `GPIOIM` and
  `ADCEN` set sends one trigger pulse to the ADC (edge: per edge, level: once when it becomes active;
  PB4 also triggers while `GPIOADCCTL` of port B is 0, legacy mode).
- No `GPIODMACTL` (µDMA trigger), no wake-up from hibernation.
- Push buttons in the web console do not bounce, so debouncing code cannot be tested.

### 2.4 General-purpose timers 0–7 – `TivaTimer.cs` (data sheet chapter 13)

**Modelled (per half A/B):**

- `GPTMCFG = 0x0` (32 bit, timer A only), `0x1` (RTC) and `0x4` (16 bit, A and B separately).
- **Clock (13.3.2):** the system clock, or with `GPTMCC.ALTCLK = 1` the clock selected in `ALTCLKCFG`
  (PIOSC, RTCOSC, LFIOSC). A clock change (PLL, `ALTCLKCFG`, `GPTMCC`) takes effect at once, also for
  a running timer. With ALTCLK, `TnR`/`TnV`/`RTCPD` read "the current count − 1" (registers 18–22).
- One-shot and periodic mode, counting down and up (`TnCDIR`), 16-bit prescaler (`TnPR`) as in
  table 13-4, `TnR`/`TnV`, reload behaviour with `TnILD`, match (`TnMIE`/`TnMRIS`, `TnMRSU`).
- Timer compare action on the CCP pin (`TCACT`).
- PWM mode (16 bit, 24-bit counter `TnPR:TnILR`, `TnPWML`, `TnPLO`, PWM interrupts with `TnEVENT`).
- Input edge-time capture (16 bit, `TnMR = 0x3`, `TnCMR = 1`) on the CCP pin.
- **Input edge-count** (13.3.3.3, table 13-7, figure 13-2; `TnMR = 0x3`, `TnCMR = 0`): edges on the CCP
  pin count the 24-bit counter `TnPR:TnILR` down (stops at the match, reloads, clears `TnEN`) or up
  (to the match, then from 0 again); match → `CnMRIS` and ADC trigger `CnMADCEN`.
- **RTC mode** (13.3.3.2, table 13-6): 32-bit up-counter at 1 Hz from the 32.768-kHz clock on the CCP0
  pin (`RTCPD` counts the predivider), first start from 0x1, `GPTMTAILR` loads the counter, match with
  `GPTMTAMATCHR` → `RTCRIS` (and ADC trigger `RTCADCEN`), rollover to 0. The simulator assumes the
  32.768-kHz clock is connected to the CCP0 pin (`sysbus.timerN RtcClockHz`, default 32768, 0 = no
  clock); the pin must be configured as `TnCCP0`, otherwise the RTC does not count (warning).
- **Wait-for-trigger** (13.3.4, `TnWOT`, one-shot/periodic/PWM): the timer waits after `TnEN` for the
  time-out of its predecessor in the daisy chain (16-bit timer A → timer B of the same module, otherwise
  → timer A of the next module, timer 7 → timer 0).
- **Periodic snapshot** (`TnSNAPS`): at the time-out `TnR`/`TnPS` hold the counter and prescaler,
  `TnV` keeps running.
- **`GPTMSYNC`** (13.3.5, table 13-10; module 0 only, write-only): time-out action (reload) of the
  selected timers without an interrupt.
- Writing `GPTMTnV` loads the counter (16 bit: bits 15:0 only); `GPTMTBR`/`TBV` in 32-bit modes show
  the upper 16 bits of timer A; `GPTMPP = 0x70`.
- Interrupts `GPTMIMR`/`RIS`/`MIS`/`ICR` (time-out, match, capture event, capture match, RTC), `TnCINTD`.
- CCP pins as in table 13-2 (`GPIOPCTL = 3`), found automatically.
- ADC trigger (13.3.7): `TnOTE` in `GPTMCTL` together with an event in `GPTMADCEV` (time-out,
  match, capture event, capture match, RTC) triggers the ADC (`ADCEMUX = 0x5`). As on the TM4C129, `TnOTE` alone does
  **not** trigger (warning).
- Clock gating via `RCGCTIMER`.
- Strict checks (warnings): configuration changed while the timer runs, reserved modes or bits,
  values too large for 16-bit mode, timer started with `TnILR = 0`, CCP mode without a CCP pin,
  `TnWOT`/`TnSNAPS` in a mode where they do nothing, `GPTMSYNC` outside module 0.

**Limitations:**

- **Not modelled:** µDMA (`GPTMDMAEV`, DMA done interrupts; warning), `TnSTALL`/`RTCEN` (only matter
  while a debugger halts the CPU), the ALTCLK synchronisation limits (13.3.2: events at least
  4 ALTCLK + 2 system clocks apart), the minimum pulse width for edge detection (two clock periods).
- Time resolution is one Renode quantum (10 µs in the lab environments); interrupts are therefore
  delivered up to one quantum later than on the board.

### 2.5 UART 0–7 – `TivaUART.cs`, `UartLine.cs` (data sheet chapter 16)

**Modelled:**

- `UARTDR` with error bits (FE, PE, BE, OE), `UARTRSR`/`UARTECR`, `UARTFR`, `UARTIBRD`/`UARTFBRD`,
  `UARTLCRH` (format, FIFO, break), `UARTCTL` (all bits), `UARTCC` (system clock, or 0x5 = the clock
  in `ALTCLKCFG`, register 18), `UARTIFLS`, `UARTPP` per UART (register 17), peripheral and PrimeCell
  ID registers.
- Transmit and receive FIFO with 16 characters (or 1 character with `FEN = 0`), overrun.
- Interrupts (16.3.9, register 11): RX when the receive FIFO **reaches** the level (`RXIC` clears it
  until the level is reached again), **RX time-out** after 32 bit periods (`HSE`: 64) without a new
  character while the FIFO is not empty – visible only with `RTIM` –, TX (with `EOT`), **EOTRIS**
  (the last stop bit has left), OE, FE, PE, BE, 9BIT, modem (RI, CTS, DCD, DSR on every change).
- **9-bit mode** (16.3.7, `UART9BITADDR`/`UART9BITAMASK`): the 9th bit replaces the parity bit;
  sending with 9th bit 0, or 1 (address) with sticky odd parity (`PEN`, `SPS`, `EPS = 0`); receiving
  without parity: an address byte that matches `ADDR` under `MASK` sets `9BITRIS` and lets the following
  data bytes into the FIFO, otherwise they are dropped. The address byte itself is not stored (the data
  sheet only mentions "the subsequent data bytes").
- **Modem signals** (16.3.6, table 16-1, active low): UART0/1 RTS, CTS, DTR, DSR, DCD, RI; UART2–4 RTS,
  CTS – on the pins of table 16-1 (`GPIOPCTL` 1 or 2). Inputs → `UARTFR` and modem interrupts; outputs
  `RTS` (`UARTCTL.RTS`, or with `RTSEN` asserted while the receive FIFO is below its level) and `DTR`.
  `CTSEN`: characters are only sent while CTS is asserted.
- **IrDA SIR** (16.3.4, `UARTILPR`): 0 bits as HIGH pulses of 3/16 bit period (`SIRLP`: 3 periods of
  IrLPBaud16 = system clock / `ILPDVSR`), idle LOW; the receiver turns LOW pulses of at least one
  IrLPBaud16 period into 0 bits. In loopback the pulses arrive inverted, as through an IR transmitter
  and receiver. `ILPDVSR = 0`: no IrLPBaud16, nothing is received (warning).
- **ISO 7816** (16.3.5, `SMART`): always 2 stop bits (`STP2` ignored), `HSE` has no effect on the baud
  clock; warning without 8 data bits and even parity.
- **The line is simulated as signal edges with time stamps**: the bit time follows from IBRD/FBRD,
  HSE and the UART clock; `TXFF`, `TXFE` and `BUSY` follow the timing of the frame. The receiver
  samples in the middle of each bit with its own baud rate – a wrong baud rate or format produces
  wrong characters and framing/parity errors as on the board.
- IBRD/FBRD only take effect after the next write to `UARTLCRH` (16.3.2).
- **UART0** checks that PA0/PA1 are switched to U0RX/U0TX (`AFSEL`, `DEN`, `PCTL = 1`); the PC
  terminal of the web console is connected there. The edges appear on the pins and on the oscilloscope.
- Characters for the firmware always come from the device at the other end of the line (UART device,
  experiment element `uart`; in `ucsim` `host0` on UART0), with that device's own baud rate and
  format – never the firmware's. From the Renode monitor: `sysbus.uart0.host0 Send "…"`,
  `sysbus.uart0.host0 SendChar 13`. They arrive on the RX line as timed edges and
  pass pin check and decoder exactly like characters from a real peer
  ([UART_DATAFLOW.md](UART_DATAFLOW.md)).
- Clock gating via `RCGCUART`.

**Limitations:**

- **UART1–7 have no pins by default.** Without `SetPins` (set by the experiment, e.g.
  `sysbus.uart3 SetPins "PJ1" "PJ0"`) they do not check `AFSEL`/`PCTL` and are not connected to a
  pin; they can be connected to a Renode terminal.
- **Not modelled:** µDMA (`UARTDMACTL`); in ISO 7816 mode the bit clock on UnTx, the half-duplex line
  on UnRx and the NACK of the card (abort of the transmission); the IrDA half-duplex restriction and
  the 10-ms receiver set-up time; the modem signals in loopback (they always come from the pins).
  `UARTCC` must be 0x0 or 0x5.
- No electrical effects (no line noise, no level converter); the edges are exact to 1 ns.

### 2.6 I2C 0–9 – `TivaI2C.cs` (data sheet chapter 18)

**Modelled:**

- Master registers `I2CMSA`, `I2CMCS`, `I2CMDR`, `I2CMTPR`, `I2CMIMR`, `I2CMRIS`, `I2CMMIS`,
  `I2CMICR`, `I2CMCR`, `I2CMBMON`.
- Single-byte transfers (transmit/receive) with START, RUN, STOP, ACK and repeated start.
- Address NACK when no device answers (`MCS.ERROR` + `MCS.ADRACK`).
- Master interrupt after each command.
- Devices are attached in the experiment with their 7-bit address, e.g.
  `oled: Video.SSD1306I2C @ i2c0 0x3C`.
- Clock gating via `RCGCI2C`.

**Limitations:**

- **Master mode only** – no slave registers (`I2CSOAR`, `I2CSCSR`, …).
- **No bus timing**: a command finishes immediately, `I2CMTPR` (SCL frequency) has no effect. The
  first read of `MCS` after a command still returns `BUSY = 1`, so that the usual wait loops
  (erratum workaround: wait for BUSY = 1, then BUSY = 0) do not hang.
- **The pins are neither checked nor driven**: `AFSEL`/`PCTL`/`ODR` of PB2/PB3 are not evaluated, the
  oscilloscope shows no I2C activity, and the missing pull-ups of the bus are not noticed.
- **Not modelled:** FIFO and burst mode (`I2CMBLEN`, `I2CFIFO*`), µDMA, glitch filter, high-speed mode,
  clock-low time-out (`I2CMCLKOCNT`), arbitration lost (only one master), quick command, SMBus
  features.

### 2.7 Oscilloscope (simulator only) – `Oscilloscope.cs`

Not part of the chip. Records the level of up to 16 pins as a probe would see it (driven output,
externally driven input, pull-up/pull-down or floating) with virtual time and 1 µs resolution. Only
digital levels, no analogue voltages.

### 2.8 ADC0/ADC1 – `TivaADC.cs` (data sheet chapter 15)

**Modelled:**

- Four sample sequencers per module (8/4/4/1 steps) with `ADCSSMUXn`, `ADCSSEMUXn` (AIN0–AIN19),
  `ADCSSCTLn` (`Dn` differential, `ENDn`, `IEn`, `TSn` temperature sensor), `ADCSSOPn`/`ADCSSDCn`
  (result to the FIFO or to a digital comparator) and `ADCSSTSHn`. Missing `END`: warning, the
  sequence ends after the last step.
- Result FIFOs with `ADCSSFSTATn` (head/tail pointer, EMPTY, FULL), overflow (`ADCOSTAT`, the new
  value is dropped) and underflow (`ADCUSTAT`, the read returns 0, the pointers do not move).
- Triggers (`ADCEMUX`): processor (`ADCPSSI`), GPIO (`GPIOADCCTL`), timer (`TnOTE` + `GPTMADCEV`),
  never (0xE, also blocks `ADCPSSI`) and always (0xF, continuous sampling). A trigger is stored once
  and only accepted while `ASENn = 1`. `SYNCWAIT`/`GSYNC` start the sequences of both modules together.
- Priorities (`ADCSSPRI`): when the converter is free, the waiting sequence with the lowest priority
  value starts; a running sequence finishes first. A high-priority continuous sequencer starves the
  others, as described in 15.3.2.4.
- Timing: one result takes 2^AVG · (NSH + 12) ADC clocks, plus the pause of `ADCPC` (16/48/112 clocks)
  between conversions and `ADCSPC.PHASE` clocks when starting from idle. `ADCACTSS.BUSY`.
- ADC clock from `ADC0_CC_R` (for both modules): PLL VCO / (CLKDIV + 1), ALTCLK (PIOSC 16 MHz → 1 Msps)
  or MOSC (25 MHz). **PLL handshake (15.3.2.7):** the TM4C129 only takes over the clock setting while
  the PLL runs. Without it nothing is converted (BUSY stays 1, no result, warning). It works if the PLL
  is on (e.g. system clock from the PLL) or if `ADC0_CC_R` was written while the PLL was on – the
  sequence from the lab slides:
  ```c
  SYSCTL_PLLFREQ0_R |= SYSCTL_PLLFREQ0_PLLPWR;    // PLL power
  while (!(SYSCTL_PLLSTAT_R & 0x01));             // until the PLL has locked
  ADC0_CC_R |= ADC_CC_CS_PIOSC;                   // PIOSC for the ADC sampling clock
  SYSCTL_PLLFREQ0_R &= ~SYSCTL_PLLFREQ0_PLLPWR;   // PLL power off
  ```
- Conversion: single-ended `code = 4096 · V / VREFP` (0…0xFFF), differential (pairs 0–9)
  `0x800 + 2048 · (V(2i) − V(2i+1)) / VREFP`, temperature sensor `VTSENS = 2.7 − (T + 55) / 75`
  (25 °C → 2027). `VREFP` = VDDA 3.3 V or VREFA+ (`ADCCTL.VREF`, for both modules). Hardware averaging
  `ADCSAC` (2…64×).
- Inputs: the voltage at the pin – in the web console a slider per potentiometer (experiment element
  `analog`, e.g. experiment `example4`), in the monitor `sysbus.adc0 SetVoltage <AIN> <volts>`, or
  `sysbus.gpioE SetAnalogInput 3 1.65`). Converted only with `GPIOAMSEL = 1` (otherwise 0 and a
  warning); warning with `GPIODEN = 1`. A pin without an analogue source gives its digital level
  (0 V / 3.3 V), an open pin 0 V (warning). Chip temperature: `sysbus.sysctl ChipTemperature 40`.
- Interrupts `ADCRIS`/`ADCIM`/`ADCISC`, one IRQ per sequencer (`INT_ADCnSS0…3`); the digital
  comparator interrupt (`INRDC`) on the line selected with `DCONSSn` (more than one: masked).
- Eight digital comparators (`ADCDCCTLn`, `ADCDCCMPn`, `ADCDCISC`, `ADCDCRIC`) with low/mid/high band
  and the modes Always, Once, Hysteresis Always, Hysteresis Once (figures 15-12…15-14).
- `ADCPP`/`ADCPC`/`ADCCC` with their reset values, clock gating via `RCGCADC`.
- Strict checks (warnings): configuration written while the sequencer is enabled, equal priorities,
  reserved values (`TSHn`, `ADCPC`, `ADCSAC = 7`, `EMn`), AIN20+, temperature sensor with `TSH < 0x4`,
  `ADC1_CC_R` written (has no effect), system clock below the ADC clock.

**Limitations:**

- **No µDMA** (`ADENn`, `DMAMASKn` are stored, `DMAINRn` never becomes 1), no analogue comparator or
  PWM triggers (`ADCEMUX` 0x1–0x3, 0x6–0x9), `ADCTSSEL` is only stored, the comparator trigger output
  (`CTE`) has no target.
- **Ideal converter**: no offset, gain or linearity errors, no noise (optional: `sysbus.adc0 NoiseLsb 2`),
  no source resistance (`RS` from tables 15-4/15-5). The input voltage is taken at the end of a
  conversion.
- Time resolution: Renode advances virtual time in 1 µs steps, so short conversion times are exact only
  on average (a sequence of 8 × 268 clocks is exact to the clock).
- Two contradictions in the data sheet: the band limits of `CIC` and `CTC` differ – the model uses
  low < COMP0 ≤ mid < COMP1 ≤ high for both; `ADCISC.DCINSSn` is listed as RO but described as
  clearable – the model derives it from `ADCDCISC` (clear the comparator interrupt there).

## 3. Not modelled peripherals of the TM4C1294NCPDT

These blocks of the chip are **not** in the platform. Accesses to their addresses are logged by Renode
and read as 0; they never cause a bus fault.

| Peripheral (data sheet chapter) | Comment |
|---|---|
| analogue comparators (23) | also missing as a trigger for the ADC |
| SSI0–3 / QSSI (17) | |
| PWM module M0PWM (20), QEI0 (21) | PWM is possible with the GPTM PWM mode (2.4) |
| CAN0/1 (22), USB (24), Ethernet MAC + PHY (25) | |
| EPI (11) | |
| µDMA (9) | also missing for UART/timer/ADC transfers |
| Watchdog timers 0/1 (16) | a watchdog reset never happens |
| Hibernation module and RTC (7) | including VDD3ON, wake pin |
| Internal memory: flash controller, EEPROM (8) | flash cannot be programmed by firmware |
| CRC module, AES, DES, SHA/MD5 (crypto) | |
| ROM with TivaWare driverlib (`0x01000000`) | use driverlib from flash |
| MPU, debug/trace (ITM, DWT, ETM, TPIU) | debugging with GDB works through Renode, not via the debug registers |
| JTAG/SWD, NMI pin, reset pin of the chip | the board reset button is simulated (2.2) |

## 4. Devices outside the chip (experiments)

These models are not part of the `.repl` platform. Each experiment of the web console attaches them
in its own platform description ([EXPERIMENTS.md](EXPERIMENTS.md), [LABS.md](LABS.md)).

| Model | Device | Connected via | Main limitation |
|---|---|---|---|
| `WebSocketBridge.cs` | LEDs D1–D4 etc. in the browser | GPIO | – |
| `UartHostTerminal.cs` | PC terminal at the virtual COM port | UART0 (signal edges) | – |
| `SSD1306I2C.cs` | OLED display 128×64 | I2C | no scrolling, contrast, display offset; refreshed 10×/s |
| `MaxBotixI2C.cs` | ultrasonic sensor MaxBotix MB1242 | I2C | measurement finishes immediately |
| `HcSr04.cs` | ultrasonic sensor HC-SR04 | GPIO (trigger/echo) | timing like the real module |
| `KeypadMatrix.cs`, `HexKeypad.cs` | keypad 4×3 / hex keypad 4×4 | GPIO matrix | keys do not bounce |
| `BcdDisplay.cs` | 7-segment display with BCD decoder | GPIO | – |
| `PendulumDisplay.cs` | LED pendulum (HAW) | GPIO (8 LEDs, sync) | ideal sine oscillation, no damping |
| `TiCioConsole.cs` | CCS console (`printf`) | Renode hook on `C$$IO$$` | `scanf()` reads nothing |

## 5. Summary of the most important differences

| Topic | Board | Simulator |
|---|---|---|
| Access to a peripheral without clock | bus fault | reads 0, writes ignored, warning |
| Wait for `PR*` after `RCGC*` | necessary | necessary (`PR*` is set some µs after `RCGC*`; accesses before that are ignored with a warning) |
| Timing of busy-wait loops | depends on clock and flash wait states | ≈ 11 million instructions/s, independent of the system clock |
| Timer and SysTick after switching to the PLL | run at the system clock | run at the system clock (correct) |
| UART baud rate after switching to the PLL | system clock | system clock (correct) |
| Floating input | undefined | reads 0, warning |
| Analogue properties (voltages, drive strength, rise times) | real | only 0, 1, floating |
| Push buttons | bounce | do not bounce |
| I2C | bus timing, pins, pull-ups | immediate, no pins |
| Time resolution of interrupts | one clock cycle | one Renode quantum (10 µs in the labs) |
| ADC: PLL handshake for `ADC0_CC_R` | necessary | necessary (otherwise no conversion) |
| ADC accuracy | offset/gain/INL, noise | ideal converter (optional noise) |
| SSI, PWM module, USB, Ethernet, … | available | not available |
