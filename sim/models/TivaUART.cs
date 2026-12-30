// UART des TM4C1294 (UART0..7, je 4 KB, ARM-PrimeCell-PL011-ähnlich).
//
// Modelliert:
//  * DR (Senden/Empfangen mit Fehlerbits FE/PE/BE/OE), RSR/ECR, FR (Flags), IBRD/FBRD/LCRH
//    (Baudrate, Format, BRK), CTL (UARTEN/TXE/RXE/HSE/EOT/LBE), CC (Taktquelle), IFLS
//  * Sende- und Empfangs-FIFO 16 Zeichen (LCRH.FEN=1) bzw. 1 Zeichen (FEN=0), Overrun-Fehler
//  * Interrupts (Datenblatt 16.3.9, Register 11): RX beim Erreichen der Schwelle nach IFLS (Übergang;
//    RXIC löscht, bis die Schwelle erneut erreicht wird), RT (Empfangs-FIFO nicht leer und 32 Bitzeiten
//    – mit HSE 64 – kein neues Zeichen; nur sichtbar mit UARTIM.RTIM), TX (Füllstand nach IFLS bzw. Ende
//    der Übertragung mit CTL.EOT), EOT (EOTRIS: letztes Bit hat den Serialisierer verlassen), OE, FE,
//    PE, BE, 9BIT, Modem (RI, CTS, DCD, DSR bei jeder Pegeländerung) -> IRQ zum NVIC
//  * 9-Bit-Modus (16.3.7, UART9BITADDR/UART9BITAMASK): 9. Bit an der Stelle der Parität; Senden mit 9.
//    Bit = 0, mit Sticky-Parität ungerade (PEN, SPS, EPS = 0) = 1 (Adresse). Empfang ohne Parität:
//    Adressbyte (9. Bit = 1) mit (Byte & MASK) == (ADDR & MASK) -> 9BITRIS, die folgenden Datenbytes
//    (9. Bit = 0) kommen in den FIFO; sonst werden sie verworfen. Das Adressbyte selbst kommt nicht in
//    den FIFO (Datenblatt: "the subsequent data bytes ... are stored in the FIFO").
//  * Modemsignale (16.3.6, UARTFR, UARTCTL): UART0/1 RTS, CTS, DTR, DSR, DCD, RI; UART2-4 RTS, CTS.
//    Pins nach Tabelle 16-1 (GPIOPCTL 1 bzw. 2), aktiv LOW. Eingänge -> UARTFR und Modem-Interrupts;
//    Ausgänge RTS (CTL.RTS bzw. mit RTSEN: aktiv, solange der Empfangs-FIFO unter der Schwelle liegt)
//    und DTR (CTL.DTR). CTSEN: gesendet wird nur, solange CTS aktiv ist (ein Zeichen, das schon läuft,
//    wird fertig).
//  * IrDA SIR (16.3.4, UARTILPR): Senden: jedes 0-Bit als HIGH-Puls von 3/16 Bitzeit (SIRLP: 3 Takte
//    IrLPBaud16 = Systemtakt / ILPDVSR), Ruhepegel LOW. Empfang: LOW-Pulse (ab einer Periode
//    IrLPBaud16) werden zu 0-Bits. Loopback (LBE) mit SIREN: der Sendepuls kommt invertiert (wie über
//    einen IR-Sender/Empfänger) in den SIR-Dekoder. ILPDVSR = 0: keine IrLPBaud16-Pulse, kein Empfang.
//  * ISO 7816 (16.3.5, CTL.SMART): 8 Datenbits mit der Parität aus LCRH, immer 2 Stoppbits (STP2 ohne
//    Wirkung), HSE ohne Wirkung auf den Baud-Takt. Nicht modelliert: Bittakt auf UnTx, Halbduplex auf
//    UnRx und NACK der Karte (Abbruch der Übertragung).
//  * UARTCC = 0x5: Takt aus ALTCLKCFG (PIOSC, RTCOSC, LFIOSC). UARTPP je UART (Register 17).
//  * Clock-Gating über RCGCUART (Offset 0x618)
//  * Peripheral-/PrimeCell-ID-Register wie im Datenblatt
//
// Leitung (sim/models/UartLine.cs): Gesendet wird ein Signal aus Flanken mit Zeitstempel in ns.
// Die Bitdauer ergibt sich aus IBRD/FBRD, CTL.HSE und dem UART-Takt (CC: Systemtakt aus
// TivaSysCtl oder PIOSC 16 MHz). Ein Zeichen braucht also so lange wie auf der Hardware: TXFF,
// TXFE und BUSY in FR folgen dem zeitlichen Ablauf. Empfangen wird ebenso aus Flanken: der
// Empfänger tastet in der Bitmitte ab, gemessen ab der fallenden Flanke des Startbits und mit
// SEINER eingestellten Baudrate. Falsche Baudrate oder falsches Format ergeben falsche Zeichen,
// Framing- und Paritätsfehler wie an der echten Hardware.
//
// Gegenstelle: ein Endpunkt (IUartLineEndpoint), der unter dem UART registriert wird, z. B.
//   host: UART.UartHostTerminal @ uart0      (PC mit Terminalprogramm, siehe UartHostTerminal.cs)
// Ohne Gegenstelle gibt der UART jedes Zeichen am Ende seines Frames als Byte aus
// (CharReceived), ein direkt verbundenes Renode-Terminal funktioniert also weiter.
//
// Pins: Mit pinPort/txPin/rxPin/pinFunction (z. B. gpioA, 1, 0, 1 für PA1 = U0TX, PA0 = U0RX)
// prüft der UART, ob die Pins per AFSEL/DEN/PCTL wirklich ihm gehören. Sonst erscheinen die
// Flanken nicht auf der Leitung bzw. erreichen den Empfänger nicht (mit einer Warnung).
// Andere Pins (der Chip erlaubt je UART bestimmte, z. B. U3 an PA4/PA5 oder PJ0/PJ1; TX und RX dürfen
// an verschiedenen Ports liegen) setzt der Versuch im Startskript:
//   sysbus.uart3 SetPins "PJ1" "PJ0"      TX, RX (Funktion pinFunction, auf dem TM4C1294 immer 1)
//   sysbus.uart3 Pins                     -> "TX=PJ1 RX=PJ0"
//
// Strenge Prüfung wie auf dem Board (Warnungen erscheinen in der Web-Konsole unter "Diagnose"):
//  * Datenblatt 16.3.2: IBRD/FBRD gelten erst nach dem nächsten Schreiben von UARTLCRH;
//    IBRD = 0 ist ungültig. Änderungen an IBRD/FBRD/LCRH bei UARTEN = 1 werden gemeldet.
//  * Passt Baudrate (mehr als BaudTolerance daneben) oder Format nicht zur Gegenstelle
//    (z. B. UartHostTerminal), wird das einmal je Konfiguration gemeldet. Was dabei ankommt,
//    ergibt sich aus der Abtastung der Flanken (Zeichensalat, Framing-/Paritätsfehler).
//  * CC muss 0x0 oder 0x5 sein; SIREN ohne ILPDVSR; SMART ohne 8 Datenbits/gerade Parität.
//
// Pinpegel: Mit pinPort/txPin/rxPin übernimmt der UART die Pins (Ruhepegel HIGH) und legt die Flanken
// von TX und RX auch auf die Pads (TivaGPIOPort.AlternateOutput) – der Tastkopf des Oszilloskops
// (models/Oscilloscope.cs) sieht dort dieselben Rahmen.
//
// Anzeige (Oszilloskop der Web-Konsole):
//   sysbus.uart0 GetEdges   -> "SE:uart0.tx:..." und "SE:uart0.rx:..." (Format in UartLine.cs,
//                              SignalRecorder.Format), durch ein Leerzeichen getrennt
//   sysbus.uart0 LineBaudRate / FrameFormat -> aktuelle Einstellung (z. B. 115190.8 / "8N1")
using System;
using System.Collections.Generic;
using System.Globalization;
using Antmicro.Renode.Core;
using Antmicro.Renode.Core.Structure;
using Antmicro.Renode.Exceptions;
using Antmicro.Renode.Logging;
using Antmicro.Renode.Peripherals.Bus;
using Antmicro.Renode.Peripherals.GPIOPort;
using Antmicro.Renode.Peripherals.Miscellaneous;

