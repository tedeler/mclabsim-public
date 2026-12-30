// System Control (SYSCTL) des TM4C1294 – Basis 0x400FE000.
//
// Modelliert wird das, was für Lehrbeispiele nötig ist:
//  * Clock-Gating:  RCGC*/SCGC*/DCGC* (Takt freigeben) und PR* (Peripherie bereit). Ein PR-Bit wird
//    erst PeripheralReadyDelayUs nach dem Setzen des RCGC-Bits 1 (mehrere gemeinsam eingeschaltete
//    Module gestaffelt, je ~100 Befehle, siehe PeripheralReadyStaggerInstructions); bis dahin
//    behandeln die Modelle Zugriffe wie ohne Takt – ein Programm ohne Warteschleife auf PR* scheitert.
//  * Kennung DID0/DID1
//  * Reset-Taster des Boards: ResetMcu() (siehe dort)
//  * Zustand für die Anzeige der Web-Konsole: GetStatus(), GetCpuRegisters(), ReadMemory(),
//    PeekRegisters() (siehe dort). PeekRegisters liest Peripherie-Register ohne Nebenwirkung: Die
//    Tiva-Modelle fragen TivaSysCtl.Peeking ab (z. B. UARTDR nimmt dann nichts aus dem FIFO) und
//    melden bei fehlendem Takt keine Warnung.
//  * Systemtakt aus RSCLKCFG/PLLFREQ0/PLLFREQ1 (Property SystemClockFrequency, z. B. für die
//    Baudrate der UARTs). PLLSTAT.LOCK und RIS.PLLLRIS/MOSCPUPRIS lesen sich immer als 1, damit
//    SysCtlClockFreqSet nicht hängen bleibt. Die CPU selbst läuft unverändert weiter (Renode
//    rechnet Befehle, keine Takte). Ereignis ClockChanged bei jeder Änderung von Systemtakt oder
//    ALTCLK (die Timer zählen damit, Datenblatt 13.3.2).
//  * SysTick-Takt (Datenblatt 3.1.1, STCTRL Register 1): CLK_SRC = 1 Systemtakt, CLK_SRC = 0
//    PIOSC / 4 = 4 MHz. Renodes NVIC wertet CLK_SRC nicht aus; ein Hook vor jedem Schreiben von
//    STCTRL (0xE000E010) stellt die SysTick-Frequenz des NVIC ein (auch nach Taktwechseln).
// Alle anderen Register werden gespeichert und wieder gelesen (ohne Funktion).
using System;
using System.Collections.Generic;
using System.Linq;
using Antmicro.Renode.Core;
using Antmicro.Renode.Logging;
using Antmicro.Renode.Peripherals.Bus;
using Antmicro.Renode.Peripherals.CPU;

namespace Antmicro.Renode.Peripherals.Miscellaneous
{
    public class TivaSysCtl : IDoubleWordPeripheral, IKnownSize, IDisposable
    {
        // moscFrequency: Quarz am Hauptoszillator (EK-TM4C1294XL: 25 MHz)
        public TivaSysCtl(IMachine machine, uint moscFrequency = 25000000)
        {
            this.machine = machine;
            this.moscFrequency = moscFrequency;
            Reset();
            // WFI-Hook möglichst vor dem ersten Befehl setzen: Der Hook meldet nur Wechsel – wer ihn
            // erst setzt, während die CPU schon schläft, hält sie bis zum Aufwachen für wach
            machine.PeripheralsChanged += (m, e) =>
            {
                if(wfiHooked) return;
                var cpu = machine.GetPeripheralsOfType(typeof(ICPU)).Cast<ICPU>().FirstOrDefault();
                if(cpu != null) HookWfi(cpu);
            };
            machine.PeripheralsChanged += (m, e) => AttachSystick();
        }

        // ---- SysTick (Datenblatt 3.1.1, Register 1-3) -------------------------------------------
        //
        // Renodes NVIC hat einen eigenen SysTick, der vom TM4C abweicht (CLK_SRC ohne Wirkung und nach
        // Reset 1, STCURRENT schreiben lädt neu statt zu löschen, STRELOAD = 0 hält nicht an, Lesen ohne
        // Zeitabgleich). Deshalb übernimmt dieses Modell SysTick: Hooks vor dem Schreiben und nach dem
        // Lesen von STCTRL/STRELOAD/STCURRENT (0xE000E010..18) – der NVIC bekommt ENABLE/INTEN nie zu
        // sehen, die Exception 15 setzt das Modell selbst (SetPendingIRQ).
        //  * Takt: CLK_SRC = 1 Systemtakt, CLK_SRC = 0 PIOSC / 4 (4 MHz); Taktwechsel bei laufendem Zähler
        //  * zählt STRELOAD .. 0, lädt im nächsten Takt neu (Periode STRELOAD + 1); bei 0: COUNT und, mit
        //    INTEN, die Exception; COUNT wird beim Lesen von STCTRL gelöscht
        //  * STCURRENT schreiben: Zähler = 0, COUNT = 0, keine Exception; der nächste Takt lädt STRELOAD
        //  * STRELOAD = 0: der Zähler bleibt beim nächsten Durchlauf bei 0 stehen
        //  * ENABLE = 0 hält den Zähler an (Wert bleibt), ENABLE = 1 zählt von dort weiter

        // Frequenz, mit der SysTick gerade zählt (Monitor: sysbus.sysctl SystickFrequency)
        public double SystickFrequency { get { return (stctrl & StctrlClkSrc) != 0 ? SystemClockFrequency : PioscFrequency / 4; } }

        private void AttachSystick()
        {
            if(systick != null) return;
            IPeripheral p;
            if(!machine.TryGetByName("sysbus.nvic", out p)) return;
            var nvic = p as Antmicro.Renode.Peripherals.IRQControllers.NVIC;
            if(nvic == null) return;
            try
            {
                machine.SystemBus.SetHookBeforePeripheralWrite<uint>(nvic, (value, offset) =>
                {
                    switch(offset)
                    {
                        case StctrlOffset: StWriteCtrl(value); return value & ~(StctrlEnable | StctrlInten);
                        case StreloadOffset: StWriteReload(value); return value;
                        case StcurrentOffset: StWriteCurrent(); return value;
                        default: return value;
                    }
                });
                machine.SystemBus.SetHookAfterPeripheralRead<uint>(nvic, (value, offset) =>
                {
                    switch(offset)
                    {
                        case StctrlOffset: return StReadCtrl();
                        case StreloadOffset: return stReload;
                        case StcurrentOffset: return StCurrent();
                        default: return value;
                    }
                });
            }
            catch(Exception)
            {
                return;                              // NVIC noch nicht am Bus: beim nächsten Mal
            }
            systick = nvic;
            stTimer = new Antmicro.Renode.Peripherals.Timers.LimitTimer(machine.ClockSource, 4000000, this, "systick", 1,
                Antmicro.Renode.Time.Direction.Descending, enabled: false, workMode: Antmicro.Renode.Time.WorkMode.Periodic, eventEnabled: true);
            stTimer.LimitReached += StOnZero;
            StReset();
        }

        private void StReset()
        {
            stctrl = 0;
            stReload = 0;
            stHeld = 0;
            stCount = false;
            stPendingReload = false;
            if(stTimer != null) stTimer.Enabled = false;
        }

        private bool StRunning { get { return stTimer != null && stTimer.Enabled; } }

        // Zählerstand (Register 3); stFirst: erster Abschnitt nach dem Start (Länge stFirstLen)
        private uint StCurrent()
        {
            if(!StRunning) return stHeld;
            SyncCpuTime();
            ulong v = Math.Max(1UL, stTimer.Value);
            if(stFirst) return (uint)v;              // erster Abschnitt ab dem gehaltenen Wert: v .. 1
            return (uint)(v % ((ulong)stReloadEff + 1)); // Periode: STRELOAD+1 -> 0 (lädt), dann R .. 1
        }

