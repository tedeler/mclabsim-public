// GPIO-Port des TM4C1294 (AHB-Adressen 0x40058000 ff., je 4 KB), nach Datenblatt SPMS433 Kap. 10.
//
// Modelliert:
//  * GPIODATA mit Adressmaske (Bits 9:2 der Adresse wählen die Pins), GPIODIR, GPIOAFSEL, GPIODEN,
//    GPIOPUR/GPIOPDR (ein gesetztes PDR-Bit löscht das PUR-Bit und umgekehrt), Interrupts
//    (GPIOIS, IBE, IEV, IM, RIS, MIS, ICR), GPIOLOCK/GPIOCR (Commit-Schutz von PC0..3, PD7, PE7)
//  * Clock-Gating: Zugriffe ohne freigegebenen Takt (RCGCGPIO) werden ignoriert und gemeldet
//  * Pin treibt nach außen nur, wenn DIR = 1, DEN = 1 und AFSEL = 0 ("GPIO-Ausgang")
//  * Lesen von GPIODATA (10.3.1): Ausgänge liefern den zuletzt geschriebenen Wert, Eingänge den
//    Pegel am Pin – aber nur mit DEN = 1. Ohne DEN gelangt die Pinspannung nicht in den
//    Empfänger, das Bit liest sich als 0.
//  * Ein Eingang, den niemand treibt und der weder Pull-up noch Pull-down hat, ist offen:
//    Er liest sich als 0 (auf dem Board: zufällig).
//  * Widerstände auf der Platine (nicht im Chip): ExternalPullUp / ExternalPullDown (Bitmaske der Pins),
//    gesetzt vom Versuch ("pull": "up" eines Tasters in der Versuchs-JSON). Sie wirken wie PUR/PDR,
//    bleiben bei einem Reset erhalten; ein Pull der Firmware in die Gegenrichtung hat Vorrang.
//  * Analogeingänge für den ADC (sim/models/TivaADC.cs): SetAnalogInput legt eine Spannung von außen
//    an den Pin (Monitor: sysbus.gpioE SetAnalogInput 3 1.65 = AIN0), PinVoltage liefert, was der ADC
//    misst (analoge Quelle, sonst 0 V / 3,3 V des digitalen Pegels). GPIOAMSEL wird vom ADC abgefragt
//    (IsAnalogMode).
//  * GPIOADCCTL (10.3.2.2): ein Interrupt-Ereignis eines Pins mit GPIOIM = 1 und ADCEN = 1 schickt
//    einen Trigger-Puls an die ADC-Module (ADCEMUX = 0x4). Ist GPIOADCCTL von Port B 0, triggert PB4
//    trotzdem (Legacy-Modus laut Datenblatt).
//  * Interrupts je Pin bei Port P und Q (10.3.2.1, Tabelle 2-9, GPIOSI Register 25): Ausgang IRQ ist
//    INT_GPIOP0/Q0, IRQ1..IRQ7 sind INT_GPIOP1..7/Q1..7. GPIOSI.SUM = 1: jeder Pin auf seinem eigenen
//    Vektor. SUM = 0 (Reset): IRQ ist der Summeninterrupt (ODER aller Pins, "legacy aggregated");
//    IRQ1..7 melden weiter ihren Pin – das Datenblatt verlangt, sie dann im NVIC (DISn) zu sperren.
//    Alle anderen Ports haben nur IRQ (ODER aller Pins); GPIOSI gibt es dort nicht (liest 0).
// Alle anderen Register (Treiberstärke, ODR, PCTL, ...) werden nur gespeichert.
//
// Strenge Prüfung (Warnungen erscheinen in der Web-Konsole unter "Diagnose"), je Pin einmal:
//  * Eingang gelesen, aber DEN = 0                -> liest immer 0
//  * offener Eingang gelesen (kein PUR/PDR, nicht angeschlossen bzw. Taster losgelassen)
//  * Ausgang beschrieben, aber DEN = 0             -> Pin wird nicht getrieben
//  * Interrupt freigegeben (IM), aber DEN = 0      -> es kommt nie ein Interrupt
//  * geschützter Pin ohne GPIOLOCK/GPIOCR umkonfiguriert -> Schreiben wirkungslos
//
// Pinpegel für das Oszilloskop (sim/models/Oscilloscope.cs): PadLevel(pin) liefert, was ein Tastkopf am
// Pin messen würde (0 = LOW, 1 = HIGH, 2 = offen/hochohmig), das Ereignis PadChanged meldet jeden Wechsel
// mit virtueller Zeit. Getriebener Ausgang -> Latch; sonst von außen getrieben -> dieser Pegel; sonst
// Pull-up/Pull-down; sonst offen. Alternative Funktion (AFSEL = 1, DEN = 1): Ein Peripheriemodell kann den
// Pin mit RegisterAlternateOutput übernehmen (z. B. U0TX, Ruhepegel HIGH) und mit AlternateOutput einen
// Bitstrom ausgeben (auch mit Zeitpunkten in der Zukunft).
// Timer-CCP-Pins (GPIOPCTL = 3): Der Timer meldet mit SetAlternateDrive, ob er den Pin als Ausgang treibt
// (Compare-Action, PWM) und mit welchem Pegel – der Pin wirkt dann wie ein GPIO-Ausgang (LED, Oszilloskop,
// Gerätemodelle). Treibt er nicht (Capture), ist der Pin ein Eingang; jede Pegeländerung, die der
// Eingangsempfänger sieht (DEN = 1), meldet das Ereignis LevelChanged (Pin, Pegel).
//
// Monitor (bzw. Web-Konsole):  sysbus.gpioJ OnGPIO 0 false     Pin von außen auf LOW treiben
//                              sysbus.gpioJ ReleaseInput 0     Pin nicht mehr treiben (offen)
//                              sysbus.gpioJ ExternalPullUp 0x01  Pull-up-Widerstand auf der Platine an PJ0
using System;
using System.Collections.Generic;
using Antmicro.Renode.Core;
using Antmicro.Renode.Logging;
using Antmicro.Renode.Peripherals.Bus;
using Antmicro.Renode.Peripherals.CPU;
using Antmicro.Renode.Peripherals.Miscellaneous;

