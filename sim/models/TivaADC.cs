// ADC0/ADC1 des TM4C1294 (0x40038000 / 0x40039000), nach Datenblatt SPMS433 Kapitel 15.
//
// Modelliert:
//  * Vier Sample Sequencer SS0..SS3 (8/4/4/1 Schritte, Tabelle 15-2) mit ADCSSMUXn, ADCSSEMUXn
//    (AIN0..AIN19), ADCSSCTLn (Dn differentiell, ENDn, IEn, TSn Temperatursensor), ADCSSOPn/ADCSSDCn
//    (Ergebnis in den FIFO oder an einen Digitalkomparator), ADCSSTSHn (Sample-and-Hold-Zeit).
//    Die Schritteinstellungen werden gelesen, wenn der Schritt umgesetzt wird. Fehlt END, endet die
//    Sequenz nach dem letzten Schritt (Datenblatt: "unpredictable behavior" -> Warnung).
//  * FIFOs je Sequencer (Ringpuffer, 15.3.1) mit ADCSSFSTATn (HPTR, TPTR, EMPTY, FULL), Überlauf
//    (ADCOSTAT: neuer Wert wird verworfen) und Unterlauf (ADCUSTAT: Lesen liefert 0, Zeiger bleiben).
//  * Trigger (ADCEMUX, 15.3.2.4): Prozessor (ADCPSSI SSn), GPIO (GPIOADCCTL, Interrupt-Ereignis
//    eines Pins), Timer (GPTMCTL.TnOTE + GPTMADCEV), "Never" (0xE) und "Always" (0xF, Dauerbetrieb).
//    Ein Trigger wirkt nur bei ASENn = 1 (ADCACTSS) und wird bis zum Start gespeichert (ein Mal).
//    ADCPSSI startet laut Registerbeschreibung jeden freigegebenen Sequencer, unabhängig von EMn –
//    außer bei EMn = 0xE ("Never Trigger: no triggers are allowed to the ADC digital interface").
//    SYNCWAIT/GSYNC (ADCPSSI): mit SYNCWAIT vorbereitete Sequenzen starten erst mit GSYNC (auch
//    über Modulgrenzen).
//  * Priorität (ADCSSPRI, 15.3.2.3): Ist der Wandler frei, startet die wartende Sequenz mit der
//    kleinsten Priorität; eine laufende Sequenz wird zu Ende geführt. Gleiche Prioritäten -> Warnung.
//  * Zeitverhalten (15.3.2.5/15.3.2.7, ADCPC, ADCSPC, ADCSAC): ein Ergebnis braucht
//    2^AVG * (NSH + 12) ADC-Takte, zwischen zwei Wandlungen pausiert die Logik 0/16/48/112 Takte
//    (ADCPC.MCR = 7/5/3/1); PHASE verzögert den Beginn einer Sequenz aus dem Leerlauf um PHASE Takte.
//    Renode führt die virtuelle Zeit in 1-µs-Schritten: kürzere Zeiten sind nur im Mittel genau.
//  * ADC-Takt aus ADCCC von ADC0 (gilt für beide Module): CS = 0 PLL-VCO / (CLKDIV + 1),
//    CS = 1 ALTCLK (ALTCLKCFG, Reset: PIOSC 16 MHz -> 1 Msps), CS = 2 MOSC (25 MHz).
//    WICHTIG (15.3.2.7 und Laborfolien): Der TM4C129 übernimmt die Taktwahl aus ADCCC nur, solange
//    die PLL läuft ("first power up the PLL and then enable the PIOSC in the CS bit field in the
//    ADCCC register, then disable the PLL"). Das Modell verlangt deshalb für jede Wandlung:
//    PLL eingeschaltet (PLLFREQ0.PLLPWR = 1, z. B. Systemtakt über PLL) ODER ADC0_CC_R wurde einmal
//    bei eingeschalteter PLL geschrieben. Sonst bleibt die Sequenz hängen (BUSY = 1, kein Ergebnis,
//    kein Interrupt) und es gibt eine Warnung – wie auf dem Board.
//  * Wandlung (15.3.4/15.3.5/15.3.6): einseitig code = 4096 * Vin / VREFP (0..0xFFF), differentiell
//    code = 0x800 + 2048 * (V(2i) - V(2i+1)) / VREFP, Temperatursensor VTSENS = 2,7 - (T + 55) / 75.
//    VREFP = VDDA (ADCCTL.VREF = 0) oder VREFA+ (1); ADCCTL gilt für beide Module.
//    Hardware-Mittelung ADCSAC: 2^AVG Wandlungen, Mittelwert (abgeschnitten).
//  * Eingänge: Spannung am Pin (TivaGPIOPort.SetAnalogInput, hier SetVoltage <AIN> <Volt>). Gemessen
//    wird nur mit GPIOAMSEL = 1 (sonst Analog-Isolation -> 0 und Warnung); ein Pin ohne Analogquelle
//    liefert seinen digitalen Pegel (0 V / 3,3 V), ein offener Pin 0 V (Warnung).
//  * Interrupts (15.3.2.1): ADCRIS/ADCIM/ADCISC, ein IRQ je Sequencer (IRQ0..IRQ3 -> NVIC);
//    INRDC (Digitalkomparator) auf der Leitung mit DCONSSn (mehr als ein DCONSS: maskiert).
//  * Digitalkomparatoren 0..7 (15.3.7): ADCDCCTLn/ADCDCCMPn, Bänder low/mid/high, Betriebsarten
//    Always, Once, Hysteresis Always, Hysteresis Once (Bild 15-12..15-14); Interrupt -> ADCDCISC;
//    ADCDCRIC setzt den Zustand zurück. Die Trigger-Funktion (CTE, zum PWM-Modul) wird ausgewertet,
//    hat aber kein Ziel (PWM nicht modelliert).
//    Datenblatt-Widerspruch: CIC/CTC beschreiben die Bänder unterschiedlich; das Modell nutzt die
//    lückenlose Einteilung aus CIC: low < COMP0 <= mid < COMP1 <= high.
//    ADCISC.DCINSSn ist laut Tabelle RO (INRDC = "mindestens ein Bit in ADCDCISC") – gelöscht wird
//    über ADCDCISC.
//  * ADCPP/ADCPC/ADCCC mit Reset-Werten, Clock-Gating über RCGCADC (0x638).
// Nicht modelliert (Warnung bei Benutzung): µDMA (ADENn, DMAINRn bleiben 0), Analogkomparator- und
// PWM-Trigger (ADCEMUX 0x1..0x3, 0x6..0x9), ADCTSSEL.
//
// Monitor:  sysbus.adc0 SetVoltage 0 1.65      AIN0 (PE3) auf 1,65 V (gilt für beide Module)
//           sysbus.adc0 GetVoltage 0
//           sysbus.adc0 NoiseLsb 2.0           Rauschen (Standardabweichung in LSB, Reset: 0)
//           sysbus.sysctl ChipTemperature 40   Temperatur für den internen Sensor (°C)
using System;
using System.Collections.Generic;
using Antmicro.Renode.Core;
using Antmicro.Renode.Logging;
using Antmicro.Renode.Peripherals.Bus;
using Antmicro.Renode.Peripherals.GPIOPort;
using Antmicro.Renode.Peripherals.Miscellaneous;
using Antmicro.Renode.Peripherals.Timers;
using Antmicro.Renode.Time;