        private uint StReadCtrl()
        {
            uint v = (stctrl & (StctrlEnable | StctrlInten | StctrlClkSrc)) | (stCount ? StctrlCount : 0);
            if(!Peeking) stCount = false;            // COUNT wird beim Lesen gelöscht (Register 1)
            return v;
        }

        private void StWriteCtrl(uint value)
        {
            bool wasOn = (stctrl & StctrlEnable) != 0;
            bool clkChanged = ((stctrl ^ value) & StctrlClkSrc) != 0;
            uint held = StCurrent();
            stctrl = value & (StctrlEnable | StctrlInten | StctrlClkSrc);
            bool on = (stctrl & StctrlEnable) != 0;
            if(!on)
            {
                stHeld = held;
                stTimer.Enabled = false;
                return;
            }
            if(!wasOn) StStart(stHeld);              // weiter ab dem gehaltenen Wert (0: neu laden)
            else if(clkChanged && StRunning) StStart(held);   // neuer Takt ab jetzt
        }

        private void StWriteReload(uint value)
        {
            stReload = value & 0x00FFFFFF;
            if(StRunning) stPendingReload = true;      // gilt ab dem nächsten Durchlauf
            else stReloadEff = stReload;
            // stand wegen STRELOAD = 0 bei 0: der nächste Takt lädt den neuen Wert
            if(!StRunning && (stctrl & StctrlEnable) != 0 && stHeld == 0 && stReload != 0) StStart(0);
        }

        private void StWriteCurrent()
        {
            stCount = false;                         // 3.1.1: löscht Zähler und COUNT, keine Exception
            stHeld = 0;
            if(StRunning) StStart(0);
        }

        // Zähler ab 'from' starten: from = 0 -> nächster Takt lädt STRELOAD (STRELOAD + 1 Takte bis 0)
        private void StStart(uint from)
        {
            stTimer.Enabled = false;
            if(stPendingReload) { stReloadEff = stReload; stPendingReload = false; }
            if(stReloadEff == 0 && from == 0) { stHeld = 0; return; }   // STRELOAD = 0: steht
            ulong f = (ulong)Math.Max(1, Math.Round(SystickFrequency));
            stTimer.Frequency = f;
            ulong n = (ulong)stReloadEff + 1;
            stFirstLen = from == 0 ? n : from;
            stFirst = stFirstLen != n;
            stTimer.Limit = stFirstLen;
            stTimer.ResetValue();
            stTimer.Enabled = true;
        }

        // Zähler hat 0 erreicht
        private void StOnZero()
        {
            stCount = true;
            if((stctrl & StctrlInten) != 0) systick.SetPendingIRQ(15);
            if(stPendingReload) { stReloadEff = stReload; stPendingReload = false; }
            if(stReloadEff == 0)
            {
                stTimer.Enabled = false;             // STRELOAD = 0: bleibt bei 0 stehen
                stHeld = 0;
                return;
            }
            ulong n = (ulong)stReloadEff + 1;
            if(stFirst || stTimer.Limit != n)
            {
                stFirst = false;
                stTimer.Limit = n;
                stTimer.ResetValue();
            }
        }

        private void UpdateSystickClock()
        {
            if(!StRunning) return;
            uint held = StCurrent();
            StStart(held);
        }

        private void SyncCpuTime()
        {
            ICPU cpu;
            if(machine.SystemBus.TryGetCurrentCPU(out cpu))
            {
                var tcpu = cpu as TranslationCPU;
                if(tcpu != null) tcpu.SyncTime();
            }
        }

        // Systemtakt oder ALTCLK geändert: Timer und SysTick stellen sich um
        public event Action ClockChanged;

        // Kette der Timer-Module (Datenblatt 13.3.4, Wait-for-Trigger): Time-out eines Timers ->
        // Trigger an (Modul, Hälfte 0 = A / 1 = B) zur virtuellen Zeit at (us)
        public event Action<int, int, double> TimerTrigger;

        public void RaiseTimerTrigger(int module, int half, double at)
        {
            var h = TimerTrigger;
            if(h != null) h(module, half, at);
        }

        // GPTMSYNC von Timer 0 (13.3.5): Modul, SYNCTn-Feld (Bit 0 = Timer A, Bit 1 = Timer B)
        public event Action<int, uint> TimerSync;

        public void RaiseTimerSync(int module, uint bits)
        {
            var h = TimerSync;
            if(h != null) h(module, bits);
        }

        private void ClockMaybeChanged(double oldSys, double oldAlt)
        {
            if(oldSys == SystemClockFrequency && oldAlt == AltClockFrequency) return;
            UpdateSystickClock();
            var h = ClockChanged;
            if(h != null) h();
        }

        // Reset-Taster des Boards (RESET, SW5): setzt CPU und alle Peripherie AUF DEM CHIP zurück,
        // also alles, was direkt am Systembus hängt. Die Firmware im Flash bleibt erhalten, die CPU
        // startet neu über die Vektortabelle (SP, Reset-Handler). Geräte außerhalb des Chips
        // (PC-Terminal, Sensor, OLED, Pendel, Keypad, LED-Brücke) behalten ihren Zustand.
        //   sysbus.sysctl ResetMcu
        public void ResetMcu()
        {
            IPeripheral bus = machine.SystemBus;
            var keep = new List<IPeripheral>();
            foreach(var p in machine.GetPeripheralsOfType(typeof(IPeripheral)))
            {
                if(!machine.GetParentPeripherals(p).Any(x => ReferenceEquals(x, bus))) keep.Add(p);
            }
            machine.RequestResetInSafeState(() =>
            {
                resetCount++;
                lastResetNs = machine.LocalTimeSource.ElapsedVirtualTime.Ticks;
                ResetCpuStats();   // erst hier: auch der Befehlszähler der CPU ist jetzt zurückgesetzt
                StReset();
                var h = ClockChanged;
                if(h != null) h();
                this.Log(LogLevel.Info, "Reset button: microcontroller restarted");
            }, keep);
        }

        // ---- Sammelabfrage (Tempo) ----------------------------------------------------------------
        //
        // "sysbus.sysctl Batch \"<Base64>\"": Base64 (UTF-8) einer Liste von Monitor-Befehlen, getrennt
        // durch Zeilenumbrüche, jeweils "<Pfad> <Methode|Eigenschaft> [Argumente]" wie im Monitor
        // (Argumente: Zahl dezimal/0x…, "Text", true/false). Ergebnis: die Antworten in derselben
        // Reihenfolge, getrennt durch eine Zeile BatchSeparator; Fehler als "ERR: …".
        // Jeder Monitor-Befehl kostet in Renode rund 10 ms Rechenzeit (Parser, Ausgabe, Telnet) –
        // das Backend fragt 10× je Sekunde mehrere Modelle ab und bremste damit die Simulation auf
        // zwei Kernen stark. Ein Befehl mit Aufrufen per Reflection kostet kaum mehr als einer.
        public const string BatchSeparator = "<<<BATCH>>>";