namespace Antmicro.Renode.Peripherals.GPIOPort
{
    public class TivaGPIOPort : BaseGPIOPort, IDoubleWordPeripheral, IKnownSize
    {
        // portName: z. B. "N"; clockBit: Bit in RCGCGPIO (A=0 ... N=12 ...)
        public TivaGPIOPort(IMachine machine, TivaSysCtl sysCtl, int clockBit, string portName = "?") : base(machine, 8)
        {
            this.sysCtl = sysCtl;
            this.clockBit = clockBit;
            this.portName = portName;
            this.ownMachine = machine;
            for(int i = 0; i < 8; i++) alt[i] = new Dictionary<int, AltFunction>();
            // Commit-geschützte Pins (Tabelle 10-11): PC[3:0] JTAG/SWD, PD7 und PE7 (NMI)
            protectedPins = portName == "C" ? 0x0Fu : (portName == "D" || portName == "E") ? 0x80u : 0u;
            IRQ = new GPIO();
            perPin = portName == "P" || portName == "Q";
            IRQ1 = new GPIO(); IRQ2 = new GPIO(); IRQ3 = new GPIO(); IRQ4 = new GPIO();
            IRQ5 = new GPIO(); IRQ6 = new GPIO(); IRQ7 = new GPIO();
            pinIrq = new[] { IRQ, IRQ1, IRQ2, IRQ3, IRQ4, IRQ5, IRQ6, IRQ7 };
            Reset();
        }

        public long Size { get { return 0x1000; } }

        // Interrupt-Ausgang zum NVIC (Port P/Q: INT_GPIOx0 = Summe oder Pin 0)
        public GPIO IRQ { get; private set; }
        // Nur Port P/Q: Interrupt je Pin (INT_GPIOx1..7); bei anderen Ports unbenutzt
        public GPIO IRQ1 { get; private set; }
        public GPIO IRQ2 { get; private set; }
        public GPIO IRQ3 { get; private set; }
        public GPIO IRQ4 { get; private set; }
        public GPIO IRQ5 { get; private set; }
        public GPIO IRQ6 { get; private set; }
        public GPIO IRQ7 { get; private set; }

        // true, wenn der Pin einer Peripherie-Funktion zugeordnet ist: AFSEL=1, DEN=1 und im
        // GPIOPCTL-Feld des Pins steht 'function' (z. B. PA1: 1 = U0TX)
        public bool IsPinFunction(int pin, uint function)
        {
            if(pin < 0 || pin > 7) return false;
            uint pctl;
            other.TryGetValue(Pctl, out pctl);
            return ((afsel >> pin) & 1) != 0 && ((den >> pin) & 1) != 0 && ((pctl >> (4 * pin)) & 0xF) == function;
        }

        // Pegeländerung am Eingangsempfänger eines Pins (Pin, neuer Pegel), z. B. für Timer-Capture
        public event Action<int, bool> LevelChanged;