namespace Antmicro.Renode.Peripherals.Analog
{
    public class TivaADC : IDoubleWordPeripheral, IKnownSize
    {
        // clockBit: Bit in RCGCADC (ADC0 = 0, ADC1 = 1); vdda/vrefaPlus: Referenzspannungen in Volt
        // (EK-TM4C1294XL: beide 3,3 V)
        public TivaADC(IMachine machine, TivaSysCtl sysCtl, int clockBit, double vdda = 3.3, double vrefaPlus = 3.3)
        {
            this.machine = machine;
            this.sysCtl = sysCtl;
            this.clockBit = clockBit;
            Vdda = vdda;
            VrefaPlus = vrefaPlus;
            IRQ0 = new GPIO();
            IRQ1 = new GPIO();
            IRQ2 = new GPIO();
            IRQ3 = new GPIO();
            irqs = new[] { IRQ0, IRQ1, IRQ2, IRQ3 };
            converter = new LimitTimer(machine.ClockSource, 16000000, this, "conversion", 1, Direction.Descending,
                enabled: false, workMode: WorkMode.OneShot, eventEnabled: true);
            converter.LimitReached += OnStepDone;
            sysCtl.AdcTrigger += OnTrigger;
            sysCtl.AdcGlobalSync += OnGlobalSync;
            Reset();
        }

        public long Size { get { return 0x1000; } }

        // Interrupt je Sample Sequencer (INT_ADCnSS0..3)
        public GPIO IRQ0 { get; private set; }
        public GPIO IRQ1 { get; private set; }
        public GPIO IRQ2 { get; private set; }
        public GPIO IRQ3 { get; private set; }

        public double Vdda { get; set; }
        public double VrefaPlus { get; set; }

        // Rauschen jeder Einzelwandlung (Standardabweichung in LSB); 0 = ideal
        public double NoiseLsb { get; set; }

        // Anzahl der fertigen Ergebnisse (FIFO oder Komparator) seit dem Reset, z. B. für Tests
        public ulong ConversionCount { get; private set; }

        // ---- Analogeingänge (AIN0..AIN19 = Pins, Tabelle 15-1) ------------------------------------

        public void SetVoltage(int ain, double volts)
        {
            int pin;
            var port = AinPort(ain, out pin);
            if(port == null)
            {
                this.Log(LogLevel.Warning, "ADC: AIN{0} does not exist (0..19) or its GPIO port is missing", ain);
                return;
            }
            port.SetAnalogInput(pin, volts);
        }

        public double GetVoltage(int ain)
        {
            int pin;
            var port = AinPort(ain, out pin);
            if(port == null) return 0;
            bool floating;
            return port.PinVoltage(pin, out floating);
        }

        // Pin des Kanals, z. B. "PE3"
        public string AinPin(int ain)
        {
            return ain >= 0 && ain < AinPins.Length ? AinPins[ain] : "-";
        }

        // ---- Register ------------------------------------------------------------------------------

        public uint ReadDoubleWord(long offset)
        {
            if(!ClockOk()) return 0;
            bool peek = TivaSysCtl.Peeking;
            if(!peek) TryStart();     // z. B. PLL inzwischen eingeschaltet
            if(offset >= Ssmux0 && offset < Ssmux0 + 4 * SsStride)
            {
                int n = (int)((offset - Ssmux0) / SsStride);
                switch((offset - Ssmux0) % SsStride)
                {
                    case 0x00: return ssmux[n];
                    case 0x04: return ssctl[n];
                    case 0x08: return FifoPop(n, peek);
                    case 0x0C: return Fstat(n);
                    case 0x10: return ssop[n];
                    case 0x14: return ssdc[n];
                    case 0x18: return ssemux[n];
                    case 0x1C: return sstsh[n];
                }
            }
            if(offset >= Dcctl0 && offset < Dcctl0 + 8 * 4) return dcctl[(offset - Dcctl0) / 4];
            if(offset >= Dccmp0 && offset < Dccmp0 + 8 * 4) return dccmp[(offset - Dccmp0) / 4];
            switch(offset)
            {
                case Actss: return actss | (Busy ? ActssBusy : 0u);
                case Ris: return ris | (dcisc != 0 ? RisInrdc : 0u);
                case Im: return im;
                case Isc: return IscValue();
                case Ostat: return ostat;
                case Emux: return emux;
                case Ustat: return ustat;
                case Tssel: return tssel;
                case Sspri: return sspri;
                case Spc: return spc;
                case Pssi: return syncWait ? PssiSyncwait : 0u;   // SSn sind nur schreibbar
                case Sac: return sac;
                case Dcisc: return dcisc;
                case Ctl: return sysCtl.AdcSharedCtl;
                case Dcric: return 0;
                case Pp: return PpValue;
                case Pc: return pc;
                case Cc: return cc;
                default:
                    if(!peek) Warn("rd" + offset, string.Format("reading offset 0x{0:X3} is not a register (returns 0).", offset));
                    return 0;
            }
        }