        // Abfrage-Port für das Backend: "sysbus.sysctl ServeQueries 1235". Eine Anfrage = eine Zeile mit
        // dem Base64 der Befehlsliste wie bei Batch, Antwort = eine Zeile "Z:<Base64 von gzip>" (wie
        // BatchZ). Renodes Monitor schreibt jede Antwort Zeichen für Zeichen mit je einem Systemaufruf
        // in den Telnet-Socket (gemessen: ~14 000 sendto/s, ~70 % eines Kerns bei 10 Abfragen je
        // Sekunde) – über diesen Port ist es ein Schreibvorgang je Antwort. Ausgeführt wird im Thread
        // der Verbindung (wie Monitor-Befehle außerhalb des CPU-Threads); das Backend schickt Anfragen
        // nur, wenn der Monitor nichts anderes tut.
        public void ServeQueries(int port)
        {
            if(queryListener != null) return;
            queryListener = new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback, port);
            queryListener.Start();
            new System.Threading.Thread(QueryAcceptLoop) { IsBackground = true, Name = "TivaSysCtl queries" }.Start();
            this.Log(LogLevel.Info, "Query port {0}", port);
        }

        private void QueryAcceptLoop()
        {
            while(true)
            {
                System.Net.Sockets.TcpClient c;
                var l = queryListener;
                if(l == null) return;
                try
                {
                    c = l.AcceptTcpClient();
                }
                catch(Exception)
                {
                    return;
                }
                c.NoDelay = true;
                lock(queryClients) queryClients.Add(c);
                new System.Threading.Thread(() => QueryLoop(c)) { IsBackground = true, Name = "TivaSysCtl query" }.Start();
            }
        }

        private void QueryLoop(System.Net.Sockets.TcpClient c)
        {
            try
            {
                using(c)
                {
                    var stream = c.GetStream();
                    var reader = new System.IO.StreamReader(stream, System.Text.Encoding.ASCII);
                    while(true)
                    {
                        var line = reader.ReadLine();
                        if(line == null) return;
                        string answer;
                        try
                        {
                            answer = BatchZ(line.Trim());
                        }
                        catch(Exception e)
                        {
                            answer = "ERR: " + e.Message;
                        }
                        var bytes = System.Text.Encoding.ASCII.GetBytes(answer + "\n");
                        stream.Write(bytes, 0, bytes.Length);
                    }
                }
            }
            catch(Exception)
            {
            }
            lock(queryClients) queryClients.Remove(c);
        }

        // Maschine entfernt (mach rem, Renode bleibt laufen): Abfrage-Port freigeben, damit die
        // nächste Maschine ihn wieder öffnen kann
        public void Dispose()
        {
            var l = queryListener;
            queryListener = null;
            if(l != null) l.Stop();
            lock(queryClients)
            {
                foreach(var c in queryClients) c.Close();
                queryClients.Clear();
            }
        }

        private System.Net.Sockets.TcpListener queryListener;
        private readonly List<System.Net.Sockets.TcpClient> queryClients = new List<System.Net.Sockets.TcpClient>();

        // Wie Batch, Antwort aber als Base64 von gzip: Renodes Monitor gibt lange Texte langsam aus
        // (Telnet-Ausgabe Zeichen für Zeichen, gemessen ~2/3 eines Kerns bei 10 Abfragen je Sekunde mit
        // Pendel-, Oszilloskop- und UART-Ereignissen); komprimiert sind es 5–10× weniger Zeichen.
        public string BatchZ(string base64)
        {
            var text = Batch(base64);
            using(var ms = new System.IO.MemoryStream())
            {
                using(var gz = new System.IO.Compression.GZipStream(ms, System.IO.Compression.CompressionLevel.Fastest, true))
                {
                    var bytes = System.Text.Encoding.UTF8.GetBytes(text);
                    gz.Write(bytes, 0, bytes.Length);
                }
                return "Z:" + Convert.ToBase64String(ms.ToArray());
            }
        }

        public string Batch(string base64)
        {
            string text;
            try
            {
                text = System.Text.Encoding.UTF8.GetString(Convert.FromBase64String(base64));
            }
            catch(Exception e)
            {
                return "ERR: Batch: " + e.Message;
            }
            var sb = new System.Text.StringBuilder();
            bool first = true;
            foreach(var line in text.Split('\n'))
            {
                if(line.Trim().Length == 0) continue;
                if(!first) sb.Append('\n').Append(BatchSeparator).Append('\n');
                first = false;
                string result;
                try
                {
                    result = InvokeCommand(line.Trim());
                }
                catch(System.Reflection.TargetInvocationException e)
                {
                    result = "ERR: " + (e.InnerException ?? e).Message;
                }
                catch(Exception e)
                {
                    result = "ERR: " + e.Message;
                }
                sb.Append(result);
            }
            return sb.ToString();
        }

        private string InvokeCommand(string line)
        {
            var tokens = Tokenize(line);
            if(tokens.Count < 2) throw new ArgumentException("Incomplete command: " + line);
            object target = ResolveTarget(tokens[0]);
            if(target == null) throw new ArgumentException("unknown: " + tokens[0]);
            string member = tokens[1];
            var args = tokens.Skip(2).ToList();
            var type = target.GetType();
            if(args.Count == 0)
            {
                var prop = type.GetProperty(member);
                if(prop != null && prop.GetIndexParameters().Length == 0) return Format(prop.GetValue(target, null));
            }
            foreach(var m in type.GetMethods().Where(x => x.Name == member))
            {
                var ps = m.GetParameters();
                if(args.Count > ps.Length || args.Count < ps.Count(x => !x.IsOptional)) continue;
                var values = new object[ps.Length];
                bool ok = true;
                for(int i = 0; i < ps.Length && ok; i++)
                {
                    if(i < args.Count) ok = TryConvert(args[i], ps[i].ParameterType, out values[i]);
                    else values[i] = ps[i].DefaultValue;
                }
                if(!ok) continue;
                return Format(m.Invoke(target, values));
            }
            throw new ArgumentException(string.Format("{0}: no matching method {1} with {2} argument(s)", tokens[0], member, args.Count));
        }

        private object ResolveTarget(string path)
        {
            if(path == "sysbus") return machine.SystemBus;
            IPeripheral p;
            if(!resolved.TryGetValue(path, out p))
            {
                if(!machine.TryGetByName(path, out p)) return null;
                resolved[path] = p;
            }
            return p;
        }

        private static string Format(object v)
        {
            if(v == null) return "";
            if(v is bool) return (bool)v ? "True" : "False";
            if(v is ulong || v is uint || v is long || v is int) return string.Format("0x{0:X}", v);
            if(v is double) return ((double)v).ToString(System.Globalization.CultureInfo.InvariantCulture);
            return v.ToString();
        }

        private static bool TryConvert(string s, Type t, out object value)
        {
            value = null;
            var inv = System.Globalization.CultureInfo.InvariantCulture;
            try
            {
                if(t == typeof(string)) { value = s; return true; }
                if(t == typeof(bool)) { value = bool.Parse(s); return true; }
                if(t == typeof(double)) { value = double.Parse(s, inv); return true; }
                if(t == typeof(float)) { value = float.Parse(s, inv); return true; }
                bool hex = s.StartsWith("0x", StringComparison.OrdinalIgnoreCase);
                ulong u = 0;
                long l = 0;
                if(hex) u = Convert.ToUInt64(s.Substring(2), 16);
                else if(s.StartsWith("-")) l = long.Parse(s, inv);
                else u = ulong.Parse(s, inv);
                if(!hex && s.StartsWith("-"))
                {
                    if(t == typeof(int)) { value = (int)l; return true; }
                    if(t == typeof(long)) { value = l; return true; }
                    return false;
                }
                if(t == typeof(int)) { value = checked((int)u); return true; }
                if(t == typeof(uint)) { value = checked((uint)u); return true; }
                if(t == typeof(long)) { value = checked((long)u); return true; }
                if(t == typeof(ulong)) { value = u; return true; }
                if(t == typeof(ushort)) { value = checked((ushort)u); return true; }
                if(t == typeof(byte)) { value = checked((byte)u); return true; }
            }
            catch(Exception)
            {
            }
            return false;
        }