namespace Antmicro.Renode.Peripherals.UART
{
    public class TivaUART : UARTBase, IDoubleWordPeripheral, IKnownSize, IUartLineEndpoint
    {
        // clockBit: Bit in RCGCUART (UART0 = 0 ... UART7 = 7)
        public TivaUART(IMachine machine, TivaSysCtl sysCtl, int clockBit, TivaGPIOPort pinPort = null,
                        int txPin = -1, int rxPin = -1, uint pinFunction = 1) : base(machine)
        {
            this.sysCtl = sysCtl;
            this.clockBit = clockBit;
            this.ownMachine = machine;
            this.txPort = txPin >= 0 ? pinPort : null;
            this.rxPort = rxPin >= 0 ? pinPort : null;
            this.txPin = txPin;
            this.rxPin = rxPin;
            this.pinFunction = pinFunction;
            clock = new VirtualClock(machine);
            name = "uart" + clockBit;
            txRecorder = new SignalRecorder(name + ".tx", true);
            rxRecorder = new SignalRecorder(name + ".rx", true);
            decoder = new UartLineDecoder(() => ReceiveFormat());
            IRQ = new GPIO();
            Reset();
            if(txPort != null) txPort.RegisterAlternateOutput(txPin, (int)pinFunction, true);
            if(rxPort != null) rxPort.RegisterAlternateOutput(rxPin, (int)pinFunction, true);
        }

        // TX- und RX-Pin festlegen, z. B. SetPins "PJ1" "PJ0" (Port A-Q, Pin 0-7; "" = ohne Pin)
        public void SetPins(string tx, string rx)
        {
            TivaGPIOPort newTxPort, newRxPort;
            int newTx, newRx;
            ParsePin(tx, out newTxPort, out newTx);
            ParsePin(rx, out newRxPort, out newRx);
            if(txPort != null) txPort.ReleaseAlternateOutput(txPin, (int)pinFunction);
            if(rxPort != null) rxPort.ReleaseAlternateOutput(rxPin, (int)pinFunction);
            txPort = newTxPort;
            txPin = newTx;
            rxPort = newRxPort;
            rxPin = newRx;
            if(txPort != null) txPort.RegisterAlternateOutput(txPin, (int)pinFunction, true);
            if(rxPort != null) rxPort.RegisterAlternateOutput(rxPin, (int)pinFunction, true);
            txPinWarned = rxPinWarned = false;
        }

        public string Pins
        {
            get { return "TX=" + (txPort != null ? PinName(txPort, txPin) : "-") + " RX=" + (rxPort != null ? PinName(rxPort, rxPin) : "-"); }
        }

        private void ParsePin(string name, out TivaGPIOPort port, out int pin)
        {
            port = null;
            pin = -1;
            if(string.IsNullOrEmpty(name)) return;
            if(name.Length != 3 || name[0] != 'P' || name[2] < '0' || name[2] > '7')
            {
                throw new RecoverableException("Pin name like \"PJ1\" expected: " + name);
            }
            IPeripheral p;
            if(!ownMachine.TryGetByName("sysbus.gpio" + name[1], out p) || !(p is TivaGPIOPort))
            {
                throw new RecoverableException("GPIO port " + name[1] + " does not exist: " + name);
            }
            port = (TivaGPIOPort)p;
            pin = name[2] - '0';
        }

        public long Size { get { return 0x1000; } }

        public GPIO IRQ { get; private set; }

        public override Bits StopBits { get { return (lcrh & LcrhStp2) != 0 ? Bits.Two : Bits.One; } }

        public override Parity ParityBit
        {
            get
            {
                if((lcrh & LcrhPen) == 0) return Parity.None;
                bool even = (lcrh & LcrhEps) != 0;
                if((lcrh & LcrhSps) != 0) return even ? Parity.Forced0 : Parity.Forced1;
                return even ? Parity.Even : Parity.Odd;
            }
        }

        // Baudrate = UARTCLK / (ClkDiv * (IBRD + FBRD/64)), ClkDiv = 16 (HSE=0) bzw. 8 (HSE=1)
        public override uint BaudRate { get { return (uint)Math.Round(LineBaudRate); } }

        public double LineBaudRate
        {
            get
            {
                // Datenblatt 16.3.2: wirksam sind IBRD/FBRD vom letzten Schreiben von UARTLCRH
                double divisor = latchedIbrd == 0 ? 0 : latchedIbrd + latchedFbrd / 64.0;
                if(divisor <= 0) return 0;
                // HSE hat im Smartcard-Modus keine Wirkung (Register 8)
                double clkDiv = (ctl & CtlHse) != 0 && (ctl & CtlSmart) == 0 ? 8 : 16;
                return UartClock / (clkDiv * divisor);
            }
        }

        // Takt des UART: Systemtakt (CC = 0) oder ALTCLK laut ALTCLKCFG (CC = 5, Register 18)
        public double UartClock { get { return (cc & 0xF) == CcPiosc ? sysCtl.AltClockFrequency : sysCtl.SystemClockFrequency; } }

        public string FrameFormat { get { return CurrentFormat().Name; } }

        public UartFrameFormat TransmitFormat { get { return CurrentFormat(); } }

        public ulong DecodedUntilNs { get { return decoder.DecodedUntilNs; } }

        // Erlaubte Abweichung der Baudrate von der Gegenstelle, bevor gewarnt wird
        public double BaudTolerance { get; set; } = 0.025;

        // Aktuelle Einstellung der Firmware, z. B. "9600 7N1"
        public string Configuration { get { return string.Format("{0} {1}", BaudRate, FrameFormat); } }

        public uint ReadDoubleWord(long offset)
        {
            if(!ClockOk(offset)) return 0;
            FindModemPins();
            switch(offset)
            {
                case Dr: return ReadData();
                case Rsr: return rsr;
                case Fr: return Flags();
                case Ilpr: return ilpr;
                case Ibrd: return ibrd;
                case Fbrd: return fbrd;
                case Lcrh: return lcrh;
                case Ctl: return ctl & CtlMask;
                case Ifls: return ifls;
                case Im: return im;
                case Ris: return ris;
                case Mis: return ris & im;
                case Dmactl: return dmactl;
                case Pp: return PpValue;      // Register 17: MSE, MS, NB, SC je nach UART
                case Bit9Addr: return bit9Addr;
                case Bit9Amask: return bit9Amask;
                case Cc: return cc;
                case 0xFD0: case 0xFD4: case 0xFD8: case 0xFDC: return 0x00; // PeriphID4..7
                case 0xFE0: return 0x60;      // PeriphID0
                case 0xFE4: return 0x00;      // PeriphID1
                case 0xFE8: return 0x18;      // PeriphID2
                case 0xFEC: return 0x01;      // PeriphID3
                case 0xFF0: return 0x0D;      // PCellID0
                case 0xFF4: return 0xF0;      // PCellID1
                case 0xFF8: return 0x05;      // PCellID2
                case 0xFFC: return 0xB1;      // PCellID3
                default:
                    uint value;
                    other.TryGetValue(offset, out value);
                    return value;
            }
        }