        public void WriteDoubleWord(long offset, uint value)
        {
            if(!ClockOk()) return;
            if(offset >= Ssmux0 && offset < Ssmux0 + 4 * SsStride)
            {
                WriteSequencer((int)((offset - Ssmux0) / SsStride), (offset - Ssmux0) % SsStride, value);
            }
            else if(offset >= Dcctl0 && offset < Dcctl0 + 8 * 4)
            {
                WriteDcCtl((int)((offset - Dcctl0) / 4), value);
            }
            else if(offset >= Dccmp0 && offset < Dccmp0 + 8 * 4)
            {
                int u = (int)((offset - Dccmp0) / 4);
                dccmp[u] = value & DccmpMask;
                if(((value >> 16) & 0xFFF) < (value & 0xFFF))
                {
                    Warn("cmp" + u, string.Format("ADCDCCMP{0}: COMP1 (0x{1:X3}) < COMP0 (0x{2:X3}) – data sheet: COMP1 must be >= COMP0, otherwise unpredictable results.", u, (value >> 16) & 0xFFF, value & 0xFFF));
                }
            }
            else
            {
                switch(offset)
                {
                    case Actss: WriteActss(value); break;
                    case Im:
                        im = value & ImMask;
                        if(BitCount((im >> 16) & 0xF) > 1)
                        {
                            Warn("dconss", "ADCIM: more than one DCONSSn bit set – data sheet: the digital comparator interrupt (INRDC) is then masked and reaches no interrupt line.");
                        }
                        if((im & ImDmaMask) != 0) Warn("dmamask", "ADCIM: DMAMASKn set, but µDMA is not modelled (DMAINRn never becomes 1).");
                        break;
                    case Isc: ris &= ~(value & (RisInrMask | RisDmaMask)); break;
                    case Ostat: ostat &= ~(value & 0xF); break;
                    case Ustat: ustat &= ~(value & 0xF); break;
                    case Emux: WriteEmux(value); break;
                    case Tssel:
                        tssel = value & TsselMask;
                        if(tssel != 0) Warn("tssel", "ADCTSSEL: only PWM module 0 exists (values 0x1-0x3 are reserved); PWM triggers are not modelled anyway.");
                        break;
                    case Sspri: sspri = value & SspriMask; CheckPriorities(); break;
                    case Spc: spc = value & 0xF; break;
                    case Pssi: WritePssi(value); break;
                    case Sac:
                        sac = value & 0x7;
                        if(sac == 7) Warn("sac7", "ADCSAC.AVG = 0x7 is reserved (unpredictable results) – the simulator does not average.");
                        break;
                    case Dcisc: dcisc &= ~(value & 0xFF); break;
                    case Ctl:
                        if((value & ~CtlVref) != 0) Warn("ctlBits", string.Format("ADCCTL = 0x{0:X}: only bit 0 (VREF) exists.", value));
                        sysCtl.AdcSharedCtl = value & CtlVref;
                        break;
                    case Dcric: WriteDcric(value); break;
                    case Pc:
                        if((value & 0xF) != 1 && (value & 0xF) != 3 && (value & 0xF) != 5 && (value & 0xF) != 7)
                        {
                            Warn("pc", string.Format("ADCPC.MCR = 0x{0:X} is reserved (allowed: 0x1 eighth, 0x3 quarter, 0x5 half, 0x7 full rate) – the simulator uses full rate.", value & 0xF));
                        }
                        pc = value & 0xF;
                        break;
                    case Cc: WriteCc(value); break;
                    case Ris: case Pp:
                        Warn("ro" + offset, string.Format("write to offset 0x{0:X3}: the register is read-only (ignored).", offset));
                        break;
                    default:
                        Warn("wr" + offset, string.Format("writing offset 0x{0:X3}: not a register (ignored).", offset));
                        break;
                }
            }
            TryStart();
            UpdateIrq();
        }

        public void Reset()
        {
            converter.Enabled = false;
            actss = ris = im = ostat = ustat = emux = tssel = spc = sac = dcisc = 0;
            sspri = SspriReset;
            pc = PcReset;
            cc = CcReset;
            ssmux = new uint[4]; ssctl = new uint[4]; ssop = new uint[4]; ssdc = new uint[4];
            ssemux = new uint[4]; sstsh = new uint[4];
            dcctl = new uint[8]; dccmp = new uint[8];
            fifo = new uint[4][];
            for(int n = 0; n < 4; n++) fifo[n] = new uint[Depth[n]];
            head = new int[4]; tail = new int[4]; count = new int[4];
            pending = new bool[4]; held = new bool[4];
            syncWait = false;
            curSeq = -1; curStep = 0;
            pauseOwed = 0;
            clockLatched = false;
            clockWarned = false;
            dcPrevInt = new bool[8]; dcHystInt = new bool[8]; dcPrevTrig = new bool[8]; dcHystTrig = new bool[8];
            ConversionCount = 0;
            warned = new HashSet<string>();
            foreach(var irq in irqs) irq.Unset();
        }

        // ---- Register schreiben ------------------------------------------------------------------

        private void WriteActss(uint value)
        {
            if((value & ~(ActssMask | ActssBusy)) != 0) Warn("actssBits", string.Format("ADCACTSS = 0x{0:X}: only ASEN3:0 and ADEN3:0 are writable (BUSY is read-only).", value));
            uint old = actss;
            actss = value & ActssMask;
            if((actss & ActssAdenMask) != 0) Warn("aden", "ADCACTSS.ADENn (µDMA) is not modelled – read the results from the FIFO.");
            for(int n = 0; n < 4; n++)
            {
                bool was = ((old >> n) & 1) != 0, now = Enabled(n);
                if(was && !now)
                {
                    pending[n] = false;
                    held[n] = false;
                    if(curSeq == n)
                    {
                        Warn("abort" + n, string.Format("sample sequencer {0} disabled (ASEN{0} = 0) while it was converting: the sequence is aborted.", n));
                        converter.Enabled = false;
                        curSeq = -1;
                    }
                }
                if(!was && now && Em(n) == EmAlways) pending[n] = true;
            }
            CheckPriorities();
        }