        private static List<string> Tokenize(string line)
        {
            var list = new List<string>();
            var cur = new System.Text.StringBuilder();
            bool quoted = false, any = false;
            foreach(char ch in line)
            {
                if(ch == '"') { quoted = !quoted; any = true; continue; }
                if(!quoted && char.IsWhiteSpace(ch))
                {
                    if(any) list.Add(cur.ToString());
                    cur.Clear();
                    any = false;
                    continue;
                }
                cur.Append(ch);
                any = true;
            }
            if(any) list.Add(cur.ToString());
            return list;
        }

        private readonly Dictionary<string, IPeripheral> resolved = new Dictionary<string, IPeripheral>();

        // ---- Lesen ohne Nebenwirkung (Anzeige) ---------------------------------------------------

        // true, solange PeekRegisters auf DIESEM Thread liest (der CPU-Thread ist nie betroffen)
        public static bool Peeking { get { return peeking; } }

        // Für die Modelle: Zugriff ohne Takt während Peeking -> still merken statt warnen
        public static bool PeekClockOff()
        {
            if(!peeking) return false;
            peekNoClock = true;
            return true;
        }

        // "PR:<adr>=<wert|->;..." – adressen: "4000C000,4000C018,..." (hex). "-" = Modul ohne Takt
        public string PeekRegisters(string addresses)
        {
            var sb = new System.Text.StringBuilder("PR:");
            peeking = true;
            try
            {
                foreach(var part in addresses.Split(','))
                {
                    ulong a;
                    if(!ulong.TryParse(part.Trim(), System.Globalization.NumberStyles.HexNumber, null, out a)) continue;
                    peekNoClock = false;
                    uint v = machine.SystemBus.ReadDoubleWord(a);
                    sb.Append(a.ToString("X8")).Append('=').Append(peekNoClock ? "-" : v.ToString("X8")).Append(';');
                }
            }
            finally
            {
                peeking = false;
            }
            return sb.ToString();
        }

        // "MEM:<adr hex>:<Bytes hex>" – nur Flash und SRAM (Peripherie über PeekRegisters)
        public string ReadMemory(ulong address, int count)
        {
            count = Math.Max(1, Math.Min(count, 4096));
            bool flash = address < FlashSize && address + (ulong)count <= FlashSize;
            bool sram = address >= SramBase && address + (ulong)count <= SramBase + SramSize;
            if(!flash && !sram)
            {
                return "MEM:ERR:only flash 0x00000000-0x000FFFFF and SRAM 0x20000000-0x2003FFFF can be read here, peripherals in the Peripherals tab";
            }
            var bytes = machine.SystemBus.ReadBytes(address, count, true);
            return "MEM:" + address.ToString("X8") + ":" + BitConverter.ToString(bytes).Replace("-", "");
        }

        // "CR:R0=<hex>;...;PC=<hex>;xPSR=<hex>;..." – Kernregister des Cortex-M4
        public string GetCpuRegisters()
        {
            var cpu = machine.GetPeripheralsOfType(typeof(ICPUWithRegisters)).Cast<ICPUWithRegisters>().FirstOrDefault();
            if(cpu == null) return "CR:";
            var sb = new System.Text.StringBuilder("CR:");
            foreach(var r in cpu.GetRegisters())
            {
                if(r.Aliases == null || r.Aliases.Length == 0) continue;
                string name = r.Aliases[0];
                string shown;
                if(!ShownRegisters.TryGetValue(name, out shown)) continue;
                sb.Append(shown).Append('=').Append(cpu.GetRegister(r.Index).RawValue.ToString("X8")).Append(';');
            }
            return sb.ToString();
        }

        private static readonly Dictionary<string, string> ShownRegisters = new Dictionary<string, string>
        {
            {"R0", "R0"}, {"R1", "R1"}, {"R2", "R2"}, {"R3", "R3"}, {"R4", "R4"}, {"R5", "R5"}, {"R6", "R6"},
            {"R7", "R7"}, {"R8", "R8"}, {"R9", "R9"}, {"R10", "R10"}, {"R11", "R11"}, {"R12", "R12"},
            {"SP", "SP"}, {"LR", "LR"}, {"PC", "PC"}, {"CPSR", "xPSR"}, {"PRIMASK", "PRIMASK"},
            {"FAULTMASK", "FAULTMASK"}, {"BasePri", "BASEPRI"}, {"Control", "CONTROL"}, {"OtherSP", "SP_inactive"},
        };

        // "ST:<Zeit ns>:<Reset-Anzahl>:<letzter Reset ns>:<Systemtakt Hz>:<CPU-Zustand>:<halted 0/1>:
        //  <Befehle>:<PC hex>:<Funktion am PC>"
        // CPU-Zustand: Running, Paused, Step (Einzelschritt), Wake (Schritt über WFI, läuft bis zum
        // nächsten Interrupt), InReset, Aborted, ...; halted = wartet (z. B. WFI);
        // Funktion = Symbol aus der ELF-Datei (leer, wenn unbekannt)
        public string GetStatus()
        {
            ulong now = machine.LocalTimeSource.ElapsedVirtualTime.Ticks;
            string state = "-", symbol = "";
            ulong pc = 0, instr = 0;
            bool halted = false;
            var cpu = machine.GetPeripheralsOfType(typeof(ICPU)).Cast<ICPU>().FirstOrDefault();
            if(cpu != null)
            {
                HookWfi(cpu);
                state = cpu.ExecutionMode == ExecutionMode.SingleStep ? "Step"
                      : machine.IsPaused ? "Paused"
                      : haltOnWake ? "Wake"     // Schritt über WFI: läuft bis zum Aufwachen (StepCpu)
                      : cpu.EmulationState.ToString();
                halted = cpu.IsHalted || inWfi || enteringWfi;
                instr = cpu.ExecutedInstructions;
                pc = cpu.PC.RawValue;
                string name;
                Antmicro.Renode.Core.Symbol sym;
                if(machine.SystemBus.TryFindSymbolAt(pc, out name, out sym, cpu, true)) symbol = name ?? "";
            }
            return string.Format(System.Globalization.CultureInfo.InvariantCulture,
                "ST:{0}:{1}:{2}:{3:0}:{4}:{5}:{6}:{7:X8}:{8}", now, resetCount, lastResetNs, SystemClockFrequency,
                state, halted ? 1 : 0, instr, pc, symbol.Replace(':', '.').Replace(' ', '_'));
        }

        // Systemtakt in Hz laut RSCLKCFG (Reset: PIOSC 16 MHz)
        public double SystemClockFrequency
        {
            get
            {
                uint cfg = rsclkcfg;
                if((cfg & RsclkcfgUsepll) != 0)
                {
                    double fin = SourceFrequency((cfg >> 24) & 0xF);
                    double m = (pllfreq0 & 0x3FF) + ((pllfreq0 >> 10) & 0x3FF) / 1024.0;
                    double q = ((pllfreq1 >> 8) & 0x1F) + 1;
                    double n = (pllfreq1 & 0x1F) + 1;
                    double vco = fin * m / (q * n);
                    return vco / ((cfg & 0x3FF) + 1);
                }
                return SourceFrequency((cfg >> 20) & 0xF) / (((cfg >> 10) & 0x3FF) + 1);
            }
        }

        // ---- Takt und Trigger für die ADC-Module (sim/models/TivaADC.cs) ---------------------------

        // PLL eingeschaltet (PLLFREQ0.PLLPWR). Der ADC des TM4C129 braucht die PLL, um seinen Takt
        // (ADCCC) zu übernehmen – siehe TivaADC.cs
        public bool PllPowered { get { return (pllfreq0 & Pllfreq0Pllpwr) != 0; } }