        public void WriteDoubleWord(long offset, uint value)
        {
            if(!ClockOk(offset)) return;
            FindModemPins();
            switch(offset)
            {
                case Dr: WriteData((byte)value); break;
                case Rsr: rsr = 0; break;     // ECR: Schreiben löscht die Fehler
                case Ilpr: ilpr = value & 0xFF; break;
                case Ibrd:
                    WarnIfEnabled("UARTIBRD");
                    ibrd = value & 0xFFFF;
                    baudPending = true;
                    break;
                case Fbrd:
                    WarnIfEnabled("UARTFBRD");
                    fbrd = value & 0x3F;
                    baudPending = true;
                    break;
                case Lcrh:
                {
                    WarnIfEnabled("UARTLCRH");
                    bool oldBrk = (lcrh & LcrhBrk) != 0;
                    lcrh = value & 0xFF;
                    latchedIbrd = ibrd;          // Datenblatt: Schreiben von LCRH übernimmt IBRD/FBRD
                    latchedFbrd = fbrd;
                    baudPending = false;
                    bool newBrk = (lcrh & LcrhBrk) != 0;
                    if(oldBrk != newBrk) SetBreak(newBrk);
                    formatWarned = false;
                    break;
                }
                case Ctl:
                    WriteControl(value);
                    break;
                case Ifls: ifls = value & 0x3F; break;
                case Im: im = value & ImMask; break;
                case Icr: ris &= ~value; break;
                case Bit9Addr: bit9Addr = value & 0x80FF; break;
                case Bit9Amask: bit9Amask = value & 0xFF; break;
                case Dmactl: dmactl = value & 0x7; break;
                case Cc:
                    cc = value & 0xF;
                    if(cc != 0 && cc != CcPiosc) Warn("cc", string.Format("UARTCC = 0x{0:X} is reserved (0x0 = system clock, 0x5 = ALTCLK).", cc));
                    break;
                case Pp: break;               // nur lesbar
                case Fr: case Ris: case Mis: break; // nur lesbar
                default: other[offset] = value; break;
            }
            UpdateInterrupts();
        }

        public override void Reset()
        {
            base.Reset();
            rsr = ilpr = ibrd = fbrd = lcrh = im = ris = dmactl = cc = bit9Addr = 0;
            bit9Amask = 0xFF;                // Register 16: Reset 0xFF
            nineBitMatch = false;
            rxAbove = false;
            lastRxNs = 0;
            txHold.Clear();
            sirIn = new SirDecoderState();
            modemIn = 0;
            ctl = 0x300;   // TXE, RXE
            ifls = 0x12;   // RX und TX: 1/2 voll
            clockWarned = formatWarned = txPinWarned = rxPinWarned = false;
            latchedIbrd = latchedFbrd = 0;
            baudPending = false;
            warned = new HashSet<string>();
            lastConfigWarning = null;
            other = new Dictionary<long, uint>();
            rxFifo.Clear();
            txWaiting.Clear();
            txLineFreeNs = 0;
            txBusy = false;
            breakActive = false;
            pendingDuringBreak.Clear();
            rxWakeNs = ulong.MaxValue;
            epoch++;   // noch geplante Aktionen von vor dem Reset verfallen
            decoder.Reset();
            // Ein Zeichen, das gerade gesendet wird, bricht ab: die Leitung geht sofort auf HIGH.
            // Die Empfangsleitung gehört der Gegenstelle und bleibt, wie sie ist.
            ulong now = clock.NowNs();
            txRecorder.Truncate(now);
            if(line != null) line.LineReset(now);
            if(IRQ != null) IRQ.Unset();
            UpdateModemOutputs();
        }

        // ---- Gegenstelle --------------------------------------------------------------------

        // Ein Endpunkt (z. B. UartHostTerminal) wird unter dem UART registriert: Er bekommt die
        // Flanken statt der Bytes. Andere IUART (z. B. Renode-Terminals) werden wie üblich über
        // Bytes verbunden.
        public override void Register(IUART uart, NullRegistrationPoint registrationPoint)
        {
            base.Register(uart, registrationPoint);
            var endpoint = uart as IUartLineEndpoint;
            if(endpoint != null)
            {
                CharReceived -= uart.WriteChar;
                uart.CharReceived -= WriteChar;
                line = endpoint;
                endpoint.AttachLine(this);
            }
        }

        public override void Unregister(IUART uart)
        {
            base.Unregister(uart);
            if(ReferenceEquals(uart, line)) line = null;
        }

        public void AttachLine(IUartLineEndpoint partner)
        {
            line = partner;
        }

        public void LineReset(ulong ns)
        {
            decoder.Truncate(ns);
            RunDecoder();
        }

        // Flanken der Gegenstelle auf der Empfangsleitung (RX-Pin)
        public void LineEdges(IList<SignalEdge> edges)
        {
            rxRecorder.Add(edges);
            ToPad(rxPort, rxPin, edges);
            ConfigMatches("receiving");
            if(!RxPinOk())
            {
                if(!rxPinWarned)
                {
                    this.Log(LogLevel.Warning,
                        "UART{0}: characters arrive on the receive line, but {1} is not configured as U{0}RX " +
                        "(GPIOAFSEL, GPIODEN, GPIOPCTL = {2}). The UART receives nothing.",
                        clockBit, PinName(rxPort, rxPin), pinFunction);
                    rxPinWarned = true;
                }
                return;
            }
            rxPinWarned = false;
            if((ctl & CtlLbe) != 0) return;   // Loopback: Empfänger hört nur den eigenen Sender
            ReceiveEdges(edges);
        }

        // Flanken am Empfänger: mit SIREN erst durch den SIR-Dekoder (LOW-Pulse -> 0-Bits)
        private void ReceiveEdges(IList<SignalEdge> edges)
        {
            if((ctl & CtlSiren) != 0) edges = SirDecode(edges);
            decoder.AddEdges(edges);
            RunDecoder();
        }

        // Flanken, die seit dem letzten Aufruf auf den Leitungen lagen (für das Oszilloskop)
        public string GetEdges()
        {
            ulong now = clock.NowNs();
            var own = CurrentFormat();
            var partner = line != null ? line.TransmitFormat : null;
            return txRecorder.Format(now, BaudText(own), own.Name) + " " +
                   rxRecorder.Format(now, BaudText(partner), partner != null ? partner.Name : "-");
        }

        // ---- Senden -------------------------------------------------------------------------