        private void WriteEmux(uint value)
        {
            uint old = emux;
            emux = value & 0xFFFF;
            for(int n = 0; n < 4; n++)
            {
                uint em = Em(n);
                if(((old >> (4 * n)) & 0xF) == em) continue;
                if(Enabled(n)) Warn("emuxRun" + n, string.Format("ADCEMUX.EM{0} changed while sample sequencer {0} is enabled. Data sheet 15.4.2: disable it first (ASEN{0} = 0).", n));
                if(em >= 0x1 && em <= 0x3) Warn("emuxComp" + n, string.Format("ADCEMUX.EM{0} = 0x{1:X} (analog comparator) is not modelled: no trigger.", n, em));
                else if(em >= 0x6 && em <= 0x9) Warn("emuxPwm" + n, string.Format("ADCEMUX.EM{0} = 0x{1:X} (PWM generator) is not modelled: no trigger.", n, em));
                else if(em >= 0xA && em <= 0xD) Warn("emuxRes" + n, string.Format("ADCEMUX.EM{0} = 0x{1:X} is reserved: no trigger.", n, em));
                if(em == EmAlways && Enabled(n)) pending[n] = true;
            }
        }

        private void WritePssi(uint value)
        {
            if((value & ~(PssiSsMask | PssiSyncwait | PssiGsync)) != 0) Warn("pssiBits", string.Format("ADCPSSI = 0x{0:X}: reserved bits set.", value));
            uint ss = value & PssiSsMask;
            syncWait = (value & PssiSyncwait) != 0;
            for(int n = 0; n < 4; n++)
            {
                if(((ss >> n) & 1) == 0) continue;
                if(!Enabled(n))
                {
                    Warn("pssiOff" + n, string.Format("ADCPSSI.SS{0} written, but sample sequencer {0} is disabled (ASEN{0} = 0): the trigger is ignored.", n));
                    continue;
                }
                if(Em(n) == EmNever)
                {
                    Warn("pssiNever" + n, string.Format("ADCPSSI.SS{0} written, but ADCEMUX.EM{0} = 0xE (never trigger): no trigger reaches the ADC.", n));
                    continue;
                }
                if(syncWait) held[n] = true; else pending[n] = true;
            }
            if((value & PssiGsync) != 0) sysCtl.RaiseAdcGlobalSync();
        }

        private void WriteSequencer(int n, long reg, uint value)
        {
            uint nibMask = Depth[n] == 8 ? 0xFFFFFFFFu : Depth[n] == 4 ? 0xFFFFu : 0xFu;
            uint bitMask = Depth[n] == 8 ? 0x11111111u : Depth[n] == 4 ? 0x1111u : 0x1u;
            string name;
            switch(reg)
            {
                case 0x00: ssmux[n] = value & nibMask; name = "SSMUX"; break;
                case 0x04:
                    ssctl[n] = value & nibMask; name = "SSCTL";
                    for(int i = 0; i < Depth[n]; i++)
                    {
                        uint nib = (ssctl[n] >> (4 * i)) & 0xF;
                        if((nib & (CtlTs | CtlD)) == (CtlTs | CtlD))
                        {
                            Warn("tsd" + n, string.Format("ADCSSCTL{0}: TS{1} and D{1} both set – the temperature sensor has no differential option (data sheet: D must not be set with TS).", n, i));
                        }
                    }
                    break;
                case 0x08: case 0x0C:
                    Warn("roFifo" + n, string.Format("write to ADCSSFIFO{0}/ADCSSFSTAT{0}: read-only (ignored).", n));
                    return;
                case 0x10: ssop[n] = value & bitMask; name = "SSOP"; break;
                case 0x14: ssdc[n] = value & nibMask; name = "SSDC"; break;
                case 0x18: ssemux[n] = value & bitMask; name = "SSEMUX"; break;
                default: sstsh[n] = value & nibMask; name = "SSTSH"; break;
            }
            if((value & ~(reg == 0x10 || reg == 0x18 ? bitMask : nibMask)) != 0)
            {
                Warn("res" + name + n, string.Format("ADC{0}{1} = 0x{2:X}: reserved bits set (sequencer {1} has {3} step(s)).", name, n, value, Depth[n]));
            }
            if(Enabled(n))
            {
                Warn("cfgRun" + name + n, string.Format("ADC{0}{1} written while sample sequencer {1} is enabled. Data sheet 15.4.2: configure with ASEN{1} = 0 to prevent erroneous execution.", name, n));
            }
        }

        private void WriteDcCtl(int u, uint value)
        {
            dcctl[u] = value & DcctlMask;
            uint cic = (value >> 2) & 3, cim = value & 3, ctc = (value >> 10) & 3, ctm = (value >> 8) & 3;
            if(cic == 2 || ctc == 2) Warn("dcRes" + u, string.Format("ADCDCCTL{0}: CIC/CTC = 0x2 is reserved.", u));
            if((cic == 1 && cim >= 2) || (ctc == 1 && ctm >= 2))
            {
                Warn("dcHyst" + u, string.Format("ADCDCCTL{0}: hysteresis modes are only defined for the low and high band (CIC/CTC = 0x0 or 0x3).", u));
            }
            if((value & DcctlCte) != 0) Warn("dcCte", "ADCDCCTLn.CTE: the comparator trigger goes to the PWM module, which is not modelled (no effect).");
        }

        private void WriteDcric(uint value)
        {
            for(int u = 0; u < 8; u++)
            {
                if(((value >> u) & 1) != 0) { dcPrevInt[u] = false; dcHystInt[u] = false; }
                if(((value >> (16 + u)) & 1) != 0) { dcPrevTrig[u] = false; dcHystTrig[u] = false; }
            }
        }