        // Pegel, den der Eingangsempfänger des Pins sieht (z. B. UART-Modemeingänge CTS/DSR/DCD/RI)
        public bool InputLevel(int pin)
        {
            if(pin < 0 || pin > 7) return false;
            return ((ReceiverLevels() >> pin) & 1) != 0;
        }

        public string PortName { get { return portName; } }

        // Wechsel des Pinpegels: (Pin, virtuelle Zeit in us, Pegel 0/1/2 = LOW/HIGH/offen).
        // Nur solange jemand angemeldet ist, wird der Pegel nachgeführt (sonst kostet es nichts).
        public event Action<int, double, int> PadChanged
        {
            add
            {
                lock(padLock)
                {
                    padChanged += value;
                    for(int i = 0; i < 8; i++) padLevels[i] = ComputePad(i);
                }
            }
            remove { lock(padLock) { padChanged -= value; } }
        }

        // Was ein Tastkopf am Pin misst: 0 = LOW, 1 = HIGH, 2 = offen (hochohmig, kein Pull-up/-down)
        public int PadLevel(int pin)
        {
            if(pin < 0 || pin > 7) return 2;
            lock(padLock) { return ComputePad(pin); }
        }

        // Peripheriemodell übernimmt den Pin, wenn er auf die alternative Funktion "function" (GPIOPCTL)
        // eingestellt ist (AFSEL = 1, PCTL, DEN = 1). idleHigh: Pegel ohne laufende Ausgabe.
        public void RegisterAlternateOutput(int pin, int function, bool idleHigh)
        {
            if(pin < 0 || pin > 7) return;
            alt[pin][function] = new AltFunction { Level = idleHigh, Kind = AltKind.Stream };
            UpdatePads();
        }

        // Pin wieder freigeben (z. B. UART auf andere Pins gelegt)
        public void ReleaseAlternateOutput(int pin, int function)
        {
            if(pin < 0 || pin > 7 || !alt[pin].Remove(function)) return;
            UpdatePads();
        }

        // Pegel einer alternativen Funktion zur virtuellen Zeit us (darf in der Zukunft liegen, z. B. die
        // Bits eines UART-Rahmens). Wirkt nur, wenn der Pin gerade für diese Funktion eingestellt ist.
        public void AlternateOutput(int pin, int function, double us, bool level)
        {
            if(pin < 0 || pin > 7 || ActiveAlternate(pin) != function) return;
            var handler = padChanged;
            if(handler != null) handler(pin, us, level ? 1 : 0);
        }

        // Peripherie (Timer-CCP) treibt den Pin jetzt (drive = true) mit 'level' bzw. lässt ihn los
        // (drive = false: Pin ist Eingang der Peripherie). Wirkt nur, wenn der Pin für 'function'
        // eingestellt ist (AFSEL = 1, DEN = 1, GPIOPCTL); sonst wird der Zustand nur gemerkt.
        // us: virtuelle Zeit des Wechsels für das Oszilloskop (< 0: jetzt).
        public void SetAlternateDrive(int pin, int function, bool drive, bool level, double us = -1)
        {
            if(pin < 0 || pin > 7) return;
            AltFunction f;
            if(!alt[pin].TryGetValue(function, out f))
            {
                f = new AltFunction();
                alt[pin][function] = f;
            }
            var kind = drive ? AltKind.Drive : AltKind.Input;
            if(f.Kind == kind && f.Level == level) return;
            uint old = ReceiverLevels();
            f.Kind = kind;
            f.Level = level;
            if(ActiveAlternate(pin) != function) return;
            UpdatePins();
            DetectEdges(old, ReceiverLevels());
            UpdateInterrupt();
            UpdatePads(us);
        }

        // Virtuelle Zeit in us, möglichst auf den Befehl genau (CPU-Zeit wird vorher nachgeführt)
        public double NowUs()
        {
            // Im Simulationsthread (Registerzugriff der Firmware) die CPU-Zeit bis zum aktuellen Befehl
            // nachführen, sonst wäre die Zeit nur auf ein Quantum (Lab-Skripte: 10 us) genau
            ICPU cpu;
            if(ownMachine.SystemBus.TryGetCurrentCPU(out cpu))
            {
                var tcpu = cpu as TranslationCPU;
                if(tcpu != null) tcpu.SyncTime();
            }
            return ownMachine.LocalTimeSource.ElapsedVirtualTime.TotalMicroseconds;
        }