        private void WriteData(byte c)
        {
            if((ctl & CtlUarten) == 0 || (ctl & CtlTxe) == 0)
            {
                this.Log(LogLevel.Warning,
                    "UART{0}: character 0x{1:X2} dropped – UART or transmitter not enabled (UARTCTL: UARTEN, TXE).",
                    clockBit, c);
                return;
            }
            ulong now = clock.NowNs();
            DropStarted(now);
            if(txWaiting.Count >= FifoDepth)
            {
                this.Log(LogLevel.Warning,
                    "UART{0}: transmit FIFO full, character 0x{1:X2} dropped (check UARTFR.TXFF before writing).", clockBit, c);
                return;
            }
            var f = CurrentFormat();
            if(!f.Valid)
            {
                if(!formatWarned)
                {
                    this.Log(LogLevel.Warning,
                        "UART{0}: character 0x{1:X2} dropped – baud rate not set: UARTIBRD = 0, or " +
                        "IBRD/FBRD not taken over by a write to UARTLCRH (data sheet 16.3.2).", clockBit, c);
                    formatWarned = true;
                }
                return;
            }
            if(baudPending)
            {
                Warn("lcrhMissing", "UARTIBRD/UARTFBRD written, but UARTLCRH not written afterwards: data sheet 16.3.2 – the new baud rate only takes effect after UARTLCRH is written.");
            }
            ConfigMatches("sending");

            if(breakActive)
            {
                // Während BRK bleibt die Leitung LOW; das Zeichen wartet im FIFO, bis BRK endet
                pendingDuringBreak.Enqueue(c);
                txWaiting.Enqueue(double.MaxValue);
                UpdateTxInterruptAfterWrite();
                return;
            }
            if((ctl & CtlCtsen) != 0 && (txHold.Count > 0 || !CtsAsserted || now < txLineFreeNs))
            {
                // CTS-Flusskontrolle (16.3.6.2): ein Zeichen nach dem anderen, nur bei aktivem CTS
                txHold.Enqueue(c);
                txWaiting.Enqueue(double.MaxValue);
                UpdateTxInterruptAfterWrite();
                return;
            }
            double start = Math.Max((double)now, txLineFreeNs);
            if(line != null) start = Math.Max(start, line.DecodedUntilNs);
            SendFrame(c, f, start);
            UpdateTxInterruptAfterWrite();
        }

        private void SendFrame(byte c, UartFrameFormat f, double start)
        {
            var edges = new List<SignalEdge>();
            double end = UartEncoder.Encode(start, c, f, edges);
            if((ctl & CtlSiren) != 0) edges = SirEncode(start, c, f);
            txLineFreeNs = end;
            EnqueueStart(start);
            txBusy = true;
            DriveTx(edges);

            ulong startNs = (ulong)Math.Floor(start);
            ulong endNs = (ulong)Math.Ceiling(end);
            byte data = (byte)(c & ((1 << f.DataBits) - 1));
            int e = epoch;
            clock.At(startNs, t => { if(e == epoch) OnTxFrameStart(t); }, name + "-tx-start");
            clock.At(endNs, t => { if(e == epoch) OnTxFrameEnd(t, data); }, name + "-tx-end");
        }

        // Legt Flanken auf den TX-Pin (bzw. bei Loopback direkt in den eigenen Empfänger)
        private void DriveTx(List<SignalEdge> edges)
        {
            if((ctl & CtlLbe) != 0)
            {
                // Loopback; mit SIREN kommt der Sendepuls invertiert an (IR-Sender -> Fototransistor)
                if((ctl & CtlSiren) != 0)
                {
                    var inv = new List<SignalEdge>(edges.Count);
                    foreach(var e in edges) inv.Add(new SignalEdge(e.Ns, !e.Level));
                    ReceiveEdges(inv);
                }
                else
                {
                    decoder.AddEdges(edges);
                    RunDecoder();
                }
                return;
            }
            if(!TxPinOk())
            {
                if(!txPinWarned)
                {
                    this.Log(LogLevel.Warning,
                        "UART{0}: transmitting, but {1} is not configured as U{0}TX (GPIOAFSEL, GPIODEN, " +
                        "GPIOPCTL = {2}). Nothing appears at the pin.", clockBit, PinName(txPort, txPin), pinFunction);
                    txPinWarned = true;
                }
                return;
            }
            txPinWarned = false;
            txRecorder.Add(edges);
            ToPad(txPort, txPin, edges);
            if(line != null) line.LineEdges(edges);
        }

        private void SetBreak(bool on)
        {
            ulong now = clock.NowNs();
            var edges = new List<SignalEdge>();
            if(on)
            {
                // LOW nach dem gerade laufenden Zeichen
                double t = Math.Max((double)now, txLineFreeNs);
                breakActive = true;
                edges.Add(new SignalEdge((ulong)Math.Floor(t), false));
                txLineFreeNs = t;
            }
            else
            {
                breakActive = false;
                double t = Math.Max((double)now, txLineFreeNs + 1);
                edges.Add(new SignalEdge((ulong)Math.Floor(t), true));
                txLineFreeNs = t;
                // während BRK geschriebene Zeichen jetzt senden
                var f = CurrentFormat();
                var queued = pendingDuringBreak.ToArray();
                pendingDuringBreak.Clear();
                txWaiting.Clear();
                DriveTx(edges);
                edges = null;
                foreach(var c in queued)
                {
                    if(f.Valid) SendFrame(c, f, txLineFreeNs);
                }
            }
            if(edges != null) DriveTx(edges);
        }

        private void OnTxFrameStart(ulong t)
        {
            DropStarted(t);
            UpdateInterrupts();
        }

        private void OnTxFrameEnd(ulong t, byte data)
        {
            DropStarted(t);
            if(txWaiting.Count == 0 && t >= (ulong)Math.Floor(txLineFreeNs))
            {
                txBusy = false;
                ris |= IntEot;                       // EOTRIS: alles hat den Serialisierer verlassen
                if((ctl & CtlEot) != 0) ris |= IntTx;
            }
            ReleaseHeld(t);
            UpdateInterrupts();
            if(line == null && (ctl & CtlLbe) == 0 && TxPinOk())
            {
                TransmitCharacter(data);   // ohne Gegenstelle: Byte an ein Renode-Terminal
            }
        }

        // Zeichen, deren Frame bis now begonnen hat, sind aus dem FIFO ins Schieberegister gewandert.
        // Datenblatt 16.3.9: Der TX-Interrupt (ohne EOT) reagiert auf den ÜBERGANG durch die Schwelle:
        // TXRIS wird gesetzt, wenn der Sende-FIFO von "mehr als IFLS" auf "höchstens IFLS" leerläuft
        // (ohne FIFO: wenn das Halteregister leer wird). Wer den FIFO nie über die Schwelle füllt,
        // bekommt keinen TX-Interrupt. Alle Entnahmen aus dem FIFO laufen hier durch, damit jeder
        // Übergang genau einmal erkannt wird.
        private void DropStarted(ulong now)
        {
            int before = txWaiting.Count;
            while(txWaiting.Count > 0 && txWaiting.Peek() <= now) txWaiting.Dequeue();
            int threshold = TxThreshold;
            if((ctl & CtlEot) == 0 && before > threshold && txWaiting.Count <= threshold)
            {
                ris |= IntTx;
            }
        }

        private void UpdateTxInterruptAfterWrite()
        {
            if(txWaiting.Count > TxThreshold || (ctl & CtlEot) != 0) ris &= ~IntTx;
        }

        // ---- Empfangen ----------------------------------------------------------------------

        private void RunDecoder()
        {
            ulong now = clock.NowNs();
            ulong? wake = decoder.Process(now, OnRxFrame);
            if(wake.HasValue && wake.Value < rxWakeNs)
            {
                ulong at = wake.Value;
                int e = epoch;
                rxWakeNs = at;
                clock.At(at, t =>
                {
                    if(e != epoch) return;
                    if(rxWakeNs == at) rxWakeNs = ulong.MaxValue;
                    RunDecoder();
                }, name + "-rx");
            }
        }