        private void WriteCc(uint value)
        {
            if((value & ~CcMask) != 0) Warn("ccBits", string.Format("ADCCC = 0x{0:X}: only CLKDIV (9:4) and CS (3:0) exist.", value));
            cc = value & CcMask;
            uint cs = cc & CcCsMask;
            if(cs > CcCsMosc) Warn("ccRes", string.Format("ADCCC.CS = 0x{0:X} is reserved (0 PLL VCO, 1 ALTCLK/PIOSC, 2 MOSC).", cs));
            if(clockBit != 0)
            {
                Warn("cc1", "ADC1_CC_R written: the ADC clock of both modules is set in ADC0_CC_R only (data sheet 15.3.2.7) – ADC1's value has no effect.");
                return;
            }
            if(sysCtl.PllPowered)
            {
                clockLatched = true;
            }
            else
            {
                Warn("ccNoPll", "ADC0_CC_R written while the PLL is off: the ADC does not take over the clock setting. Data sheet 15.3.2.7: " +
                     "first power up the PLL (SYSCTL_PLLFREQ0_R |= SYSCTL_PLLFREQ0_PLLPWR, wait for SYSCTL_PLLSTAT_R LOCK), then write ADC0_CC_R, then power the PLL off again.");
            }
        }

        // ---- Trigger und Ablauf ------------------------------------------------------------------

        private void OnTrigger(int source)
        {
            if(!sysCtl.IsClockEnabled(RcgcAdc, clockBit)) return;
            bool any = false;
            for(int n = 0; n < 4; n++)
            {
                if(Enabled(n) && Em(n) == (uint)source)
                {
                    pending[n] = true;
                    any = true;
                }
            }
            if(any)
            {
                TryStart();
                UpdateIrq();
            }
        }

        private void OnGlobalSync()
        {
            bool any = false;
            for(int n = 0; n < 4; n++)
            {
                if(held[n])
                {
                    held[n] = false;
                    if(Enabled(n)) { pending[n] = true; any = true; }
                }
            }
            syncWait = false;
            if(any) TryStart();
        }

        // Wandler frei: die wartende Sequenz mit der höchsten Priorität starten
        private void TryStart()
        {
            if(curSeq >= 0) return;
            int best = -1;
            uint bestPri = 99;
            for(int n = 0; n < 4; n++)
            {
                if(!pending[n] || !Enabled(n)) continue;
                uint pri = (sspri >> (4 * n)) & 3;
                if(pri < bestPri) { best = n; bestPri = pri; }
            }
            if(best < 0) return;
            double f;
            if(!ConversionClock(out f)) return;
            if(!backToBack) pauseOwed = 0;  // Wandler war frei: die Pause ist längst vorbei
            pending[best] = false;
            curSeq = best;
            curStep = 0;
            ScheduleStep(true, f);
        }

        // Dauer eines Schritts in ADC-Takten: 2^AVG * (NSH + 12) Wandlung, dazwischen die ADCPC-Pause
        private void ScheduleStep(bool first, double f)
        {
            int n = curSeq, i = curStep;
            uint tsh = (sstsh[n] >> (4 * i)) & 0xF;
            ulong nsh = Nsh(n, i, tsh);
            ulong pause = PauseClocks();
            ulong samples = AvgSamples();
            ulong clocks = samples * (nsh + 12) + (samples - 1) * pause + pauseOwed;
            // PHASE verschiebt das Abtastraster: nur beim Start aus dem Leerlauf, nicht bei direkt
            // anschließenden Sequenzen (Dauerbetrieb behält seine Rate)
            if(first && !backToBack) clocks += spc & 0xF;
            pauseOwed = pause;
            converter.Enabled = false;
            converter.Frequency = (ulong)Math.Max(1.0, Math.Round(f));
            converter.Mode = WorkMode.OneShot;
            converter.Limit = Math.Max(1UL, clocks);
            converter.ResetValue();
            converter.Enabled = true;
        }

        private void OnStepDone()
        {
            converter.Enabled = false;
            int n = curSeq, i = curStep;
            if(n < 0) return;
            uint nib = (ssctl[n] >> (4 * i)) & 0xF;
            uint code = Convert(n, i, nib);
            ConversionCount++;
            if(((ssop[n] >> (4 * i)) & 1) != 0)
            {
                Compare((int)((ssdc[n] >> (4 * i)) & 0x7), code);
            }
            else
            {
                FifoPush(n, code);
            }
            if((nib & CtlIe) != 0) ris |= 1u << n;
            bool end = (nib & CtlEnd) != 0;
            if(!end && i == Depth[n] - 1)
            {
                Warn("noEnd" + n, string.Format("sample sequencer {0}: no END bit set in ADCSSCTL{0} – data sheet: unpredictable behavior. The simulator ends after step {1}.", n, i));
                end = true;
            }
            if(end)
            {
                curSeq = -1;
                if(Enabled(n) && Em(n) == EmAlways) pending[n] = true;
                backToBack = true;           // nächste Sequenz direkt anschließend: ADCPC-Pause gilt
                TryStart();
                backToBack = false;
            }
            else
            {
                curStep++;
                double f;
                if(ConversionClock(out f))
                {
                    ScheduleStep(false, f);
                }
                else
                {
                    curSeq = -1;   // Takt weg: Sequenz bricht ab
                }
            }
            UpdateIrq();
        }