        // Spannung von außen an den Pin legen (z. B. Potentiometer am ADC-Eingang). Der digitale
        // Empfänger sieht HIGH ab VDD/2. ReleaseInput nimmt die Quelle wieder weg.
        public void SetAnalogInput(int pin, double volts)
        {
            if(pin < 0 || pin > 7) return;
            // Monitor übergibt Zahlen u. U. als float (1.65 -> 1,6499999761): auf 1 µV runden
            analogVolts[pin] = Math.Max(0.0, Math.Round(volts, 6));
            analogSet |= 1u << pin;
            DriveInput(pin, volts >= Vdd / 2);
        }

        // Spannung am Pin, wie der ADC sie misst: analoge Quelle; sonst der digitale Pegel (0 V bzw.
        // VDD). floating = Pin offen (niemand treibt, kein Pull-up/-down): der Wert ist dann zufällig.
        public double PinVoltage(int pin, out bool floating)
        {
            floating = false;
            if(pin < 0 || pin > 7) { floating = true; return 0; }
            if((analogSet & (1u << pin)) != 0 && (OutputEnabled() & (1u << pin)) == 0) return analogVolts[pin];
            int pad;
            lock(padLock) { pad = ComputePad(pin); }
            if(pad == 2) { floating = true; return 0; }
            return pad == 1 ? Vdd : 0.0;
        }

        // GPIOAMSEL: Analog-Isolation des Pins aufgehoben (für ADC-Eingänge nötig, 15.4.1 Schritt 5)
        public bool IsAnalogMode(int pin)
        {
            uint v;
            other.TryGetValue(Amsel, out v);
            return pin >= 0 && pin < 8 && ((v >> pin) & 1) != 0;
        }

        public bool IsDigitalEnabled(int pin)
        {
            return pin >= 0 && pin < 8 && ((den >> pin) & 1) != 0;
        }

        public override void OnGPIO(int number, bool value)
        {
            if(number < 0 || number > 7) return;
            analogSet &= ~(1u << number);
            DriveInput(number, value);
        }

        private void DriveInput(int number, bool value)
        {
            uint bit = 1u << number;
            uint old = ReceiverLevels();
            inputDriven |= bit;
            if(value) inputValue |= bit; else inputValue &= ~bit;
            DetectEdges(old, ReceiverLevels());
            UpdateInterrupt();
            UpdatePads();
        }

        // Pin wird von außen nicht mehr getrieben (z. B. Taster gegen GND losgelassen)
        public void ReleaseInput(int number)
        {
            if(number < 0 || number > 7) return;
            uint old = ReceiverLevels();
            inputDriven &= ~(1u << number);
            analogSet &= ~(1u << number);
            DetectEdges(old, ReceiverLevels());
            UpdateInterrupt();
            UpdatePads();
        }

        // Pull-Widerstände auf der Platine (Bitmasken); ein Pin hat höchstens eine Richtung
        public uint ExternalPullUp
        {
            get { return extPu; }
            set { SetExternalPull(value & 0xFF, extPd & ~value & 0xFF); }
        }

        public uint ExternalPullDown
        {
            get { return extPd; }
            set { SetExternalPull(extPu & ~value & 0xFF, value & 0xFF); }
        }

        private void SetExternalPull(uint up, uint down)
        {
            uint old = ReceiverLevels();
            extPu = up;
            extPd = down;
            DetectEdges(old, ReceiverLevels());
            UpdateInterrupt();
            UpdatePads();
        }

        // Wirksame Pulls: Firmware (PUR/PDR) oder Platine; die Firmware hat bei Gegenrichtung Vorrang
        private uint PullUps()
        {
            return (pur | (extPu & ~pdr)) & 0xFF;
        }

        private uint PullDowns()
        {
            return (pdr | (extPd & ~pur)) & 0xFF;
        }

        // Prüft, ob der Pin für die alternative Funktion "function" (GPIOPCTL-Wert) eingestellt ist
        // (Takt, GPIOAFSEL, GPIOPCTL, GPIODEN). Liefert null, wenn alles stimmt, sonst den Fehler.
        public string CheckAlternateFunction(int pin, int function)
        {
            uint bit = 1u << pin;
            var errors = new List<string>();
            if(!sysCtl.IsClockEnabled(RcgcGpio, clockBit)) errors.Add(string.Format("Clock of port {0} is off (RCGCGPIO bit {1})", portName, clockBit));
            if((afsel & bit) == 0) errors.Add("GPIOAFSEL-Bit = 0");
            uint pctl;
            other.TryGetValue(Pctl, out pctl);
            uint pmc = (pctl >> (4 * pin)) & 0xF;
            if(pmc != function) errors.Add(string.Format("GPIOPCTL PMC{0} = {1} statt {2}", pin, pmc, function));
            if((den & bit) == 0) errors.Add("GPIODEN-Bit = 0");
            return errors.Count == 0 ? null : Pin(pin) + ": " + string.Join(", ", errors);
        }