        // Frequenz des PLL-VCO in Hz (ADCCC.CS = 0: VCO / (CLKDIV + 1)); 0 = PLL aus
        public double PllVcoFrequency
        {
            get
            {
                if(!PllPowered) return 0;
                double fin = SourceFrequency((rsclkcfg >> 24) & 0xF);
                double m = (pllfreq0 & 0x3FF) + ((pllfreq0 >> 10) & 0x3FF) / 1024.0;
                double q = ((pllfreq1 >> 8) & 0x1F) + 1;
                double n = (pllfreq1 & 0x1F) + 1;
                return fin * m / (q * n);
            }
        }

        // Alternativer Takt ALTCLK laut ALTCLKCFG (ADCCC.CS = 1; Reset: PIOSC 16 MHz)
        public double AltClockFrequency
        {
            get
            {
                uint v;
                other.TryGetValue(Altclkcfg, out v);
                switch(v & 0xF)
                {
                    case AltclkRtcosc: return 32768;
                    case AltclkLfiosc: return 33000;
                    default: return 16000000;
                }
            }
        }

        public double MoscFrequency { get { return moscFrequency; } }

        // Trigger an die ADC-Module (Datenblatt 15.3.2.4): source = Kodierung in ADCEMUX
        // (4 = GPIO, 5 = Timer). Timer und GPIO-Ports melden hier, die ADC-Module hören zu – so
        // müssen sich die Modelle nicht gegenseitig kennen.
        public event Action<int> AdcTrigger;

        public void RaiseAdcTrigger(int source)
        {
            var h = AdcTrigger;
            if(h != null) h(source);
        }

        // ADCPSSI.GSYNC (15.6, Register 11): startet die mit SYNCWAIT vorbereiteten Sequenzen aller Module
        public event Action AdcGlobalSync;

        public void RaiseAdcGlobalSync()
        {
            var h = AdcGlobalSync;
            if(h != null) h();
        }

        // Für ADC und ADC1 gemeinsame Einstellungen (15.6, ADCCTL: "values set in this register apply
        // to all ADC modules"; ADCCC: nur der von ADC0 zählt) und der Temperatursensor des Chips
        public uint AdcSharedCtl { get; set; }

        // Chip-Temperatur in °C für den internen Temperatursensor (Monitor: sysbus.sysctl ChipTemperature 40)
        public double ChipTemperature { get; set; } = 25.0;

        private double SourceFrequency(uint source)
        {
            switch(source)
            {
                case 2: return 33000;            // LFIOSC (ca.)
                case 3: return moscFrequency;    // MOSC
                case 4: return 32768;            // RTC
                default: return 16000000;        // PIOSC
            }
        }

        // true, wenn im Register RCGC<offset> das Bit <bit> gesetzt ist.
        // rcgcOffset ist der Offset des RCGC-Registers, z. B. 0x608 für RCGCGPIO.
        public long Size { get { return 0x1000; } }

        public bool IsClockEnabled(long rcgcOffset, int bit)
        {
            return ((rcgc[(rcgcOffset - RcgcBase) / 4] >> bit) & 1) != 0;
        }

        // Datenblatt 5.5 (z. B. PRGPIO, S. 499): Nach dem Setzen eines RCGC-Bits ist das Modul erst
        // nach kurzer Zeit bereit, bis dahin liest sich das PR-Bit als 0. Am Board sind das nur wenige
        // Takte; hier absichtlich einige µs, damit ein Programm ohne Warteschleife auf PR* sicher
        // scheitert: Die Modelle behandeln Zugriffe vor "bereit" wie Zugriffe ohne Takt (lesen 0,
        // Schreiben wirkungslos, Warnung). 0 = sofort bereit (altes Verhalten).
        //   sysbus.sysctl PeripheralReadyDelayUs 5
        public double PeripheralReadyDelayUs
        {
            get { return readyDelayUs; }
            set { readyDelayUs = Math.Max(0, value); }
        }

        // Werden mehrere Module gemeinsam eingeschaltet (in einem Schreibzugriff oder während ein
        // anderes noch nicht bereit ist), werden sie nacheinander bereit, je PeripheralReadyStagger-
        // Instructions Befehle (Standard 100) auseinander. Das zuerst eingeschaltete Modul braucht am
        // längsten, bei mehreren Bits in einem Schreibzugriff das niedrigste Bit. So fällt eine
        // Warteschleife auf, die mehrere PR-Bits in einem Schwung abfragt und fälschlich auf "≠ 0"
        // statt auf "alle Bits gesetzt" prüft: Sie endet, sobald das erste Modul bereit ist, und der
        // nächste Zugriff auf ein anderes Modul trifft es noch ohne Takt. 0 = keine Staffelung.
        //   sysbus.sysctl PeripheralReadyStaggerInstructions 100
        public int PeripheralReadyStaggerInstructions
        {
            get { return staggerInstr; }
            set { staggerInstr = Math.Max(0, value); }
        }

        // true, wenn das Modul (Bit <bit> im RCGC-Register rcgcOffset) Takt hat UND bereit ist.
        // Bereit ist es, sobald seine Frist abgelaufen ist: nach virtueller Zeit ODER nach Befehlen
        // (im Einzelschritt des Debuggers läuft die virtuelle Zeit nicht immer mit).
        public bool IsPeripheralReady(long rcgcOffset, int bit)
        {
            return ((ReadyBits((int)((rcgcOffset - RcgcBase) / 4)) >> bit) & 1) != 0;
        }

        private uint ReadyBits(int reg)
        {
            uint pending = rcgc[reg] & ~prReady[reg];
            if(pending == 0) return rcgc[reg];
            SyncCpuTime();
            double nowUs = machine.LocalTimeSource.ElapsedVirtualTime.TotalMicroseconds;
            ulong instr;
            uint mips;
            CpuProgress(out instr, out mips);
            UpdateReady(reg, nowUs, instr);
            return rcgc[reg] & prReady[reg];
        }

        private void UpdateReady(int reg, double nowUs, ulong instr)
        {
            uint pending = rcgc[reg] & ~prReady[reg];
            for(int b = 0; pending != 0 && b < 32; b++)
            {
                uint m = 1u << b;
                if((pending & m) == 0) continue;
                if(nowUs >= prDueUs[reg, b] || instr >= prDueInstr[reg, b])
                {
                    prReady[reg] |= m;
                }
            }
        }

        private void CpuProgress(out ulong instr, out uint mips)
        {
            if(readyCpu == null)
            {
                readyCpu = machine.GetPeripheralsOfType(typeof(ICPU)).Cast<ICPU>().FirstOrDefault() as TranslationCPU;
            }
            // ohne CPU (oder ohne MIPS-Angabe) zählt nur die Zeit
            instr = readyCpu != null ? readyCpu.ExecutedInstructions : 0;
            mips = readyCpu != null && readyCpu.PerformanceInMips > 0 ? readyCpu.PerformanceInMips : 1000000;
        }