        private void OnRxFrame(int value, UartErrors errors, ulong startNs, ulong stopNs)
        {
            if(!IsReceiveEnabled)
            {
                this.Log(LogLevel.Debug, "UART{0}: receiver off, character 0x{1:X2} dropped", clockBit, value);
                return;
            }
            if(NineBit)
            {
                // Empfangsformat mit Mark-Parität: "Paritätsfehler" heißt 9. Bit = 0 (Datenbyte)
                bool address = (errors & UartErrors.Parity) == 0;
                errors &= ~UartErrors.Parity;
                if(address)
                {
                    uint mask = bit9Amask & 0xFF;
                    nineBitMatch = ((uint)value & mask) == (bit9Addr & mask);
                    if(nineBitMatch) ris |= Int9bit;
                    UpdateInterrupts();
                    return;                          // das Adressbyte selbst kommt nicht in den FIFO
                }
                if(!nineBitMatch) return;            // Daten an eine andere Adresse: verwerfen
            }
            uint flags = 0;
            if((errors & UartErrors.Framing) != 0) { flags |= DrFe; ris |= IntFe; }
            if((errors & UartErrors.Parity) != 0) { flags |= DrPe; ris |= IntPe; }
            if((errors & UartErrors.Break) != 0) { flags |= DrBe; ris |= IntBe; value = 0; }
            PushRx((uint)value | flags);
            ScheduleRxTimeout(stopNs);
        }

        // Empfangs-Timeout (16.3.9): FIFO nicht leer und 32 Bitzeiten (HSE: 64) kein neues Zeichen
        private void ScheduleRxTimeout(ulong stopNs)
        {
            var f = ReceiveFormat();
            if(!f.Valid) return;
            lastRxNs = stopNs;
            ulong at = stopNs + (ulong)Math.Ceiling(((ctl & CtlHse) != 0 ? 64 : 32) * f.BitNs);
            int e = epoch;
            clock.At(at, t =>
            {
                if(e != epoch || lastRxNs != stopNs || rxFifo.Count == 0) return;
                if((im & IntRt) != 0) ris |= IntRt;  // Register 11: RTRIS nur mit RTIM sichtbar
                UpdateInterrupts();
            }, name + "-rt");
        }

        // Zeichen von außen als Byte (z. B. ein direkt verbundenes Renode-Terminal)
        protected override void WriteCharInner(byte value, UARTFrame frame)
        {
            if(!IsReceiveEnabled)
            {
                this.Log(LogLevel.Debug, "UART{0}: receiver off, character 0x{1:X2} dropped", clockBit, value);
                return;
            }
            PushRx(value);
            ScheduleRxTimeout(clock.NowNs());
        }

        private void PushRx(uint entry)
        {
            if(rxFifo.Count >= FifoDepth)
            {
                // Overrun: Zeichen geht verloren, das letzte Zeichen im FIFO bekommt OE
                rsr |= RsrOe;
                ris |= IntOe;
                if(rxFifo.Count > 0)
                {
                    var arr = rxFifo.ToArray();
                    arr[arr.Length - 1] |= DrOe;
                    rxFifo.Clear();
                    foreach(var x in arr) rxFifo.Enqueue(x);
                }
                this.Log(LogLevel.Warning, "UART{0}: receive FIFO full, character 0x{1:X2} dropped (overrun)", clockBit, entry & 0xFF);
                UpdateInterrupts();
                return;
            }
            rxFifo.Enqueue(entry);
            UpdateInterrupts();
        }

        protected override void CharWritten()
        {
            UpdateInterrupts();
        }

        protected override void QueueEmptied()
        {
        }

        protected override bool IsReceiveEnabled
        {
            get { return (ctl & CtlUarten) != 0 && (ctl & CtlRxe) != 0; }
        }

        private uint ReadData()
        {
            if(rxFifo.Count == 0)
            {
                return 0;
            }
            if(TivaSysCtl.Peeking) return rxFifo.Peek();   // Anzeige: nichts entnehmen
            uint entry = rxFifo.Dequeue();
            // RSR zeigt die Fehler des zuletzt gelesenen Zeichens (OE bleibt bis zum Löschen)
            rsr = (rsr & RsrOe) | ((entry >> 8) & 0x7);
            if(rxFifo.Count == 0) ris &= ~IntRt;     // RT endet, wenn der FIFO leer gelesen ist
            UpdateInterrupts();
            return entry;
        }

        // ---- UARTCTL ------------------------------------------------------------------------

        private void WriteControl(uint value)
        {
            uint old = ctl;
            ctl = value & CtlMask;
            ulong now = clock.NowNs();
            if(((old ^ ctl) & CtlSiren) != 0)
            {
                // Ruhepegel der Sendeleitung: SIR LOW (kein Licht), sonst HIGH
                double t = Math.Max((double)now, txLineFreeNs);
                DriveTx(new List<SignalEdge> { new SignalEdge((ulong)Math.Ceiling(t), (ctl & CtlSiren) == 0) });
            }
            if((ctl & CtlUarten) != 0 && (ctl & CtlSiren) != 0 && (ilpr & 0xFF) == 0)
            {
                Warn("ilpr0", "SIREN = 1, but UARTILPR.ILPDVSR = 0: register 4 – the divisor must be programmed in normal and low-power mode (1.42 MHz < SysClk / ILPDVSR < 2.12 MHz); without IrLPBaud16 nothing is received.");
            }
            if((ctl & CtlUarten) != 0 && (ctl & CtlSmart) != 0 && (lcrh & (LcrhWlenMask | LcrhPen | LcrhEps | LcrhSps)) != (LcrhWlenMask | LcrhPen | LcrhEps))
            {
                Warn("smartFmt", "SMART = 1: register 8 – set 8 data bits (WLEN = 0x3) and even parity (PEN = 1, EPS = 1, SPS = 0) in UARTLCRH.");
            }
            FindModemPins();
            if((ctl & CtlCtsen) != 0 && !SignalConnected(SigCts))
            {
                Warn("ctsPin", string.Format("CTSEN = 1, but no pin is configured as U{0}CTS (table 16-1): CTS is not asserted, nothing is sent.", clockBit));
            }
            if((old & CtlCtsen) != 0 && (ctl & CtlCtsen) == 0) ReleaseHeld(now);
            UpdateModemOutputs();
        }

        // ---- Sende-FIFO: zurückgehaltene Zeichen (CTS) ---------------------------------------

        // Startzeit in den Sende-FIFO eintragen – vor den Platzhaltern noch nicht geplanter Zeichen
        private void EnqueueStart(double start)
        {
            var all = txWaiting.ToArray();
            txWaiting.Clear();
            bool done = false;
            foreach(var x in all)
            {
                if(!done && x == double.MaxValue) { txWaiting.Enqueue(start); done = true; }
                txWaiting.Enqueue(x);
            }
            if(!done) txWaiting.Enqueue(start);
        }

        private void RemoveOnePlaceholder()
        {
            var all = txWaiting.ToArray();
            txWaiting.Clear();
            bool removed = false;
            foreach(var x in all)
            {
                if(!removed && x == double.MaxValue) { removed = true; continue; }
                txWaiting.Enqueue(x);
            }
        }

        // Zurückgehaltene Zeichen senden: mit CTSEN eines, sobald CTS aktiv und die Leitung frei ist;
        // ohne CTSEN (gerade ausgeschaltet) alle
        private void ReleaseHeld(double t)
        {
            var f = CurrentFormat();
            while(txHold.Count > 0)
            {
                bool cts = (ctl & CtlCtsen) != 0;
                if(cts && (!CtsAsserted || t < txLineFreeNs)) return;
                byte c = txHold.Dequeue();
                RemoveOnePlaceholder();
                if(f.Valid) SendFrame(c, f, Math.Max(t, txLineFreeNs));
                if(cts) return;
            }
        }