        public uint ReadDoubleWord(long offset)
        {
            if(!ClockOk(offset)) return 0;

            if(offset <= Data)
            {
                uint mask = (uint)((offset >> 2) & 0xFF);
                CheckRead(mask);
                return ReceiverLevels() & mask;
            }

            switch(offset)
            {
                case Dir: return dir;
                case Is: return isLevel;
                case Ibe: return ibe;
                case Iev: return iev;
                case Im: return im;
                case Ris: return ris;
                case Mis: return ris & im;
                case Afsel: return afsel;
                case Pur: return pur;
                case Pdr: return pdr;
                case Den: return den;
                case Lock: return locked ? 1u : 0u;
                case Cr: return cr;
                case Pp: return 0x1;
                case Si: return perPin ? si : 0;
                default:
                    uint value;
                    other.TryGetValue(offset, out value);
                    return value;
            }
        }

        public void WriteDoubleWord(long offset, uint value)
        {
            if(!ClockOk(offset)) return;
            uint old = ReceiverLevels();

            if(offset <= Data)
            {
                uint mask = (uint)((offset >> 2) & 0xFF);
                dataLatch = (dataLatch & ~mask) | (value & mask);
                CheckWrite(mask);
                UpdatePins();
                DetectEdges(old, ReceiverLevels());
                UpdateInterrupt();
                UpdatePads();
                return;
            }

            switch(offset)
            {
                case Dir: dir = value & 0xFF; break;
                case Is: isLevel = value & 0xFF; break;
                case Ibe: ibe = value & 0xFF; break;
                case Iev: iev = value & 0xFF; break;
                case Im: im = value & 0xFF; CheckInterruptPins(); break;
                case Icr: ris &= ~value; break;
                case Afsel: afsel = Committed("GPIOAFSEL", afsel, value); break;
                case Pur:
                    pur = Committed("GPIOPUR", pur, value);
                    pdr &= ~pur;                     // Datenblatt: PUR-Bit setzen löscht PDR-Bit
                    break;
                case Pdr:
                    pdr = Committed("GPIOPDR", pdr, value);
                    pur &= ~pdr;                     // PDR-Bit setzen löscht PUR-Bit
                    break;
                case Den: den = Committed("GPIODEN", den, value); CheckInterruptPins(); break;
                case Lock: locked = value != LockKey; break;
                case Cr:
                    if(locked)
                    {
                        Warn("crLocked", "GPIOCR written without unlocking GPIOLOCK with 0x4C4F434B first: no effect.");
                    }
                    else
                    {
                        cr = value & 0xFF;
                    }
                    break;
                case Si:
                    if(perPin) si = value & 1;
                    else Warn("si", "GPIOSI (offset 0x538) only exists on ports P and Q (data sheet register 25): ignored.");
                    break;
                case Ris: case Mis: case Pp:
                    Warn("ro" + offset, string.Format("Write to offset 0x{0:X3}: the register is read-only (ignored).", offset));
                    break;
                default: other[offset] = value; break;
            }
            UpdatePins();
            DetectEdges(old, ReceiverLevels());
            UpdateInterrupt();
            UpdatePads();
        }

        public override void Reset()
        {
            base.Reset();
            dataLatch = dir = isLevel = ibe = iev = im = ris = afsel = pur = pdr = den = si = 0;
            // Tabelle 10-11: PC[3:0] sind nach Reset JTAG/SWD (AFSEL = DEN = PUR = 1, PCTL = 0x1)
            other = new Dictionary<long, uint>();
            if(portName == "C")
            {
                afsel = den = pur = 0x0F;
                other[Pctl] = 0x1111;
            }
            cr = ~protectedPins & 0xFF;
            locked = true;
            // inputDriven/inputValue bleiben: Pegel, die von außen anliegen (Taster, Sensoren, Pendel),
            // ändern sich durch einen Reset des Mikrocontrollers nicht
            drivenLevels = 0;
            clockWarned = false;
            warned = new HashSet<string>();
            if(pinIrq != null) foreach(var g in pinIrq) g.Unset();
            UpdatePads();
        }