        // RCGC-Register reg wird value: neu gesetzte Bits starten die Wartezeit, gelöschte sind sofort
        // nicht mehr bereit. Danach werden alle noch wartenden Module gestaffelt (siehe
        // PeripheralReadyStaggerInstructions).
        private void RcgcWritten(int reg, uint value)
        {
            uint rising = value & ~rcgc[reg];
            if(rising == 0 || readyDelayUs <= 0)
            {
                rcgc[reg] = value;
                prReady[reg] = (prReady[reg] | rising) & value;
                return;
            }
            SyncCpuTime();
            double nowUs = machine.LocalTimeSource.ElapsedVirtualTime.TotalMicroseconds;
            ulong instr;
            uint mips;
            CpuProgress(out instr, out mips);
            // was bis jetzt abgelaufen ist, ist bereit und wird nicht mehr verschoben (vor dem
            // Übernehmen der neuen Bits, deren Frist noch nicht gesetzt ist)
            for(int r = 0; r < RegisterCount; r++)
            {
                UpdateReady(r, nowUs, instr);
            }
            rcgc[reg] = value;
            prReady[reg] &= value & ~rising;
            ulong delayInstr = (ulong)Math.Ceiling(readyDelayUs * mips);
            // niedrigstes Bit zuerst eingeschaltet (kleinste Folgenummer) -> braucht am längsten
            for(int b = 0; b < 32; b++)
            {
                if(((rising >> b) & 1) == 0) continue;
                prDueUs[reg, b] = nowUs + readyDelayUs;
                prDueInstr[reg, b] = instr + delayInstr;
                prSeq[reg, b] = ++seqCounter;
            }
            if(staggerInstr <= 0) return;

            // alle wartenden Module, das zuletzt eingeschaltete zuerst
            var waiting = new List<int>();
            for(int r = 0; r < RegisterCount; r++)
            {
                uint pending = rcgc[r] & ~prReady[r];
                for(int b = 0; b < 32; b++)
                {
                    if(((pending >> b) & 1) != 0) waiting.Add(r * 32 + b);
                }
            }
            waiting.Sort((x, y) => prSeq[y / 32, y % 32].CompareTo(prSeq[x / 32, x % 32]));
            double gapUs = (double)staggerInstr / mips;
            for(int i = 1; i < waiting.Count; i++)
            {
                int pr = waiting[i - 1] / 32, pb = waiting[i - 1] % 32;
                int r = waiting[i] / 32, b = waiting[i] % 32;
                prDueUs[r, b] = Math.Max(prDueUs[r, b], prDueUs[pr, pb] + gapUs);
                prDueInstr[r, b] = Math.Max(prDueInstr[r, b], prDueInstr[pr, pb] + (ulong)staggerInstr);
            }
        }

        public uint ReadDoubleWord(long offset)
        {
            if(offset >= RcgcBase && offset < RcgcBase + RegisterCount * 4)
            {
                return rcgc[(offset - RcgcBase) / 4];
            }
            if(offset >= ScgcBase && offset < ScgcBase + RegisterCount * 4)
            {
                return scgc[(offset - ScgcBase) / 4];
            }
            if(offset >= DcgcBase && offset < DcgcBase + RegisterCount * 4)
            {
                return dcgc[(offset - DcgcBase) / 4];
            }
            if(offset >= PrBase && offset < PrBase + RegisterCount * 4)
            {
                // Bereit erst PeripheralReadyDelayUs nach dem Setzen des RCGC-Bits
                return ReadyBits((int)((offset - PrBase) / 4));
            }

            switch(offset)
            {
                case Did0: return Did0Value;
                case Did1: return Did1Value;
                case Ris: return risAlways;
                case Rsclkcfg: return rsclkcfg;
                case Pllfreq0: return pllfreq0;
                case Pllfreq1: return pllfreq1;
                case Pllstat: return PllstatLock;
                default:
                    uint value;
                    other.TryGetValue(offset, out value);
                    return value;
            }
        }

        public void WriteDoubleWord(long offset, uint value)
        {
            if(offset >= RcgcBase && offset < RcgcBase + RegisterCount * 4)
            {
                RcgcWritten((int)((offset - RcgcBase) / 4), value);
            }
            else if(offset >= ScgcBase && offset < ScgcBase + RegisterCount * 4)
            {
                scgc[(offset - ScgcBase) / 4] = value;
            }
            else if(offset >= DcgcBase && offset < DcgcBase + RegisterCount * 4)
            {
                dcgc[(offset - DcgcBase) / 4] = value;
            }
            else if(offset >= PrBase && offset < PrBase + RegisterCount * 4)
            {
                // PR* sind nur lesbar.
            }
            else
            {
                double oldSys = SystemClockFrequency, oldAlt = AltClockFrequency;
                switch(offset)
                {
                    // MEMTIMU und NEWFREQ lösen nur etwas aus und lesen sich als 0
                    case Rsclkcfg: rsclkcfg = value & ~(RsclkcfgMemtimu | RsclkcfgNewfreq); break;
                    case Pllfreq0: pllfreq0 = value; break;
                    case Pllfreq1: pllfreq1 = value; break;
                    default: other[offset] = value; break;
                }
                ClockMaybeChanged(oldSys, oldAlt);
            }
        }

        public void Reset()
        {
            rcgc = new uint[RegisterCount];
            prReady = new uint[RegisterCount];
            prDueUs = new double[RegisterCount, 32];
            prDueInstr = new ulong[RegisterCount, 32];
            prSeq = new ulong[RegisterCount, 32];
            seqCounter = 0;
            scgc = new uint[RegisterCount];
            dcgc = new uint[RegisterCount];
            other = new Dictionary<long, uint>();
            rsclkcfg = pllfreq0 = pllfreq1 = 0;
            AdcSharedCtl = 0;
            // Nach dem Reset läuft die CPU ab dem Reset-Handler (kein WFI mehr); der Hook meldet das
            // nicht von selbst
            inWfi = false;
            enteringWfi = false;
            haltOnWake = false;
            ResetCpuStats();
            StReset();
        }

        // Offsets und Feldwerte wie in tm4c1294ncpdt.h (SYSCTL_..._R, SYSCTL_DID0_..., SYSCTL_DID1_...);
        // geprüft mit tools/check_header.py
        private const long Did0 = 0x000, Did1 = 0x004;
        // DID0: VER_1 | CLASS_TM4C129 | MAJ_REVA | MIN_2 (Revision A2; driverlib erkennt am CLASS-Feld
        // einen TM4C129, z. B. in SysCtlClockFreqSet)
        private const uint Did0Value = 0x10000000 | 0x000A0000 | 0x00000000 | 0x00000002;
        // DID1: VER_1 | FAM_TIVA | PRTNO_TM4C1294NCPDT | PINCNT_128 | TEMP_I | PKG_QFP | ROHS | QUAL_FQ
        // (Bauteil auf dem EK-TM4C1294XL: TM4C1294NCPDTI)
        private const uint Did1Value = 0x10000000 | 0x00000000 | 0x001F0000 | 0x0000C000 | 0x00000020 |
                                       0x00000008 | 0x00000004 | 0x00000002;
        private const long Ris = 0x050, Rsclkcfg = 0x0B0, Pllfreq0 = 0x160, Pllfreq1 = 0x164, Pllstat = 0x168;
        private const uint RsclkcfgMemtimu = 0x80000000, RsclkcfgNewfreq = 0x40000000, RsclkcfgUsepll = 0x10000000;
        private const uint PllstatLock = 0x00000001;
        private const uint Pllfreq0Pllpwr = 0x00800000;
        private const long Altclkcfg = 0x138;
        // SysTick: Offsets im NVIC (NVIC_ST_..._R - 0xE000E000) und Bits von STCTRL (NVIC_ST_CTRL_...)
        private const long StctrlOffset = 0x010, StreloadOffset = 0x014, StcurrentOffset = 0x018;
        private const uint StctrlEnable = 0x1, StctrlInten = 0x2, StctrlClkSrc = 0x4, StctrlCount = 0x10000;
        private const double PioscFrequency = 16000000;
        private const uint AltclkRtcosc = 0x3, AltclkLfiosc = 0x4;
        // RIS: PLL eingerastet (PLLLRIS), Hauptoszillator angelaufen (MOSCPUPRIS)
        private const uint RisPlllris = 0x00000040, RisMoscpupris = 0x00000100;
        private const uint risAlways = RisPlllris | RisMoscpupris;
        private const long RcgcBase = 0x600;
        private const long ScgcBase = 0x700;
        private const long DcgcBase = 0x800;
        private const long PrBase = 0xA00;
        private const int RegisterCount = 40;   // RCGCWD (0x600) ... RCGCEMAC (0x69C)