        // ADC-Takt in Hz; false = kein Takt (Warnung, Sequenz wartet)
        private bool ConversionClock(out double f)
        {
            var master = Master();
            uint c = master.cc;
            uint cs = c & CcCsMask;
            f = 0;
            string problem = null;
            if(cs == CcCsSyspll)
            {
                f = sysCtl.PllVcoFrequency / (((c >> 4) & 0x3F) + 1);
                if(!sysCtl.PllPowered) problem = "ADC0_CC_R.CS = 0 (PLL VCO) selected, but the PLL is off (SYSCTL_PLLFREQ0_R PLLPWR = 0).";
            }
            else if(cs == CcCsPiosc || cs == CcCsMosc)
            {
                f = cs == CcCsMosc ? sysCtl.MoscFrequency : sysCtl.AltClockFrequency;
                if(!master.clockLatched && !sysCtl.PllPowered)
                {
                    problem = "the ADC has no conversion clock: on the TM4C129 the PLL must run while ADC0_CC_R is written " +
                              "(data sheet 15.3.2.7). Power up the PLL (SYSCTL_PLLFREQ0_R |= SYSCTL_PLLFREQ0_PLLPWR), wait for " +
                              "SYSCTL_PLLSTAT_R & 1, write ADC0_CC_R = 0x1 (PIOSC), power the PLL off. Until then no sample is converted.";
                }
            }
            else
            {
                problem = string.Format("ADC0_CC_R.CS = 0x{0:X} is reserved: no conversion clock.", cs);
            }
            if(problem == null && f <= 0) problem = "the ADC clock frequency is 0.";
            if(problem != null)
            {
                if(!clockWarned) this.Log(LogLevel.Warning, "ADC{0}: {1}", clockBit, problem);
                clockWarned = true;
                return false;
            }
            clockWarned = false;
            if(f > 32e6) Warn("fast", string.Format("ADC clock {0:0.###} MHz > 32 MHz (data sheet maximum, 2 Msps).", f / 1e6));
            if(sysCtl.SystemClockFrequency < f)
            {
                Warn("sysclk", string.Format("system clock {0:0.###} MHz < ADC clock {1:0.###} MHz – data sheet 15.3.2.7: the system clock must be at least the ADC clock.",
                    sysCtl.SystemClockFrequency / 1e6, f / 1e6));
            }
            return true;
        }

        private ulong Nsh(int n, int i, uint tsh)
        {
            ulong nsh;
            switch(tsh)
            {
                case 0x0: nsh = 4; break;
                case 0x2: nsh = 8; break;
                case 0x4: nsh = 16; break;
                case 0x6: nsh = 32; break;
                case 0x8: nsh = 64; break;
                case 0xA: nsh = 128; break;
                case 0xC: nsh = 256; break;
                default:
                    Warn("tsh" + n, string.Format("ADCSSTSH{0}: TSH{1} = 0x{2:X} is reserved (allowed 0x0, 0x2, … 0xC) – the simulator uses 4 ADC clocks.", n, i, tsh));
                    nsh = 4;
                    break;
            }
            return nsh;
        }

        private ulong PauseClocks()
        {
            switch(pc & 0xF)
            {
                case 0x1: return 112;
                case 0x3: return 48;
                case 0x5: return 16;
                default: return 0;
            }
        }

        private ulong AvgSamples()
        {
            return sac >= 1 && sac <= 6 ? 1UL << (int)sac : 1UL;
        }

        // ---- Wandlung ------------------------------------------------------------------------------

        private uint Convert(int n, int i, uint nib)
        {
            uint mux = (ssmux[n] >> (4 * i)) & 0xF;
            bool ext = ((ssemux[n] >> (4 * i)) & 1) != 0;
            double vref = (sysCtl.AdcSharedCtl & CtlVref) != 0 ? VrefaPlus : Vdda;
            Func<double, uint> code;
            if((nib & CtlTs) != 0)
            {
                if(((sstsh[n] >> (4 * i)) & 0xF) < 0x4)
                {
                    Warn("tsTsh" + n, string.Format("sequencer {0} step {1} reads the temperature sensor with a sample-and-hold time below 16 ADC clocks – data sheet: use TSH >= 0x4.", n, i));
                }
                double t = sysCtl.ChipTemperature;
                double v = 2.7 - (t + 55.0) / 75.0;
                code = noise => Single(v, vref, noise);
            }
            else if((nib & CtlD) != 0)
            {
                if(mux > 9)
                {
                    Warn("diffPair" + n, string.Format("sequencer {0} step {1}: differential pair {2} does not exist (0..9) – result 0.", n, i, mux));
                    return 0;
                }
                double vp = Channel((int)(2 * mux)), vm = Channel((int)(2 * mux + 1));
                code = noise => Clamp(2048.0 + (vp - vm) * 2048.0 / vref + noise);
            }
            else
            {
                int ain = (int)mux + (ext ? 16 : 0);
                if(ain > 19)
                {
                    Warn("ain" + ain, string.Format("sequencer {0} step {1} selects AIN{2}, which does not exist on this device (data sheet: undefined behavior) – result 0.", n, i, ain));
                    return 0;
                }
                double v = Channel(ain);
                code = noise => Single(v, vref, noise);
            }
            ulong samples = AvgSamples();
            ulong sum = 0;
            for(ulong k = 0; k < samples; k++) sum += code(Noise());
            return (uint)(sum / samples);
        }

        private static uint Single(double v, double vref, double noise)
        {
            return Clamp(v * 4096.0 / vref + noise);
        }

        private static uint Clamp(double x)
        {
            double c = Math.Floor(x + 1e-9);   // 1,65 V * 4096 / 3,3 V = 2047,99999… in double
            if(c < 0) return 0;
            if(c > 4095) return 4095;
            return (uint)c;
        }

        private double Noise()
        {
            if(NoiseLsb <= 0) return 0;
            // Box-Muller, fester Startwert: wiederholbare Messreihen
            double u1 = 1.0 - random.NextDouble(), u2 = random.NextDouble();
            return NoiseLsb * Math.Sqrt(-2.0 * Math.Log(u1)) * Math.Cos(2 * Math.PI * u2);
        }