        // Pinpegel neu bestimmen und Wechsel melden (at: virtuelle Zeit in us, < 0 = jetzt)
        private void UpdatePads(double at = -1)
        {
            var handler = padChanged;
            if(handler == null) return;
            List<int> changes = null;
            lock(padLock)
            {
                for(int i = 0; i < 8; i++)
                {
                    int level = ComputePad(i);
                    if(level != padLevels[i])
                    {
                        padLevels[i] = level;
                        if(changes == null) changes = new List<int>();
                        changes.Add(i | (level << 8));
                    }
                }
            }
            if(changes == null) return;
            double now = at >= 0 ? at : NowUs();
            foreach(var c in changes) handler(c & 0xFF, now, c >> 8);
        }

        // Getriebener Ausgang -> Latch; alternative Funktion -> Ruhepegel des Peripheriemodells;
        // von außen getrieben -> dieser Pegel; sonst Pull-up/Pull-down; sonst offen (2)
        private int ComputePad(int i)
        {
            uint bit = 1u << i;
            if((OutputEnabled() & bit) != 0) return (dataLatch & bit) != 0 ? 1 : 0;
            int fn = ActiveAlternate(i);
            if(fn >= 0 && alt[i][fn].Kind != AltKind.Input) return alt[i][fn].Level ? 1 : 0;
            if((inputDriven & bit) != 0) return (inputValue & bit) != 0 ? 1 : 0;
            if((PullUps() & bit) != 0) return 1;
            if((PullDowns() & bit) != 0) return 0;
            return 2;
        }

        // Angemeldete alternative Funktion, auf die der Pin gerade eingestellt ist (-1: keine)
        private int ActiveAlternate(int pin)
        {
            uint bit = 1u << pin;
            if((afsel & bit) == 0 || (den & bit) == 0 || alt[pin].Count == 0) return -1;
            uint pctl;
            other.TryGetValue(Pctl, out pctl);
            int fn = (int)((pctl >> (4 * pin)) & 0xF);
            return alt[pin].ContainsKey(fn) ? fn : -1;
        }

        // Pins, die eine Peripherie gerade treibt (Bit = 1), und ihr Pegel
        private uint AltDriven(out uint levels)
        {
            uint driven = 0;
            levels = 0;
            for(int i = 0; i < 8; i++)
            {
                int fn = ActiveAlternate(i);
                if(fn < 0 || alt[i][fn].Kind != AltKind.Drive) continue;
                driven |= 1u << i;
                if(alt[i][fn].Level) levels |= 1u << i;
            }
            return driven;
        }

        // Pegel am Pin von außen: getrieben, sonst Pull-up/Pull-down, sonst offen (0)
        private uint PadInput()
        {
            return ((inputValue & inputDriven) | (PullUps() & ~inputDriven)) & 0xFF;
        }

        // Was der GPIO-Empfänger sieht (= Lesen von GPIODATA ohne Maske):
        // Ausgänge (DIR = 1, AFSEL = 0) den Latch, alle anderen Pins den Pinpegel, nur mit DEN = 1
        private uint ReceiverLevels()
        {
            uint outputs = dir & ~afsel & 0xFF;
            uint levels = dataLatch & outputs;
            uint altLevels;
            uint altDriven = AltDriven(out altLevels);
            levels |= PadInput() & den & ~outputs & ~altDriven;
            levels |= altLevels & altDriven;
            return levels & 0xFF;
        }

        private uint OutputEnabled()
        {
            return dir & den & ~afsel & 0xFF;
        }

        private void CheckRead(uint mask)
        {
            uint inputs = ~dir & ~afsel & mask & 0xFF;
            for(int i = 0; i < 8; i++)
            {
                uint bit = 1u << i;
                if((inputs & bit) == 0) continue;
                if((den & bit) == 0)
                {
                    // Nur melden, wenn der Pin offensichtlich benutzt wird (konfiguriert oder angeschlossen)
                    if(((PullUps() | PullDowns() | inputDriven | im) & bit) != 0)
                    {
                        Warn("denIn" + i, string.Format("{0} is read as an input, but GPIODEN = 0: it always reads 0. Set the DEN bit.", Pin(i)));
                    }
                }
                else if(((inputDriven | PullUps() | PullDowns()) & bit) == 0)
                {
                    Warn("float" + i, string.Format("{0} is a floating input (nothing connected or push button released, no pull-up/pull-down): " +
                        "the level is undefined, the simulator reads 0. Set GPIOPUR or GPIOPDR.", Pin(i)));
                }
            }
        }