        // ---- Modemsignale (16.3.6, Tabelle 16-1) ---------------------------------------------

        private const int SigCts = 0, SigDsr = 1, SigDcd = 2, SigRi = 3, SigRts = 4, SigDtr = 5;

        // je UART und Signal (CTS, DSR, DCD, RI, RTS, DTR): Pins "PH1:1" (Port, Pin, GPIOPCTL)
        private static readonly string[][][] ModemPinTable =
        {
            new[] { new[] { "PH1:1", "PM4:1", "PB4:1" }, new[] { "PH3:1", "PM6:1", "PP4:2" }, new[] { "PH2:1", "PM5:1", "PP3:2" },
                    new[] { "PK7:1", "PM7:1" }, new[] { "PH0:1", "PB5:1" }, new[] { "PP2:1" } },                                   // UART0
            new[] { new[] { "PP3:1", "PN1:1" }, new[] { "PE1:1", "PN3:1" }, new[] { "PE2:1", "PN2:1" },
                    new[] { "PN5:1", "PE4:1" }, new[] { "PE0:1", "PN0:1" }, new[] { "PE3:1", "PN4:1" } },                          // UART1
            new[] { new[] { "PN3:2", "PD7:1" }, new string[0], new string[0], new string[0], new[] { "PN2:2", "PD6:1" }, new string[0] }, // UART2
            new[] { new[] { "PP5:1", "PN5:2" }, new string[0], new string[0], new string[0], new[] { "PP4:1", "PN4:2" }, new string[0] }, // UART3
            new[] { new[] { "PK3:1" }, new string[0], new string[0], new string[0], new[] { "PK2:1" }, new string[0] },                  // UART4
        };

        private class ModemPin
        {
            public TivaGPIOPort Port;
            public int Pin;
            public int Function;
        }

        // Pins suchen und anmelden (beim ersten Registerzugriff: die GPIO-Ports existieren dann)
        private void FindModemPins()
        {
            if(modemPins != null) return;
            IPeripheral probe;
            if(!ownMachine.TryGetByName("sysbus.gpioA", out probe)) return;
            modemPins = new List<ModemPin>[6];
            for(int sgn = 0; sgn < 6; sgn++) modemPins[sgn] = new List<ModemPin>();
            if(clockBit >= ModemPinTable.Length) return;
            var ports = new HashSet<TivaGPIOPort>();
            for(int sgn = 0; sgn < 6; sgn++)
            {
                foreach(var entry in ModemPinTable[clockBit][sgn])
                {
                    IPeripheral p;
                    if(!ownMachine.TryGetByName("sysbus.gpio" + entry[1], out p) || !(p is TivaGPIOPort)) continue;
                    var port = (TivaGPIOPort)p;
                    modemPins[sgn].Add(new ModemPin { Port = port, Pin = entry[2] - '0', Function = entry[4] - '0' });
                    if(sgn < SigRts) ports.Add(port);
                }
            }
            foreach(var port in ports) port.LevelChanged += (pin, level) => RefreshModemInputs(true);
            RefreshModemInputs(false);
            UpdateModemOutputs();
        }

        private bool SignalConnected(int sgn)
        {
            if(modemPins == null) return false;
            foreach(var m in modemPins[sgn]) if(m.Port.IsPinFunction(m.Pin, (uint)m.Function)) return true;
            return false;
        }

        // Eingang aktiv = LOW am ersten so eingestellten Pin; ohne Pin nicht aktiv
        private bool InputAsserted(int sgn)
        {
            if(modemPins == null) return false;
            foreach(var m in modemPins[sgn])
            {
                if(m.Port.IsPinFunction(m.Pin, (uint)m.Function)) return !m.Port.InputLevel(m.Pin);
            }
            return false;
        }

        // Eingänge neu lesen; mit interrupts setzt jede Änderung das Modem-Interrupt-Bit (Register 11)
        private void RefreshModemInputs(bool interrupts)
        {
            if(modemPins == null) return;
            uint state = 0;
            if(InputAsserted(SigCts)) state |= 1u << SigCts;
            if(InputAsserted(SigDsr)) state |= 1u << SigDsr;
            if(InputAsserted(SigDcd)) state |= 1u << SigDcd;
            if(InputAsserted(SigRi)) state |= 1u << SigRi;
            uint changed = state ^ modemIn;
            modemIn = state;
            if(changed == 0) return;
            if(interrupts)
            {
                if((changed & (1u << SigCts)) != 0) ris |= IntCts;
                if((changed & (1u << SigDsr)) != 0) ris |= IntDsr;
                if((changed & (1u << SigDcd)) != 0) ris |= IntDcd;
                if((changed & (1u << SigRi)) != 0) ris |= IntRi;
            }
            if((changed & (1u << SigCts)) != 0 && CtsAsserted) ReleaseHeld(clock.NowNs());
            if(IRQ != null) IRQ.Set((ris & im) != 0);
        }

        private bool CtsAsserted { get { return (modemIn & (1u << SigCts)) != 0; } }

        private uint ModemFlags()
        {
            if(modemPins == null) return 0;
            RefreshModemInputs(true);
            uint fr = 0;
            if((modemIn & (1u << SigCts)) != 0) fr |= FrCts;
            if((modemIn & (1u << SigDsr)) != 0) fr |= FrDsr;
            if((modemIn & (1u << SigDcd)) != 0) fr |= FrDcd;
            if((modemIn & (1u << SigRi)) != 0) fr |= FrRi;
            return fr;
        }

        // RTS: mit RTSEN aktiv, solange der Empfangs-FIFO unter der Schwelle liegt (16.3.6.2), sonst
        // CTL.RTS; DTR: CTL.DTR. Aktiv = LOW am Pin.
        private void UpdateModemOutputs()
        {
            if(modemPins == null) return;
            bool rts = (ctl & CtlRtsen) != 0 ? rxFifo.Count < RxThreshold : (ctl & CtlRts) != 0;
            bool dtr = (ctl & CtlDtr) != 0;
            foreach(var m in modemPins[SigRts]) m.Port.SetAlternateDrive(m.Pin, m.Function, true, !rts);
            foreach(var m in modemPins[SigDtr]) m.Port.SetAlternateDrive(m.Pin, m.Function, true, !dtr);
        }

        // ---- IrDA SIR (16.3.4) -----------------------------------------------------------------

        // IrLPBaud16 = Systemtakt / ILPDVSR (Register 4); 0 = keine Pulse
        private double IrLpBaud16 { get { return (ilpr & 0xFF) == 0 ? 0 : sysCtl.SystemClockFrequency / (ilpr & 0xFF); } }

        // Frame als SIR: jedes 0-Bit ein HIGH-Puls am Bitanfang (3/16 Bit bzw. SIRLP 3 Takte IrLPBaud16)
        private List<SignalEdge> SirEncode(double start, int value, UartFrameFormat f)
        {
            var bits = new List<bool> { false };
            for(int i = 0; i < f.DataBits; i++) bits.Add(((value >> i) & 1) != 0);
            if(f.Parity != UartParity.None) bits.Add(f.ParityBit(value));
            var edges = new List<SignalEdge>();
            double bit = f.BitNs;
            double width;
            if((ctl & CtlSirlp) != 0)
            {
                double lp = IrLpBaud16;
                if(lp <= 0) return edges;            // ILPDVSR = 0: keine Pulse (Register 4)
                width = 3e9 / lp;
            }
            else
            {
                width = bit * 3 / 16;
            }
            for(int k = 0; k < bits.Count; k++)
            {
                if(bits[k]) continue;
                double t = start + k * bit;
                edges.Add(new SignalEdge((ulong)Math.Floor(t), true));
                edges.Add(new SignalEdge((ulong)Math.Floor(t + width), false));
            }
            return edges;
        }