        private uint[] rcgc;
        // PR*: schon bereite Bits; Frist (µs virtuell / Befehlsstand), ab der ein Bit bereit ist;
        // Folgenummer des Einschaltens (für die Staffelung)
        private uint[] prReady;
        private double[,] prDueUs;
        private ulong[,] prDueInstr;
        private ulong[,] prSeq;
        private ulong seqCounter;
        private int staggerInstr = 100;
        private double readyDelayUs = 5;
        private TranslationCPU readyCpu;
        private uint[] scgc;
        private uint[] dcgc;
        private Dictionary<long, uint> other;
        private uint rsclkcfg, pllfreq0, pllfreq1;
        // SysTick
        private uint stctrl;                                 // ENABLE, INTEN, CLK_SRC
        private uint stReload, stReloadEff, stHeld;          // STRELOAD, wirksamer Wert, Stand im Halt
        private bool stCount, stPendingReload, stFirst;
        private ulong stFirstLen;
        private Antmicro.Renode.Peripherals.IRQControllers.NVIC systick;
        private Antmicro.Renode.Peripherals.Timers.LimitTimer stTimer;
        private readonly uint moscFrequency;
        // ---- Einzelschritt wie am Debugger ------------------------------------------------------

        // "sysbus.sysctl StepCpu <n> [<budgetMs>]" -> "SS:<erledigt>:<Zustand>:<PC hex>"
        //   erledigt = abgearbeitete Schritte (<= n), Zustand:
        //     ok   alle n Schritte erledigt, CPU hält an
        //     more Zeitbudget (Wanduhr) aufgebraucht, CPU hält an – Rest mit neuem Aufruf
        //     wfi  CPU schläft und ist bis zum Budgetende nicht aufgewacht: sie LÄUFT weiter (mit
        //          aller Peripherie) und hält beim Aufwachen von selbst an (CancelStep bricht ab)
        // Renodes "cpu Step" rechnet bei schlafender CPU (WFI) je Schritt nur eine Befehlszeit
        // (1/PerformanceInMips, z. B. 91 ns) weiter – bis zum nächsten Timer-Interrupt wären
        // Tausende bis Millionen Schritte nötig. Am echten Board endet der WFI-Befehl erst mit dem
        // Interrupt. Deshalb hier: Schläft die CPU, läuft die ganze Simulation (Timer, UART, Pendel
        // …) bis zum Aufwachen weiter; das Aufwachen zählt als ein Schritt, danach steht die CPU vor
        // dem ersten Befehl der Interrupt-Routine.
        public string StepCpu(int count, int budgetMs = 1500)
        {
            var tcpu = machine.GetPeripheralsOfType(typeof(ICPU)).Cast<ICPU>().FirstOrDefault() as TranslationCPU;
            if(tcpu == null) return "SS:0:err:00000000";
            HookWfi(tcpu);
            count = Math.Max(1, Math.Min(count, 100000));
            var watch = System.Diagnostics.Stopwatch.StartNew();
            int done = 0;
            string state = "ok";
            while(done < count)
            {
                if(inWfi || enteringWfi)
                {
                    if(!RunUntilWake(tcpu, Math.Max(1, budgetMs - (int)watch.ElapsedMilliseconds)))
                    {
                        state = "wfi";
                        break;
                    }
                    done++;
                    continue;
                }
                if(watch.ElapsedMilliseconds >= budgetMs)
                {
                    state = "more";
                    break;
                }
                // In Stücken, damit das Budget eingehalten wird und WFI bald erkannt wird. Gerät die
                // CPU mitten im Stück in den WFI, verstreichen die restlichen Schritte als Schlafzeit
                // (je eine Befehlszeit) – ein Interrupt in dieser Zeit weckt sie wie gewohnt. Gezählt
                // werden nur wirklich ausgeführte Befehle.
                int chunk = Math.Min(count - done, StepChunk);
                ulong before = tcpu.ExecutedInstructions;
                tcpu.Step(chunk);
                int executed = (int)Math.Min((ulong)chunk, tcpu.ExecutedInstructions - before);
                done += (inWfi || enteringWfi) ? executed : chunk;
            }
            return string.Format("SS:{0}:{1}:{2:X8}", done, state, tcpu.PC.RawValue);
        }

        // Wartendes "bis zum Aufwachen" (StepCpu mit Zustand wfi) aufheben, z. B. vor "Weiter"
        public void CancelStep()
        {
            haltOnWake = false;
        }

        // Nach einem WFI meldet Renode das Einschlafen erst, wenn die CPU weiterrechnen will – im
        // Einzelschritt also erst beim nächsten Schritt. Der WFI-Befehl selbst wird deshalb über einen
        // Opcode-Hook erkannt (Thumb WFI = 0xBF30): "schläft gleich ein".
        private const ulong WfiOpcode = 0xBF30;

        // true = CPU ist aufgewacht und steht im Einzelschrittmodus; false = schläft noch nach
        // waitMs Wanduhrzeit (läuft dann weiter und hält beim Aufwachen an)
        private bool RunUntilWake(TranslationCPU tcpu, int waitMs)
        {
            woke.Reset();
            haltOnWake = true;
            if(enteringWfi)
            {
                // Schläft die CPU doch nicht ein (Interrupt schon anhängig), hält sie am Befehl danach
                ArmStop(tcpu, tcpu.PC.RawValue);
            }
            tcpu.ExecutionMode = ExecutionMode.Continuous;
            if(machine.IsPaused)
            {
                EmulationManager.Instance.CurrentEmulation.StartAll();
            }
            return woke.Wait(waitMs);
        }

        // Anhalten genau vor dem nächsten Befehl nach dem Aufwachen: Renode prüft den
        // Einzelschrittmodus nur zwischen übersetzten Blöcken – die ganze Interrupt-Routine liefe
        // sonst noch durch. Deshalb ein Adress-Hook (wie ein Haltepunkt des Debuggers) auf den
        // Befehl hinter dem WFI und, wenn ein Interrupt angenommen wird, auf dessen Routine.
        // Die Hooks bleiben stehen (wenige Adressen) und wirken nur, solange haltOnWake gesetzt ist:
        // Renode übernimmt das Entfernen und erneute Setzen am selben Ort nicht zuverlässig.
        private void ArmStop(TranslationCPU tcpu, ulong address)
        {
            lock(stopHooks)
            {
                if(stopHooks.Contains(address)) return;
                stopHooks.Add(address);
            }
            tcpu.AddHook(address, stopHook);
        }

        private void OnStopHook(ICpuSupportingGdb cpu, ulong address)
        {
            if(!haltOnWake) return;
            haltOnWake = false;
            enteringWfi = false;
            ((TranslationCPU)cpu).EnterSingleStepModeSafely(new HaltArguments(HaltReason.Step, cpu, address, null));
            woke.Set();
        }

        private const ulong IcsrAddress = 0xE000ED04;   // NVIC_INT_CTRL_R

        // Einsprungadresse der Ausnahme exception (Nummer wie INT_xxx, Vektortabelle ab VTOR)
        private ulong HandlerAddress(TranslationCPU tcpu, ulong exception)
        {
            var cm = tcpu as CortexM;
            ulong vtor = cm != null ? cm.VectorTableOffset : 0;
            return machine.SystemBus.ReadDoubleWord(vtor + 4 * exception) & ~1UL;
        }