        private void CheckWrite(uint mask)
        {
            uint bad = dir & ~den & ~afsel & mask & 0xFF;
            for(int i = 0; i < 8; i++)
            {
                if((bad & (1u << i)) != 0)
                {
                    Warn("denOut" + i, string.Format("{0} is an output (GPIODIR = 1), but GPIODEN = 0: the pin is not driven. Set the DEN bit.", Pin(i)));
                }
            }
        }

        private void CheckInterruptPins()
        {
            uint bad = im & ~den & 0xFF;
            uint open = im & den & ~dir & ~afsel & ~(inputDriven | PullUps() | PullDowns()) & 0xFF;
            for(int i = 0; i < 8; i++)
            {
                if((bad & (1u << i)) != 0)
                {
                    Warn("denIm" + i, string.Format("Interrupt on {0} enabled (GPIOIM), but GPIODEN = 0: no interrupt will ever occur.", Pin(i)));
                }
                if((open & (1u << i)) != 0)
                {
                    Warn("float" + i, string.Format("{0} is a floating input (nothing connected or push button released, no pull-up/pull-down), " +
                        "but its interrupt is enabled: the level is undefined, the simulator reads 0. Set GPIOPUR or GPIOPDR.", Pin(i)));
                }
            }
        }

        // Schreiben auf AFSEL/PUR/PDR/DEN: geschützte Bits nur mit GPIOCR = 1 (Commit Control 10.3.4)
        private uint Committed(string reg, uint current, uint value)
        {
            uint blocked = protectedPins & ~cr & ((current ^ value) & 0xFF);
            if(blocked != 0)
            {
                for(int i = 0; i < 8; i++)
                {
                    if((blocked & (1u << i)) != 0)
                    {
                        Warn("commit" + reg + i, string.Format("{0}: {1} is protected (JTAG/NMI). Without GPIOLOCK = 0x4C4F434B and the GPIOCR bit, the write is ignored.", reg, Pin(i)));
                    }
                }
            }
            return ((value & ~blocked) | (current & blocked)) & 0xFF;
        }

        private void UpdatePins()
        {
            uint altLevels;
            AltDriven(out altLevels);
            uint newDriven = (dataLatch & OutputEnabled()) | altLevels;
            for(int i = 0; i < 8; i++)
            {
                bool level = ((newDriven >> i) & 1) != 0;
                bool old = ((drivenLevels >> i) & 1) != 0;
                if(level != old)
                {
                    Connections[i].Set(level);
                    this.Log(LogLevel.Debug, "GPIO Port {0}: Pin {1} -> {2}", portName, i, level ? "HIGH" : "LOW");
                }
            }
            drivenLevels = newDriven;
        }

        private void DetectEdges(uint oldPins, uint newPins)
        {
            uint changed = oldPins ^ newPins;
            if(changed == 0) return;
            var listeners = LevelChanged;
            if(listeners != null)
            {
                for(int i = 0; i < 8; i++)
                {
                    if((changed & (1u << i)) != 0) listeners(i, (newPins & (1u << i)) != 0);
                }
            }
            uint edgeSensitive = ~isLevel & 0xFF;
            uint rising = changed & newPins;
            uint falling = changed & oldPins;
            // IBE=1: beide Flanken; sonst IEV=1 steigend, IEV=0 fallend
            uint trigger = (ibe & changed) | (~ibe & ((iev & rising) | (~iev & falling)));
            ris |= trigger & edgeSensitive;
            // Flanken-Interrupt eines Pins mit GPIOIM und ADCEN: ein Trigger-Puls an den ADC
            if((trigger & edgeSensitive & im & AdcEnabledPins()) != 0) sysCtl.RaiseAdcTrigger(AdcTriggerGpio);
        }

        private void UpdateInterrupt()
        {
            // Pegelgesteuerte Interrupts folgen dem Pegel (IEV=1: bei High, IEV=0: bei Low)
            uint levels = ReceiverLevels();
            uint levelEvents = isLevel & ((iev & levels) | (~iev & ~levels));
            uint oldLevelEvents = ris & isLevel;
            ris = (ris & ~isLevel) | levelEvents;
            ris &= 0xFF;
            // Pegel-Interrupt: nur EIN Puls beim Einsetzen (10.3.2.2: "the ADC sample sequence will run
            // only one time ... if the level remains the same")
            if((levelEvents & ~oldLevelEvents & im & AdcEnabledPins()) != 0) sysCtl.RaiseAdcTrigger(AdcTriggerGpio);
            uint mis = ris & im;
            if(!perPin)
            {
                IRQ.Set(mis != 0);
                return;
            }
            // Port P/Q: SUM = 1 -> Pin 0 auf IRQ; SUM = 0 -> IRQ = ODER aller Pins (Summeninterrupt)
            IRQ.Set((si & 1) != 0 ? (mis & 1) != 0 : mis != 0);
            for(int i = 1; i < 8; i++) pinIrq[i].Set((mis & (1u << i)) != 0);
        }