        private class SirDecoderState
        {
            public bool InLevel = true;              // Empfänger: Ruhe HIGH, Licht zieht LOW
            public ulong PulseStart;
            public bool OutLow;
            public double LowUntil;
        }

        // LOW-Pulse ab einer Periode IrLPBaud16 -> 0-Bit (NRZ LOW für eine Bitzeit ab Pulsbeginn)
        private IList<SignalEdge> SirDecode(IList<SignalEdge> edges)
        {
            var output = new List<SignalEdge>();
            var st = sirIn;
            double lp = IrLpBaud16;
            var f = ReceiveFormat();
            foreach(var e in edges)
            {
                if(!e.Level && st.InLevel)
                {
                    st.InLevel = false;
                    st.PulseStart = e.Ns;
                    continue;
                }
                if(!e.Level || st.InLevel) continue;
                st.InLevel = true;
                if(lp <= 0 || !f.Valid) continue;    // ohne IrLPBaud16 kein gültiger Puls
                if(e.Ns - st.PulseStart < 1e9 / lp) continue;   // kürzer als eine Periode: verworfen
                if(st.OutLow && st.LowUntil < st.PulseStart)
                {
                    output.Add(new SignalEdge((ulong)Math.Floor(st.LowUntil), true));
                    st.OutLow = false;
                }
                if(!st.OutLow)
                {
                    output.Add(new SignalEdge(st.PulseStart, false));
                    st.OutLow = true;
                }
                st.LowUntil = st.PulseStart + f.BitNs;
            }
            if(st.OutLow)
            {
                output.Add(new SignalEdge((ulong)Math.Floor(st.LowUntil), true));
                st.OutLow = false;
            }
            return output;
        }

        // ---- Hilfen -------------------------------------------------------------------------

        // Register 17: MSE/MS nur bei UART0/1 (voll) bzw. UART2-4 (RTS/CTS); NB und SC bei allen
        private uint PpValue { get { return clockBit <= 1 ? 0xFu : clockBit <= 4 ? 0x7u : 0x3u; } }

        // Sendeformat
        private UartFrameFormat CurrentFormat()
        {
            int dataBits = 5 + (int)((lcrh >> 5) & 3);
            UartParity parity;
            if((lcrh & LcrhPen) == 0) parity = UartParity.None;
            else if((lcrh & LcrhSps) != 0) parity = (lcrh & LcrhEps) != 0 ? UartParity.Space : UartParity.Mark;
            else parity = (lcrh & LcrhEps) != 0 ? UartParity.Even : UartParity.Odd;
            int stop = (lcrh & LcrhStp2) != 0 ? 2 : 1;
            if(NineBit)
            {
                // 16.3.7: 8 Daten + 9. Bit; 0 (Daten), mit Sticky-Parität ungerade 1 (Adresse)
                dataBits = 8;
                bool addr = (lcrh & (LcrhPen | LcrhSps | LcrhEps)) == (LcrhPen | LcrhSps);
                parity = addr ? UartParity.Mark : UartParity.Space;
            }
            if((ctl & CtlSmart) != 0) stop = 2;      // 16.3.5: immer 2 Stoppbits, STP2 ohne Wirkung
            return new UartFrameFormat(LineBaudRate, dataBits, parity, stop);
        }

        // Empfangsformat: im 9-Bit-Modus 8 Daten + 9. Bit (als Mark-Parität ausgewertet, siehe OnRxFrame)
        private UartFrameFormat ReceiveFormat()
        {
            var f = CurrentFormat();
            if(NineBit) return new UartFrameFormat(f.Baud, 8, UartParity.Mark, f.StopBits);
            return f;
        }

        private bool NineBit { get { return (bit9Addr & Bit9En) != 0; } }

        private static string BaudText(UartFrameFormat f)
        {
            return f != null && f.Valid ? f.Baud.ToString("0.###", CultureInfo.InvariantCulture) : "0";
        }

        // Flanken (ns) auch als Pinpegel ausgeben (Tastkopf des Oszilloskops)
        private void ToPad(TivaGPIOPort port, int pin, IList<SignalEdge> edges)
        {
            if(port == null || pin < 0) return;
            foreach(var e in edges)
            {
                port.AlternateOutput(pin, (int)pinFunction, e.Ns / 1000.0, e.Level);
            }
        }

        // Passt die Einstellung zur Gegenstelle? Meldet einen Unterschied einmal je Konfiguration.
        private void ConfigMatches(string what)
        {
            var partner = line != null ? line.TransmitFormat : null;
            if(partner == null || !partner.Valid || TivaSysCtl.Peeking) return;
            var own = CurrentFormat();
            double error = own.Valid ? Math.Abs(own.Baud - partner.Baud) / partner.Baud : 1;
            bool ok = own.Valid && error <= BaudTolerance && own.Name == partner.Name;
            string config = BaudRate + " " + own.Name;
            if(!ok && lastConfigWarning != config)
            {
                lastConfigWarning = config;
                this.Log(LogLevel.Warning,
                    "UART{0}: the firmware is set to {1} baud {2} (IBRD = {3}, FBRD = {4}, LCRH = 0x{5:X2}), the terminal expects {6} baud {7}" +
                    " (error {8:F1} %, allowed {9:F1} %). When {10}, only garbage arrives.",
                    clockBit, BaudRate, own.Name, latchedIbrd, latchedFbrd, lcrh, BaudText(partner), partner.Name,
                    error * 100, BaudTolerance * 100, what);
            }
            if(ok && lastConfigWarning != null && lastConfigWarning != "ok")
            {
                lastConfigWarning = "ok";
                this.Log(LogLevel.Warning, "UART{0}: configuration is now correct ({1} baud {2}).", clockBit, BaudRate, own.Name);
            }
        }

        private void WarnIfEnabled(string reg)
        {
            if((ctl & CtlUarten) != 0)
            {
                Warn("en" + reg, reg + " changed while the UART is enabled (UARTEN = 1). Data sheet 16.4: disable the UART first.");
            }
        }

        private void Warn(string key, string message)
        {
            if(!TivaSysCtl.Peeking && warned.Add(key))
            {
                this.Log(LogLevel.Warning, "UART{0}: {1}", clockBit, message);
            }
        }

        private bool TxPinOk()
        {
            return txPort == null || txPin < 0 || txPort.IsPinFunction(txPin, pinFunction);
        }

        private bool RxPinOk()
        {
            return rxPort == null || rxPin < 0 || rxPort.IsPinFunction(rxPin, pinFunction);
        }

        private static string PinName(TivaGPIOPort port, int pin)
        {
            return port != null ? "P" + port.PortName + pin : "the pin";
        }

        private int FifoDepth { get { return (lcrh & LcrhFen) != 0 ? 16 : 1; } }

        private int RxThreshold
        {
            get
            {
                if((lcrh & LcrhFen) == 0) return 1;
                switch((ifls >> 3) & 7)
                {
                    case 0: return 2;   // 1/8
                    case 1: return 4;   // 1/4
                    case 2: return 8;   // 1/2
                    case 3: return 12;  // 3/4
                    default: return 14; // 7/8
                }
            }
        }