        // Spannung an AINn, wie der ADC sie sieht
        private double Channel(int ain)
        {
            int pin;
            var port = AinPort(ain, out pin);
            string p = AinPin(ain);
            if(port == null) return 0;
            if(!port.IsAnalogMode(pin))
            {
                Warn("amsel" + ain, string.Format("AIN{0} ({1}) is sampled, but GPIO_PORT{2}_AHB_AMSEL_R bit {3} is 0: the analog isolation is active, the ADC does not see the pin (reads 0). " +
                    "Data sheet 15.4.1 step 5: set the AMSEL bit.", ain, p, p[1], pin));
                return 0;
            }
            if(port.IsDigitalEnabled(pin))
            {
                Warn("den" + ain, string.Format("AIN{0} ({1}) is sampled with GPIO_PORT{2}_AHB_DEN_R bit {3} = 1. Data sheet 15.4.1 step 4: clear DEN for analog inputs.", ain, p, p[1], pin));
            }
            bool floating;
            double v = port.PinVoltage(pin, out floating);
            if(floating)
            {
                Warn("open" + ain, string.Format("AIN{0} ({1}) is open (no voltage connected): on the board the result would be random, the simulator reads 0 V. " +
                    "Set a voltage, e.g. sysbus.adc0 SetVoltage {0} 1.65", ain, p));
            }
            return v;
        }

        private TivaGPIOPort AinPort(int ain, out int pin)
        {
            pin = -1;
            if(ain < 0 || ain >= AinPins.Length) return null;
            string name = AinPins[ain];
            pin = name[2] - '0';
            IPeripheral per;
            if(!machine.TryGetByName("sysbus.gpio" + name[1], out per)) return null;
            return per as TivaGPIOPort;
        }

        // Tabelle 15-1 (128TQFP)
        private static readonly string[] AinPins =
        {
            "PE3", "PE2", "PE1", "PE0", "PD7", "PD6", "PD5", "PD4", "PE5", "PE4",
            "PB4", "PB5", "PD3", "PD2", "PD1", "PD0", "PK0", "PK1", "PK2", "PK3",
        };

        // ---- FIFO ----------------------------------------------------------------------------------

        private void FifoPush(int n, uint value)
        {
            if(count[n] == Depth[n])
            {
                ostat |= 1u << n;            // voll: der neue Wert wird verworfen
                return;
            }
            fifo[n][head[n]] = value & 0xFFF;
            head[n] = (head[n] + 1) % Depth[n];
            count[n]++;
        }

        private uint FifoPop(int n, bool peek)
        {
            if(count[n] == 0)
            {
                if(!peek) ustat |= 1u << n;   // leer: 0, Zeiger bleiben
                return 0;
            }
            uint v = fifo[n][tail[n]];
            if(!peek)
            {
                tail[n] = (tail[n] + 1) % Depth[n];
                count[n]--;
            }
            return v;
        }

        private uint Fstat(int n)
        {
            uint v = ((uint)head[n] << 4) | (uint)tail[n];
            if(count[n] == 0) v |= FstatEmpty;
            if(count[n] == Depth[n]) v |= FstatFull;
            return v;
        }

        // ---- Digitalkomparator (15.3.7) ------------------------------------------------------------

        private void Compare(int u, uint code)
        {
            uint c0 = dccmp[u] & 0xFFF, c1 = (dccmp[u] >> 16) & 0xFFF;
            uint region = code < c0 ? 0u : code < c1 ? 1u : 3u;
            uint ctl = dcctl[u];
            if((ctl & DcctlCie) != 0 && Evaluate(region, (ctl >> 2) & 3, ctl & 3, ref dcPrevInt[u], ref dcHystInt[u]))
            {
                dcisc |= 1u << u;
            }
            if((ctl & DcctlCte) != 0)
            {
                Evaluate(region, (ctl >> 10) & 3, (ctl >> 8) & 3, ref dcPrevTrig[u], ref dcHystTrig[u]);
            }
        }

        // Betriebsarten Bild 15-12..15-14: 0 Always, 1 Once, 2 Hysteresis Always, 3 Hysteresis Once.
        // Hysterese wird gesetzt im gewählten Band, gelöscht erst im gegenüberliegenden Band.
        private static bool Evaluate(uint region, uint cond, uint mode, ref bool prev, ref bool hyst)
        {
            bool meets = region == cond;
            bool opposite = (cond == 0 && region == 3) || (cond == 3 && region == 0);
            bool assert;
            bool hystBefore = hyst;
            if(meets) hyst = true; else if(opposite) hyst = false;
            switch(mode)
            {
                case 0: assert = meets; break;
                case 1: assert = meets && !prev; break;
                case 2: assert = meets || hyst; break;                         // bis zum Gegenband
                default: assert = meets && !hystBefore && !prev; break;        // einmal, neu erst nach dem Gegenband
            }
            prev = meets;
            return assert;
        }

        // ---- Interrupts ----------------------------------------------------------------------------

        private bool DcReachesLines()
        {
            return dcisc != 0 && BitCount((im >> 16) & 0xF) <= 1;
        }

        private uint IscValue()
        {
            uint v = ris & im & (RisInrMask | RisDmaMask);
            if(DcReachesLines()) v |= im & ImDconssMask;
            return v;
        }

        private void UpdateIrq()
        {
            uint isc = IscValue();
            for(int n = 0; n < 4; n++)
            {
                irqs[n].Set((isc & ((1u << n) | (1u << (8 + n)) | (1u << (16 + n)))) != 0);
            }
        }

        // ---- Hilfen ------------------------------------------------------------------------------

        private bool Enabled(int n)
        {
            return ((actss >> n) & 1) != 0;
        }

        private uint Em(int n)
        {
            return (emux >> (4 * n)) & 0xF;
        }

        private bool Busy
        {
            get
            {
                if(curSeq >= 0) return true;
                for(int n = 0; n < 4; n++)
                {
                    if(Enabled(n) && (pending[n] || Em(n) == EmAlways)) return true;
                }
                return false;
            }
        }

        private void CheckPriorities()
        {
            var seen = new Dictionary<uint, int>();
            for(int n = 0; n < 4; n++)
            {
                if(!Enabled(n)) continue;
                uint pri = (sspri >> (4 * n)) & 3;
                int other;
                if(seen.TryGetValue(pri, out other))
                {
                    Warn("pri" + pri, string.Format("ADCSSPRI: enabled sample sequencers {0} and {1} have the same priority {2} – data sheet 15.3.2.3: priorities must be unique, results are inconsistent.", other, n, pri));
                }
                else
                {
                    seen[pri] = n;
                }
            }
        }