        // WFI (CPU schläft bis zum nächsten Interrupt) meldet Renode nur über einen Hook
        private void HookWfi(ICPU cpu)
        {
            if(wfiHooked) return;
            var tcpu = cpu as TranslationCPU;
            if(tcpu == null) return;
            stopHook = OnStopHook;
            tcpu.AddPostOpcodeExecutionHook(0xFFFF, WfiOpcode, (pc, opcode) => enteringWfi = true);
            tcpu.EnablePostOpcodeExecutionHooks(true);
            tcpu.AddHookAtWfiStateChange(isInWfi =>
            {
                StatWfi(isInWfi);
                inWfi = isInWfi;
                enteringWfi = false;
                if(!isInWfi && haltOnWake) ArmStop(tcpu, tcpu.PC.RawValue);
            });
            // Der Parameter ist Renodes interne Ausnahmeart (IRQ = 5), nicht die Vektornummer;
            // welche Ausnahme angenommen wird, steht in ICSR.VECTPENDING
            tcpu.AddHookAtInterruptBegin(kind =>
            {
                enteringWfi = false;
                uint vector = (machine.SystemBus.ReadDoubleWord(IcsrAddress) >> 12) & 0x1FF;
                StatIsrBegin(vector, tcpu.ExecutedInstructions);
                if(!haltOnWake) return;
                if(vector != 0) ArmStop(tcpu, HandlerAddress(tcpu, vector));
            });
            tcpu.AddHookAtInterruptEnd(kind => StatIsrEnd(tcpu.ExecutedInstructions));
            wfiHooked = true;
        }

        // ---- Statistik: Anteil Schlaf (WFI) / Interrupt-Routinen / Normalbetrieb ----------------
        //
        // "sysbus.sysctl GetCpuStats" -> "CS:<Zeit ns>:<Befehle>:<Schlaf ns>:<ISR-Befehle>:<ISR-Aufrufe>:
        //   <Aufwachen>:<schläft 0/1>:<ISR-Tiefe>:<MIPS>:<Vektor>=<Aufrufe>/<Befehle>,…"
        // Alles seit ResetCpuStats (Reset der MCU, Start). Schlafzeit = virtuelle Zeit zwischen
        // Einschlafen und Aufwachen (laufender Schlaf bis jetzt mitgezählt). Die Wachzeit wird nach
        // ausgeführten Befehlen geteilt: Befehle zwischen Interrupt-Eintritt und Rücksprung zählen
        // zur ISR (verschachtelt: je Vektor ohne die inneren), der Rest zum Normalbetrieb. Renodes
        // Zeitraster ist 1 µs – eine ISR dauert oft nur wenige µs, Befehle sind genauer.
        // Nicht modelliert: Stapeln beim Eintritt (am Board 12 Takte), Wartezyklen des Flash.
        public string GetCpuStats()
        {
            ulong now = machine.LocalTimeSource.ElapsedVirtualTime.Ticks;
            var cpu = machine.GetPeripheralsOfType(typeof(ICPU)).Cast<ICPU>().FirstOrDefault() as TranslationCPU;
            ulong instr = cpu != null ? cpu.ExecutedInstructions : 0;
            if(cpu != null) HookWfi(cpu);
            var sb = new System.Text.StringBuilder();
            lock(statLock)
            {
                ulong sleep = statSleepNs;
                if(statSleeping && now > statSleepSince) sleep += now - statSleepSince;
                ulong isrInstr = statIsrInstr;
                // laufende ISR bis jetzt mitzählen
                if(isrStack.Count > 0) isrInstr += instr - isrStack[0].Start;
                sb.AppendFormat("CS:{0}:{1}:{2}:{3}:{4}:{5}:{6}:{7}:{8}:",
                    now - statStartNs, instr - statStartInstr, sleep, isrInstr, statIsrCount, statWakes,
                    statSleeping ? 1 : 0, isrStack.Count, cpu != null ? cpu.PerformanceInMips : 0);
                bool first = true;
                foreach(var kv in vectorStats)
                {
                    if(!first) sb.Append(',');
                    first = false;
                    sb.AppendFormat("{0}={1}/{2}", kv.Key, kv.Value.Count, kv.Value.Instr);
                }
            }
            return sb.ToString();
        }

        public void ResetCpuStats()
        {
            ulong now = machine.LocalTimeSource.ElapsedVirtualTime.Ticks;
            var cpu = machine.GetPeripheralsOfType(typeof(ICPU)).Cast<ICPU>().FirstOrDefault();
            lock(statLock)
            {
                statStartNs = now;
                statStartInstr = cpu != null ? cpu.ExecutedInstructions : 0;
                statSleepNs = 0;
                statSleepSince = now;
                statSleeping = inWfi;
                statIsrInstr = 0;
                statIsrCount = 0;
                statWakes = 0;
                vectorStats.Clear();
                isrStack.Clear();
            }
        }

        private void StatWfi(bool sleeping)
        {
            ulong now = machine.LocalTimeSource.ElapsedVirtualTime.Ticks;
            lock(statLock)
            {
                if(sleeping && !statSleeping)
                {
                    statSleepSince = now;
                }
                else if(!sleeping && statSleeping)
                {
                    if(now > statSleepSince) statSleepNs += now - statSleepSince;
                    statWakes++;
                }
                statSleeping = sleeping;
            }
        }

        private void StatIsrBegin(uint vector, ulong instr)
        {
            lock(statLock)
            {
                if(isrStack.Count >= MaxIsrDepth) isrStack.RemoveAt(isrStack.Count - 1);   // Schutz, falls ein Ende fehlt
                isrStack.Add(new IsrFrame { Vector = vector, Start = instr });
                statIsrCount++;
                VectorStat v;
                if(!vectorStats.TryGetValue(vector, out v)) vectorStats[vector] = v = new VectorStat();
                v.Count++;
            }
        }

        private void StatIsrEnd(ulong instr)
        {
            lock(statLock)
            {
                if(isrStack.Count == 0) return;
                var f = isrStack[isrStack.Count - 1];
                isrStack.RemoveAt(isrStack.Count - 1);
                ulong incl = instr - f.Start;
                VectorStat v;
                if(vectorStats.TryGetValue(f.Vector, out v)) v.Instr += incl > f.Child ? incl - f.Child : 0;
                if(isrStack.Count > 0) isrStack[isrStack.Count - 1].Child += incl;
                else statIsrInstr += incl;
            }
        }

        private class IsrFrame
        {
            public uint Vector;
            public ulong Start;
            public ulong Child;
        }

        private class VectorStat
        {
            public ulong Count;
            public ulong Instr;
        }

        private const int MaxIsrDepth = 16;
        private readonly object statLock = new object();
        private readonly List<IsrFrame> isrStack = new List<IsrFrame>();
        private readonly SortedDictionary<uint, VectorStat> vectorStats = new SortedDictionary<uint, VectorStat>();
        private ulong statStartNs, statStartInstr, statSleepNs, statSleepSince, statIsrInstr, statIsrCount, statWakes;
        private bool statSleeping;

        private CpuAddressHook stopHook;
        private readonly HashSet<ulong> stopHooks = new HashSet<ulong>();
        private const int StepChunk = 50;
        private readonly System.Threading.ManualResetEventSlim woke = new System.Threading.ManualResetEventSlim(false);
        private volatile bool haltOnWake;
        private volatile bool enteringWfi;

        [ThreadStatic] private static bool peeking;
        [ThreadStatic] private static bool peekNoClock;
        private const ulong FlashSize = 0x100000, SramBase = 0x20000000, SramSize = 0x40000;
        private volatile bool inWfi;
        private bool wfiHooked;
        private readonly IMachine machine;
        private int resetCount;
        private ulong lastResetNs;
    }
}