        // TX-Interrupt, sobald höchstens so viele Zeichen im Sende-FIFO warten
        private int TxThreshold
        {
            get
            {
                if((lcrh & LcrhFen) == 0) return 0;
                switch(ifls & 7)
                {
                    case 0: return 2;   // <= 1/8
                    case 1: return 4;   // <= 1/4
                    case 2: return 8;   // <= 1/2
                    case 3: return 12;  // <= 3/4
                    default: return 14; // <= 7/8
                }
            }
        }

        // Ohne Blick auf die Uhr: Die Sende-Flags ändern sich nur zu Beginn und am Ende eines Frames,
        // und genau dann laufen OnTxFrameStart/OnTxFrameEnd. Eine Warteschleife auf TXFF kostet so
        // kaum Rechenzeit (die Uhr zu synchronisieren wäre bei jedem Lesezugriff teuer).
        private uint Flags()
        {
            uint fr = 0;
            if(txWaiting.Count == 0) fr |= FrTxfe;
            if(txWaiting.Count >= FifoDepth) fr |= FrTxff;
            if(breakActive || txBusy || txWaiting.Count > 0) fr |= FrBusy;
            int count = rxFifo.Count;
            if(count == 0) fr |= FrRxfe;
            if(count >= FifoDepth) fr |= FrRxff;
            return fr | ModemFlags();
        }

        private void UpdateInterrupts()
        {
            // RX (16.3.9): gesetzt beim Erreichen der Schwelle, gelöscht unter der Schwelle oder per RXIC
            int count = rxFifo.Count;
            bool above = count >= RxThreshold;
            if(above && !rxAbove) ris |= IntRx;
            if(!above) ris &= ~IntRx;
            rxAbove = above;
            if(count == 0) ris &= ~IntRt;
            UpdateModemOutputs();
            IRQ.Set((ris & im) != 0);
        }

        private bool ClockOk(long offset)
        {
            if(sysCtl.IsPeripheralReady(RcgcUart, clockBit))
            {
                clockWarned = false;
                return true;
            }
            if(TivaSysCtl.PeekClockOff()) return false;
            if(!clockWarned)
            {
                if(sysCtl.IsClockEnabled(RcgcUart, clockBit))
                {
                    this.Log(LogLevel.Warning,
                        "UART{0}: access (offset 0x{1:X}) before the module is ready! After setting RCGCUART bit {0}, wait until PRUART bit {0} is 1 " +
                        "(while(!(SYSCTL_PRUART_R & ...))). If you wait for several modules at once, all bits must be set: (PR & mask) == mask, not != 0. " +
                        "On real hardware this causes a fault.",
                        clockBit, offset);
                }
                else
                {
                    this.Log(LogLevel.Warning,
                        "UART{0}: access (offset 0x{1:X}) without clock! RCGCUART bit {0} must be set " +
                        "(SysCtlPeripheralEnable). On real hardware this causes a fault.",
                        clockBit, offset);
                }
                clockWarned = true;
            }
            return false;
        }

        // Register-Offsets und Bits wie in tm4c1294ncpdt.h (UARTn_..._R, UART_...); geprüft mit
        // tools/check_header.py
        private const long RcgcUart = 0x618;
        private const long Dr = 0x000, Rsr = 0x004, Fr = 0x018, Ilpr = 0x020, Ibrd = 0x024, Fbrd = 0x028,
                           Lcrh = 0x02C, Ctl = 0x030, Ifls = 0x034, Im = 0x038, Ris = 0x03C, Mis = 0x040,
                           Icr = 0x044, Dmactl = 0x048, Bit9Addr = 0x0A4, Bit9Amask = 0x0A8, Pp = 0xFC0, Cc = 0xFC8;
        private const uint Bit9En = 1u << 15;                 // UART_9BITADDR_9BITEN
        private const uint FrCts = 1u << 0, FrDsr = 1u << 1, FrDcd = 1u << 2, FrRi = 1u << 8;
        private const uint LcrhWlenMask = 3u << 5;
        private const uint CtlSirlp = 1u << 2, CtlDtr = 1u << 10, CtlRts = 1u << 11, CtlRtsen = 1u << 14, CtlCtsen = 1u << 15;
        private const uint CtlMask = 0xCFBF;                  // alle Bits von UARTCTL außer reserviert
        private const uint IntRi = 1u << 0, IntCts = 1u << 1, IntDcd = 1u << 2, IntDsr = 1u << 3,
                           IntEot = 1u << 11, Int9bit = 1u << 12;

        private const uint FrBusy = 1u << 3, FrRxfe = 1u << 4, FrTxff = 1u << 5, FrRxff = 1u << 6, FrTxfe = 1u << 7;
        private const uint LcrhBrk = 1u << 0, LcrhPen = 1u << 1, LcrhEps = 1u << 2, LcrhStp2 = 1u << 3,
                           LcrhFen = 1u << 4, LcrhSps = 1u << 7;
        private const uint CtlUarten = 1u << 0, CtlSiren = 1u << 1, CtlSmart = 1u << 3, CtlEot = 1u << 4,
                           CtlHse = 1u << 5, CtlLbe = 1u << 7,
                           CtlTxe = 1u << 8, CtlRxe = 1u << 9;
        private const uint IntRx = 1u << 4, IntTx = 1u << 5, IntRt = 1u << 6, IntFe = 1u << 7, IntPe = 1u << 8,
                           IntBe = 1u << 9, IntOe = 1u << 10;
        private const uint RsrOe = 1u << 3;
        private const uint DrFe = 1u << 8, DrPe = 1u << 9, DrBe = 1u << 10, DrOe = 1u << 11;
        private const uint CcPiosc = 0x5;
        // alle Bits von UARTIM laut tm4c1294ncpdt.h außer DMA (UART_IM_..., 0..12)
        private const uint ImMask = 0x1FFF;

        private readonly TivaSysCtl sysCtl;
        private readonly int clockBit;
        private readonly IMachine ownMachine;
        private TivaGPIOPort txPort, rxPort;
        private int txPin, rxPin;
        private readonly uint pinFunction;
        private readonly VirtualClock clock;
        private readonly string name;
        private readonly SignalRecorder txRecorder, rxRecorder;
        private readonly UartLineDecoder decoder;
        private readonly Queue<uint> rxFifo = new Queue<uint>();
        // Startzeiten (ns) der Zeichen im Sende-FIFO, die noch nicht begonnen haben
        private readonly Queue<double> txWaiting = new Queue<double>();
        private readonly Queue<byte> pendingDuringBreak = new Queue<byte>();
        private IUartLineEndpoint line;
        private double txLineFreeNs;
        private bool breakActive;
        private bool txBusy;
        private ulong rxWakeNs;
        private int epoch;
        private uint rsr, ilpr, ibrd, fbrd, lcrh, ctl, ifls, im, ris, dmactl, cc;
        private bool clockWarned, formatWarned, txPinWarned, rxPinWarned;
        private Dictionary<long, uint> other;
        private uint latchedIbrd, latchedFbrd;
        private bool baudPending;
        private HashSet<string> warned;
        private string lastConfigWarning;
        private uint bit9Addr, bit9Amask;
        private bool nineBitMatch;                // 9-Bit: letzte Adresse passte
        private bool rxAbove;                     // Empfangs-FIFO auf/über der Schwelle (RX-Übergang)
        private ulong lastRxNs;                   // Ende des zuletzt empfangenen Zeichens (RT)
        private readonly Queue<byte> txHold = new Queue<byte>();   // CTS: noch nicht gesendete Zeichen
        private List<ModemPin>[] modemPins;
        private uint modemIn;                     // aktive Modemeingänge (Bit = SigCts ...)
        private SirDecoderState sirIn = new SirDecoderState();
    }
}