        // Pins, die den ADC triggern dürfen (GPIOADCCTL; Port B ohne Einstellung: PB4, Legacy-Modus)
        private uint AdcEnabledPins()
        {
            uint v;
            other.TryGetValue(Adcctl, out v);
            v &= 0xFF;
            if(v == 0 && portName == "B") v = 0x10;
            return v;
        }

        private string Pin(int i)
        {
            return "P" + portName + i;
        }

        private void Warn(string key, string message)
        {
            if(warned.Add(key))
            {
                this.Log(LogLevel.Warning, "GPIO Port {0}: {1}", portName, message);
            }
        }

        private bool ClockOk(long offset)
        {
            if(sysCtl.IsPeripheralReady(RcgcGpio, clockBit))
            {
                clockWarned = false;
                return true;
            }
            if(TivaSysCtl.PeekClockOff()) return false;
            if(!clockWarned)
            {
                if(sysCtl.IsClockEnabled(RcgcGpio, clockBit))
                {
                    this.Log(LogLevel.Warning,
                        "GPIO port {0}: access (offset 0x{1:X}) before the port is ready! After setting RCGCGPIO bit {2}, wait until PRGPIO bit {2} is 1 " +
                        "(while(!(SYSCTL_PRGPIO_R & ...))). If you wait for several modules at once, all bits must be set: (PR & mask) == mask, not != 0. " +
                        "On real hardware this causes a fault.",
                        portName, offset, clockBit);
                }
                else
                {
                    this.Log(LogLevel.Warning,
                        "GPIO port {0}: access (offset 0x{1:X}) without clock! RCGCGPIO bit {2} must be set " +
                        "(SysCtlPeripheralEnable). On real hardware this causes a fault.",
                        portName, offset, clockBit);
                }
                clockWarned = true;
            }
            return false;
        }

        // Register-Offsets wie in tm4c1294ncpdt.h (GPIO_PORTx_..._R); geprüft mit tools/check_header.py
        private const long Data = 0x3FC;
        private const long RcgcGpio = 0x608;
        private const long Dir = 0x400, Is = 0x404, Ibe = 0x408, Iev = 0x40C, Im = 0x410, Ris = 0x414,
                           Mis = 0x418, Icr = 0x41C, Afsel = 0x420, Pur = 0x510, Pdr = 0x514,
                           Den = 0x51C, Lock = 0x520, Cr = 0x524, Amsel = 0x528, Pctl = 0x52C, Adcctl = 0x530, Si = 0x538, Pp = 0xFC0;
        private const uint LockKey = 0x4C4F434B;
        private const int AdcTriggerGpio = 0x4;          // ADCEMUX: External (GPIO Pins)
        private const double Vdd = 3.3;

        private readonly TivaSysCtl sysCtl;
        private readonly int clockBit;
        private readonly string portName;
        private readonly uint protectedPins;
        private uint dataLatch, dir, isLevel, ibe, iev, im, ris, afsel, pur, pdr, den, cr, si;
        private readonly bool perPin;              // Port P/Q: Interrupt je Pin (GPIOSI)
        private readonly GPIO[] pinIrq;
        private uint extPu, extPd; // Pull-Widerstände auf der Platine (kein Reset)
        private bool locked;
        private uint inputDriven, inputValue, drivenLevels;
        private uint analogSet;                    // Pins mit analoger Quelle (SetAnalogInput)
        private readonly double[] analogVolts = new double[8];
        private bool clockWarned;
        private HashSet<string> warned;
        private Dictionary<long, uint> other;
        private readonly IMachine ownMachine;
        private readonly object padLock = new object();
        private readonly int[] padLevels = { 2, 2, 2, 2, 2, 2, 2, 2 };
        private Action<int, double, int> padChanged;
        // Alternative Funktionen je Pin (GPIOPCTL-Wert -> Zustand): UART-Bitstrom oder Timer-CCP
        private readonly Dictionary<int, AltFunction>[] alt = new Dictionary<int, AltFunction>[8];

        private enum AltKind { Stream, Drive, Input }

        private class AltFunction
        {
            public AltKind Kind;   // Stream: Ruhepegel Level, Bits über AlternateOutput; Drive: Pegel Level; Input: treibt nicht
            public bool Level;
        }
    }
}