        // ADC0 (dessen ADCCC den Takt beider Module bestimmt)
        private TivaADC Master()
        {
            if(clockBit == 0) return this;
            if(master == null)
            {
                foreach(var p in machine.GetPeripheralsOfType(typeof(TivaADC)))
                {
                    var a = p as TivaADC;
                    if(a != null && a.clockBit == 0) master = a;
                }
            }
            return master ?? this;
        }

        private static int BitCount(uint v)
        {
            int c = 0;
            for(; v != 0; v &= v - 1) c++;
            return c;
        }

        private void Warn(string key, string message)
        {
            if(warned.Add(key)) this.Log(LogLevel.Warning, "ADC{0}: {1}", clockBit, message);
        }

        private bool ClockOk()
        {
            if(sysCtl.IsPeripheralReady(RcgcAdc, clockBit))
            {
                clockGateWarned = false;
                return true;
            }
            if(TivaSysCtl.PeekClockOff()) return false;
            if(!clockGateWarned)
            {
                if(sysCtl.IsClockEnabled(RcgcAdc, clockBit))
                {
                    this.Log(LogLevel.Warning,
                        "ADC{0}: access before the module is ready! After setting RCGCADC bit {0}, wait until PRADC bit {0} is 1 " +
                        "(while(!(SYSCTL_PRADC_R & ...))). If you wait for several modules at once, all bits must be set: (PR & mask) == mask, not != 0. " +
                        "On real hardware this causes a fault.", clockBit);
                }
                else
                {
                    this.Log(LogLevel.Warning,
                        "ADC{0}: access without clock! RCGCADC bit {0} must be set (SysCtlPeripheralEnable). " +
                        "On real hardware this causes a fault.", clockBit);
                }
                clockGateWarned = true;
            }
            return false;
        }

        // Register-Offsets und Bits wie in tm4c1294ncpdt.h (ADC0_..._R, ADC_...); geprüft mit
        // tools/check_header.py
        private const long RcgcAdc = 0x638;
        private const long Actss = 0x000, Ris = 0x004, Im = 0x008, Isc = 0x00C, Ostat = 0x010, Emux = 0x014,
                           Ustat = 0x018, Tssel = 0x01C, Sspri = 0x020, Spc = 0x024, Pssi = 0x028, Sac = 0x030,
                           Dcisc = 0x034, Ctl = 0x038, Dcric = 0xD00, Dcctl0 = 0xE00, Dccmp0 = 0xE40,
                           Pp = 0xFC0, Pc = 0xFC4, Cc = 0xFC8;
        // Sequencer n: Ssmux0 + n * SsStride + (0 MUX, 4 CTL, 8 FIFO, 0xC FSTAT, 0x10 OP, 0x14 DC, 0x18 EMUX, 0x1C TSH)
        private const long Ssmux0 = 0x040, Ssctl0 = 0x044, Ssfifo0 = 0x048, Ssfstat0 = 0x04C, Ssop0 = 0x050,
                           Ssdc0 = 0x054, Ssemux0 = 0x058, Sstsh0 = 0x05C, SsStride = 0x020,
                           Ssmux3 = 0x0A0, Ssctl3 = 0x0A4, Ssfifo3 = 0x0A8, Ssfstat3 = 0x0AC, Sstsh3 = 0x0BC;
        private const uint ActssBusy = 0x00010000, ActssMask = 0x00000F0F, ActssAdenMask = 0x00000F00;
        private const uint RisInrdc = 0x00010000, RisInrMask = 0x0000000F, RisDmaMask = 0x00000F00;
        private const uint ImMask = 0x000F0F0F, ImDmaMask = 0x00000F00, ImDconssMask = 0x000F0000;
        private const uint EmAlways = 0xF, EmNever = 0xE;
        private const uint PssiGsync = 0x80000000, PssiSyncwait = 0x08000000, PssiSsMask = 0x0000000F;
        private const uint CtlVref = 0x00000001;
        private const uint CtlD = 0x1, CtlEnd = 0x2, CtlIe = 0x4, CtlTs = 0x8;   // Nibble in ADCSSCTLn (D0, END0, IE0, TS0)
        private const uint FstatEmpty = 0x00000100, FstatFull = 0x00001000;
        private const uint DcctlCie = 0x00000010, DcctlCte = 0x00001000, DcctlMask = 0x00001F1F;
        private const uint DccmpMask = 0x0FFF0FFF;
        private const uint TsselMask = 0x30303030;
        private const uint SspriMask = 0x00003333, SspriReset = 0x00003210;
        private const uint CcMask = 0x000003FF, CcCsMask = 0x0000000F, CcCsSyspll = 0x0, CcCsPiosc = 0x1, CcCsMosc = 0x2;
        private const uint CcReset = 0x00000001, PcReset = 0x00000007;
        private const uint PpValue = 0x01B02147;   // Reset-Wert laut Datenblatt (APSHT, TS, 12 Bit, 8 DC, 20 Kanäle, MCR = 7)

        private static readonly int[] Depth = { 8, 4, 4, 1 };

        private readonly IMachine machine;
        private readonly TivaSysCtl sysCtl;
        private readonly int clockBit;
        private readonly GPIO[] irqs;
        private readonly LimitTimer converter;
        private readonly Random random = new Random(1234);
        private TivaADC master;

        private uint actss, ris, im, ostat, ustat, emux, tssel, sspri, spc, sac, dcisc, pc, cc;
        private uint[] ssmux, ssctl, ssop, ssdc, ssemux, sstsh, dcctl, dccmp;
        private uint[][] fifo;
        private int[] head, tail, count;
        private bool[] pending, held;
        private bool syncWait, backToBack;
        private int curSeq, curStep;
        private ulong pauseOwed;
        private bool clockLatched, clockWarned, clockGateWarned;
        private bool[] dcPrevInt, dcHystInt, dcPrevTrig, dcHystTrig;
        private HashSet<string> warned;
    }
}
