# orderflow-binance – Konzept „Daily Bias" als Tagesplan

Stand: 2026-12-02 · Fassung 1 (Entwurf) · Status: **Vorschlag, nicht entschieden** – die Entscheidungen
E1–E10 (§9) trifft der Nutzer; vorher entsteht kein Code.

Dieses Dokument ergänzt [`KONZEPT.md`](KONZEPT.md) und folgt dessen Regeln: Etappen mit Abnahmekriterien,
unabhängiges Review nach jedem Schritt, Ehrlichkeit über die Grenzen der Daten. Es ist Arbeitsgrundlage für
den späteren Implementierer. Kennzeichnung der Aussagen:

- **[Code]** im Quelltext oder in den Migrationen nachgesehen (Stand `main`, `bcccb54`).
- **[Doku]** nur aus `KONZEPT.md`/`RUNBOOK.md`; **in der Datenbank nicht nachgeprüft** (für dieses Konzept
  wurde keine Datenbank abgefragt).
- **[gerechnet]** in den Vorarbeiten oder hier nachgerechnet (Formeln in §3.2).
- **[Annahme]** eigene Einschätzung, nicht belegt. **[zu messen]** = Zahl ist unbekannt und wird in der
  genannten Etappe bestimmt.
- Evidenzgrad: **belegt** (begutachtete Studie, ggf. anderer Markt), **plausibel** (ökonomisch begründbar,
  kein passender Test gefunden), **Folklore** (Lehrmeinung ohne Test).

Gegenstand ist ein Analysewerkzeug und dessen statistische Prüfung. **Keine Anlageberatung, kein Signaldienst.**

---

## 1. Ausgangslage und Ziel

### 1.1 Wunsch des Nutzers

Kein Richtungstipp mit Einstieg zu fester Uhrzeit, sondern ein **Tagesplan mit bedingten Setups**. Sein
Beispiel (sinngemäß, Werte zufällig):

> Sentiment bearish, weil z. B. negatives Funding. Gestriges VAL laut TPO und Volumenprofil liegt bei 103 $.
> SHORT-Einstiege in diesem Bereich suchen. Bestätigung wäre eine Absorption genau dort. Invalidierung
> wäre, wenn der Preis dort auf Zeitrahmen X akzeptiert wird.

Daraus das Produktbild – je Handelstag und Symbol (BTCUSDT, ETHUSDT):

| Teil | Inhalt | Im Chart |
|---|---|---|
| **(a) Kontext** | bevorzugte Seite long / short / neutral **mit Begründung** (Funding, OI × Preis, Trend, Lage zum Vortageswert …) | Legende |
| **(b) Schlüsselzonen** | wenige Zonen aus Vortages-/Mehrtagesstruktur: VAH/VAL/POC aus TPO und Volumenprofil, Vortageshoch/-tief, naked Level; Liquidationszonen (LZ1) als Zielmarken | Band je Zone |
| **(c) bedingtes Setup je Zone** | Richtung, Einstiegsbereich, **Bestätigung** (z. B. Absorption), **Invalidierung** (Akzeptanz jenseits der Zone, operational definiert), Zielmarken | Linien Einstieg / Stop / Ziel |

Dazu ein **ehrlicher Backtest**, der sagt, ob Zonen, Kontext und Bestätigung jeweils etwas beitragen.

Der Plan steht zu Sitzungsbeginn fest und gilt für die Sitzung. **Wann** gehandelt wird, bestimmt der Markt
(Zone wird erreicht) – oder gar nicht (Zone wird nicht erreicht: kein Setup).

### 1.2 Anlass und Faktencheck

Anlass war eine von außen erstellte Liste der Website-Werkzeuge mit der Idee einer Checkliste (+1/0/−1 je
Kriterium, Summe = Bias).

| Aussage der Liste | Befund |
|---|---|
| TPO, Volumenprofil, Stats-Grid, Big Trades, Stacked Imbalances, LZ1-Zonen, Split View sind vorhanden | stimmt **[Code]**. Aber: TPO, Imbalances, „naked"-Status und CVD rechnet **nur der Browser** (`apps/web/src/lib/…`), nur über die geladenen Bars; serverseitig weder Route noch Tabelle |
| „Open Interest fehlt" | **falsch** **[Code]**: `oi_5m`/`oi_day` (Migration 0020), 5-min-Raster ab 2025-01-01 **[Doku]**, dazu vier Ratios aus dem Archiv |
| „Funding Rate fehlt" | **stimmt** **[Code]**: kein Treffer im Repo; auch kein Mark-/Index-Preis in der DB |
| „keine gespeicherten Tageswerte" | halb richtig: `bar_1d`, `fp_1d_b100/b1000`, `data_day` existieren **[Code]**; **abgeleitete** Größen (POC/VA/IB je Tag, „naked seit …", Zonen, Plan) sind nicht gespeichert, aber berechenbar |
| „Tiefe nur aktueller Stand" | für die Anzeige richtig, für die Daten falsch: `book_1m` speichert je Minute dauerhaft **[Code]** – aber erst seit 2026-11-30 **[Doku]** |
| Checkliste mit ~11 Kriterien | mehrere enthalten **Vorausschau** (§1.3); viele messen dasselbe (§4.2) |
| nicht erwähnt | die **kurze Trade-Historie** (ab 2026-06-10) – die wichtigste Einschränkung (§3) |

### 1.3 Vorausschau in der Checkliste

Zum Planzeitpunkt noch nicht bekannt und so nicht verwendbar:

- **„VA-Lage heute vs. gestern"**: die heutige Value Area steht erst am Sitzungsende fest. Zulässig:
  „gestern vs. vorgestern" oder Eröffnung relativ zur Vortages-VA.
- **„IB-Ausbruchsrichtung"**, **Poor High/Low, Single Prints, TPO über/unter POC des laufenden Tages**:
  erst im Lauf bzw. am Ende der Sitzung bekannt. Zulässig nur für den Vortag.
- **„Naked"-Level**: der Web-Code prüft gegen *alle geladenen* Bars. Für den Plan muss „unberührt **zum
  Planzeitpunkt**" gelten.
- **LZ1-Zonen**: Parameter, die danach gewählt wurden, dass die Zonen „im Chart gut aussehen", sind bereits
  an der Vergangenheit angepasst (§5.4).

### 1.4 Was dieses Konzept liefert

In dieser Reihenfolge: (1) eine vorab festgelegte, nachrechenbare Regel für Kontext, Zonen und Setups,
(2) ein ereignisbasiertes Urteil mit Unsicherheitsangabe, getrennt für **Level**, **Kontext** und
**Bestätigung**, (3) ein unveränderliches Vorwärts-Protokoll der Tagespläne als eigentlichen Beleg,
(4) die Chart-Ebene, deren Beschriftung dem Urteil folgt. Das wahrscheinlichste Ergebnis (§10) ist „kein
Vorteil nachweisbar"; auch dafür gibt es eine sinnvolle Anzeige (§8.4).

---

## 2. Was „richtig" heißt: Wertung am Ereignis (Entscheidung E1)

### 2.1 Einwand des Nutzers und zwei verworfene Hauptwertungen

> Ein Bias lässt sich ohne Entry und Exit kaum werten. Beispiel: Bias LONG, Preis 100 um 00:00 UTC,
> Tagesspanne 98–103. War das richtig?

Die Vorarbeiten boten zwei tagesbasierte Wertungen an. Beide werten **eine Vorhersage je Tag ab fester
Uhrzeit** – und damit ein Einstiegssignal, das der Nutzer nicht meint.

| | A: Vorzeichen bis Sitzungsende | B: Standard-Trade (symmetrische Schranken ±k·ATR ab Planzeitpunkt, Zeit-Ausstieg) |
|---|---|---|
| Regel | richtig, wenn `ln(P_end/P_ref)` in Bias-Richtung jenseits einer Totzone 0,10·ATR liegt | Ziel zuerst +1 R, Stop zuerst −1 R; **keine Schranke berührt → Zeit-Ausstieg zum Marktpreis, Bruchteil von R** |
| Freie Parameter | Totzone | k (und Totzone für die Trefferquote) |
| Pfadabhängig | nein | ja |
| Ergebnis | unbeschränkte Rendite, Ausreißer dominieren | auf [−1, +1] R begrenzt |
| Antwort auf den Einwand | nein – der Weg bleibt unbewertet | teilweise – eindeutig in R, aber Einstieg zu fester Uhrzeit |

Das Beispiel durchgerechnet (Bias LONG, Einstieg 100, Spanne 98–103; **angenommen**, weil nicht gegeben:
ATR = 4, also Totzone ±0,4; Schlusskurs und Reihenfolge von Hoch und Tief fehlen im Beispiel):

| Fall | Schluss | Reihenfolge | A | B, k = 1,0 (Stop 96 / Ziel 104) | B, k = 0,5 (Stop 98 / Ziel 102) |
|---|---:|---|---|---|---|
| 1 | 102,5 | erst 103, dann 98 | richtig | Zeit-Ausstieg **+0,63 R** | Ziel zuerst **+1 R** |
| 2 | 102,5 | erst 98, dann 103 | richtig | Zeit-Ausstieg **+0,63 R** | Stop zuerst **−1 R** (Richtung stimmte, Trade verloren) |
| 3 | 99,0 | erst 103, dann 98 | **falsch** | Zeit-Ausstieg **−0,25 R** | Ziel zuerst **+1 R** (Richtung falsch, Trade gewonnen) |
| 4 | 99,0 | erst 98, dann 103 | falsch | Zeit-Ausstieg **−0,25 R** | Stop zuerst **−1 R** |
| 5 | 100,2 | beliebig | flach (Totzone) | Zeit-Ausstieg **+0,05 R** | ±1 R je nach Reihenfolge |

Lesart: A ist der Grenzfall von B für k → ∞; mit weiten Schranken sagt B dasselbe wie A in R, mit engen
entscheidet der Weg. **Beide beantworten die Frage des Nutzers nicht**: Im Beispiel wäre sein Plan gewesen
„Long nur an einer Zone, etwa bei 98,5" – dann ist nicht der Kurs um 00:00 maßgeblich, sondern was an der
Zone geschah.

Die Vorarbeiten empfahlen A als Primär- und B als Sekundärgröße. **Auflösung: keine von beiden ist
Hauptwertung.** Beide bleiben als Nebenkennzahl für den Kontextteil (§6.3): Sie messen, ob der Kontext für
sich einen Richtungswert hat – nützlich als Einordnung und als Baseline, nicht als Produkt.

### 2.2 Hauptwertung: das Ereignis „Zone wurde erreicht"

**Einheit** ist nicht der Tag, sondern die **Erstberührung einer Zone in der Sitzung**. Für jede Zone des
Tagesplans gibt es genau einen dieser Zustände:

| Zustand | Bedeutung | Zählt als |
|---|---|---|
| **nicht definiert** | Level fehlt (Lückentag, Aufwärmzeit) oder Sitzung eröffnet in der Zone | ausgeschlossen, ausgewiesen |
| **nicht erreicht** | Preis kam in der Gültigkeitszeit nicht an das Level | kein Setup; geht in die **Abdeckung** ein |
| **erreicht ohne Bestätigung** | Ereignis; Bestätigung blieb im Fenster aus | Ereignis der Stufe 1; in Stufe 2 „kein Trade" |
| **erreicht mit Bestätigung** | Ereignis; Bestätigung eingetreten | Ereignis der Stufen 1 und 2 |

und für jedes Ereignis genau einen **Ausgang**:

| Ausgang | Regel (Short-Setup; Long gespiegelt) |
|---|---|
| **Ziel erreicht** („Reaktion") | Preis handelt durch das Ziel, bevor Invalidierung oder Notstop eintritt |
| **invalidiert** („Akzeptanz") | Invalidierungsregel erfüllt (§4.5): Ausstieg am Markt zur nächsten Kerzeneröffnung |
| **Notstop** | harter Stop hinter der Zone berührt (begrenzt den Verlust, falls der Preis ohne Akzeptanzmuster durchläuft) |
| **Zeit-Ausstieg** | weder Ziel noch Invalidierung noch Notstop bis Sitzungsende: Ausstieg am Markt, Ergebnis = Bruchteil von R |

Das **Referenz-Setup** (Stufe 1, ohne Bestätigung) macht das Ereignis messbar, ohne dem Nutzer einen
Einstieg vorzuschreiben: Limit-Einstieg am Level, Notstop `S` hinter dem Level, Ziel `S` vor dem Level
(neutral, gleich weit), Invalidierung nach Regel. **1 R = Abstand zum Notstop.** Gemessen werden ab
Berührung: Ausgang, Ergebnis in R nach Kosten, MFE/MAE in ATR, Zeit bis zum Ausgang.

### 2.3 Erfolgsdefinition und die drei Vergleiche

Weil die Invalidierung Verluste früher schneidet als der Notstop, ist die Trefferquote **nicht** gegen 50 %
lesbar (kurzer Verlust, weites Ziel verschieben sie mechanisch). Tragfähig ist nur:

- **Primäre Kennzahl: mittleres R je Ereignis nach Kosten.** Ohne Vorteil ist der Erwartungswert jeder
  Ein-/Ausstiegsregel vor Kosten ungefähr null und nach Kosten negativ – unabhängig von der Geometrie.
- Immer als **Vergleich**, nie absolut:

| Vergleich | Frage | Wie |
|---|---|---|
| **(i) Kontext** | Trägt der „Bias" etwas bei? | dieselben Setups **in Kontextrichtung / gegen den Kontext / bei neutralem Kontext**. Der eigentliche Test des Sentiment-Teils |
| **(ii) Level** | Ist das Level besser als irgendein Preis? | echte Level gegen **Placebo-Level** gleicher Distanz und Volatilität (§6.2) |
| **(iii) Bestätigung** | Verbessert die Bestätigung das Setup? | mit gegen ohne Bestätigung auf denselben Ereignissen – mit Auswahl-Effekt und weniger Fällen (§4.6) |

- Begleitkennzahlen: Anteile der vier Ausgänge, Trefferquote (R > 0), MFE/MAE, **Abdeckung** (Anteil der
  Tage mit mindestens einem Ereignis; Ereignisse je Tag), Ergebnis je Zonentyp und je Coin.

Was das am Beispiel 98–103 heißt: Lag die Long-Zone bei 98,5, ist das Ereignis eingetreten (Tief 98); ob es
„richtig" war, entscheidet sich daran, ob danach das Ziel kam oder zuerst die Akzeptanz unter der Zone.
Lag die Zone bei 97, ist der Tag **kein Fehler und kein Treffer**, sondern „nicht erreicht".

### 2.4 Empfehlung zu E1

**Ereignisbasierte Wertung mit dem Referenz-Setup; primäre Kennzahl mittleres R je Ereignis nach Kosten,
gewertet nur in den drei Vergleichen.** Begründung: Sie misst genau das, was der Plan behauptet (an dieser
Zone, in dieser Richtung, mit dieser Invalidierung), und trennt sauber, ob Level, Kontext oder Bestätigung
tragen. Preis: mehr Freiheitsgrade als eine Tagesprognose (Zonenwahl, Zonenbreite, Invalidierung,
Bestätigung) und abhängige Ereignisse – deshalb Budget und Vorab-Registrierung (§6.4) und Stufen (§2.5).

### 2.5 Stufen

| | Stufe 1 – Zonen-Reaktion | Stufe 2 – Bestätigung und Strukturziele |
|---|---|---|
| Frage | Reagiert der Preis an den Zonen besser als an Placebo-Preisen? Trägt der Kontext? | Verbessern Absorption als Bestätigung und Level/LZ1 als Ziel das Setup? |
| Setup | Referenz-Setup: Limit am Level, neutrales Ziel, Invalidierung nach Regel | Einstieg erst nach Bestätigung; Ziel am nächsten Level bzw. an der LZ1-Zone |
| Daten | Minuten-OHLC genügt | Bestätigung braucht Kauf/Verkauf je Minute, zonengenau den Footprint |
| Wann | zuerst | erst wenn Stufe 1 besteht |

---

## 3. Datenlage und harte Konsequenz

### 3.1 Was ab wann vorliegt

| Daten | in der DB ab | Quelle der Angabe | Folge |
|---|---|---|---|
| Trades/Footprint/Bars (`fp_*`, `bar_*`), `kline_1m`, `big_order` | **2026-06-10** | **[Doku]**, in der DB zu verifizieren | ≈ 175 Tage je Coin bis 2026-12-01 **[gerechnet aus den Daten der Doku]** |
| Open Interest + Ratios (`oi_5m`) | 2025-01-01 | **[Doku]** §13.12 | ≈ 700 Tage |
| Kline-Rohdateien 1m (OHLC, Volumen, Taker-Kauf) | 2025-01-01, **nur als Dateien auf dem Mac** | **[Doku]** §3.1 | billige Brücke (§3.4) |
| aggTrades-Rohdateien | 2025-01-01, Mac | **[Doku]** | bis 2026-06-09 „Regime A": Tail-Fills fehlen (an 352 von 692 gescannten Tagen ≥ 1 abweichende Minute); Import erst mit P7 |
| Gemeldete Liquidationen, Orderbuch (`liq_event`, `book_1m`) | 2026-11-30 | **[Doku]** | 2–3 Tage: **nicht backtestbar**, nur Vorwärtsaufzeichnung |
| Funding, Mark-/Index-Preis | – | **[Code]** | Import nötig (§7.3) |

Was welche Größe braucht:

| Größe | braucht | über ≈ 700 Tage möglich mit |
|---|---|---|
| Vortageshoch/-tief, ATR, Rendite-Merkmale, Ereignis-Ausgänge | Minuten-OHLC | Kline-Brücke |
| **TPO**-Level (VAH/VAL/POC, IB) | Minuten-OHLC (TPO zählt Zeit je Preis, kein Volumen) | Kline-Brücke |
| **Volumenprofil**-Level (VAH/VAL/POC), naked VP-Level | Volumen je Preiszeile | **nur P7**; ohne P7 erst ab 2026-06-10 |
| Kontext OI | `oi_5m` | vorhanden |
| Kontext Funding | Funding-Import | Import |
| Bestätigung, Kerzen-Delta | Kauf/Verkauf je Minute | Kline-Brücke (`taker_buy`) |
| Bestätigung zonengenau, „Delta seit Hoch/Tief" | Footprint bzw. `bar_1m.d_from_*` | **nur P7** |
| LZ1-Zonen als Ziel | OI + Minuten-Spanne/Kauf/Verkauf | Kline-Brücke **[Annahme, zu prüfen]** |
| Buch-gestützte Absorption | `book_1m` | gar nicht – nur vorwärts |

### 3.2 Power-Tabellen (aus der Methodik-Vorarbeit, **[gerechnet]**)

Für eine Trefferquote gegen 50 %, zweiseitig 5 %; `n` = **unabhängige** ausgewertete Beobachtungen.

| n | 95-%-Intervall ± | signifikant ab | wahre Quote für 80 % Power | 80 % Power einseitig 5 % | 80 % Power bei 10 Tests (Bonferroni) |
|---:|---:|---:|---:|---:|---:|
| 150 | 8,0 Pp | 58,7 % | **61,3 %** | 60,1 % | 64,7 % |
| 250 | 6,2 Pp | 56,4 % | **58,8 %** | 57,8 % | 61,5 % |
| 350 | 5,2 Pp | 55,4 % | **57,5 %** | 56,6 % | 59,7 % |
| 500 | 4,4 Pp | 54,6 % | **56,2 %** | 55,5 % | 58,1 % |
| 700 | 3,7 Pp | 53,9 % | **55,3 %** | 54,7 % | 56,9 % |
| 1000 | 3,1 Pp | 53,2 % | 54,4 % | 53,9 % | 55,8 % |
| 1400 | 2,6 Pp | 52,7 % | 53,7 % | 53,3 % | 54,9 % |

Power bei kleinem wahren Vorteil: wahre Quote 53 % → n = 350: **20 %**, n = 700: 35 %; wahre Quote 55 % →
46 % bzw. 75 %. Benötigtes n für 80 % Power: 55 % → 783, 53 % → 2 178, 52 % → 4 903.

Formeln: Trefferquote `p1 − 0,5 = 1,96·0,5/√n + 0,842·√(p1(1−p1)/n)`. Für die Hauptkennzahl **mittleres R**
mit Streuung `σ_R` je Ereignis: nachweisbarer Mittelwert (80 % Power, zweiseitig 5 %) `≈ 2,8·σ_R/√n`; für
die **Differenz zweier Gruppen** (Kontext mit/gegen, echt/Placebo) `≈ 2,8·σ_R·√(1/n₁ + 1/n₂)`.

### 3.3 Stichprobe in Ereignissen statt Tagen

Die Tagesrechnung der Vorarbeiten gilt nicht mehr direkt. Was sich ändert:

- **Mehr Beobachtungen, aber abhängige.** Mehrere Zonen je Tag können erreicht werden; ihre Ausgänge hängen
  zusammen (derselbe Trendtag invalidiert VAL, POC und Vortagestief nacheinander). BTC und ETH am selben Tag
  ebenso. Die effektive Stichprobe liegt **zwischen der Zahl der Tage mit Ereignis und der Zahl der
  Ereignisse**. Deshalb zieht der Bootstrap ganze **Tage** (alle Ereignisse beider Coins eines Tages
  zusammen) und davon Blöcke.
- **Wie viele Ereignisse es gibt, ist unbekannt [zu messen in BIAS-2].** Die Vorarbeiten enthalten dazu nur
  Anbieterzahlen für ES/NQ (Vortages-POC binnen fünf Sitzungen in ≈ 77–79 % wieder gehandelt), nichts für
  BTC/ETH je Sitzung. Die folgende Tabelle ist deshalb eine **Szenariorechnung, keine Schätzung**.
- **Die Vergleiche teilen die Stichprobe.** „In Kontextrichtung" ist bei ≈ 50 % neutralen Tagen und zwei
  Annäherungsseiten nur ein Teil der Ereignisse; ein Differenztest braucht für denselben Effekt grob die
  doppelte bis vierfache Fallzahl.

Szenarien mit Historie ab 2025-01-01 (640 auswertbare Tage nach 60 Tagen Aufwärmzeit), konservativ mit
**einem effektiven Fall je Ereignistag**; `σ_R = 1` als Obergrenze **[Annahme]**:

| Anteil der Tage mit ≥ 1 Ereignis **[Annahme]** | effektives n | Intervall Trefferquote ± | nachweisbares mittleres R (ein Kollektiv) | nachweisbare Differenz zweier gleich großer Hälften |
|---:|---:|---:|---:|---:|
| 30 % | ≈ 190 | 7,1 Pp | ≈ 0,20 R | ≈ 0,41 R |
| 50 % | ≈ 320 | 5,5 Pp | ≈ 0,16 R | ≈ 0,31 R |
| 80 % | ≈ 510 | 4,3 Pp | ≈ 0,12 R | ≈ 0,25 R |

Zum Vergleich: ein Richtungsvorteil von 53–55 % entspricht bei symmetrischem Ergebnis 0,06–0,10 R brutto.
**Mit dem heutigen DB-Stand** (175 Tage, davon 115 auswertbar) sind es bei 50 % Ereignistagen ≈ 58 effektive
Fälle: Intervall ± 12,9 Pp, nachweisbares mittleres R ≈ 0,37.

**BTC und ETH sind fast eine Stichprobe.** Scheinbarer Widerspruch der Vorarbeiten: die Merkmalsbewertung
rechnet mit ρ ≈ 0,8–0,9 (effektiv 1,05–1,1 × n), die Methodik mit ρ = 0,6 (1,25 × n). Auflösung: das sind
**verschiedene Größen** – 0,8–0,9 ist die Korrelation der Tagesrenditen; in `n_eff ≈ 2n/(1+ρ)` gehört die
Korrelation der *Ergebnisse* beider Coins, die die Methodik auf 0,5–0,7 schätzt (ungemessen). Festlegung:
ρ wird in BIAS-2 gemessen und berichtet; der Tages-Bootstrap berücksichtigt sie automatisch; **geplant
wird mit „eine Stichprobe"**.

### 3.4 Folgerung

1. **Mit dem heutigen DB-Stand ist kein Backtest möglich, der etwas entscheidet** – erst recht nicht, wenn
   die Stichprobe in Kontext-Gruppen und Zonentypen geteilt wird.
2. **Voraussetzungen:** Preis-Historie ab 2025-01-01 und Funding. Zwei Wege, die sich ergänzen:
   - **Kline-Brücke (klein):** die vorhandenen 1m-Kline-Dateien 2025-01-01…2026-06-09 nach `kline_1m`
     importieren – ohne Footprint, ohne `data_day`-Eintrag, im Chart unsichtbar. Klines sind die *Referenz*
     des Importers und haben das Tail-Problem der aggTrades nicht. Bekannte Defekte laut Doku: Dumps
     2025-01-14 und 2025-01-29, Lücke in der Quelle 2025-03-10 (ausschließen oder REST-Klines). Damit sind
     **TPO-Level, Vortageshoch/-tief, Kontext, Ereignis-Ausgänge und die Kerzen-Delta-Bestätigung** über
     ≈ 700 Tage rechenbar. Dieser Weg steht in den Vorarbeiten nur als Randbemerkung des Inventars und ist
     ein **Vorschlag dieses Konzepts**; der Importer kann heute keine Klines ohne Trades importieren.
   - **P7 (groß, 6–10 PT, 30–50 GB):** nötig für **Volumenprofil-Level** (das „VAL laut TPO *und*
     Volumenprofil" des Beispiels), zonengenaue Absorption und die exakte Reihenfolge innerhalb einer
     Minute.
3. **Ohne beides:** nur Infrastruktur und Vorwärts-Protokoll.
4. Liquidationen und Orderbuch kommen in keinem Backtest vor; sie werden ab jetzt mitprotokolliert und sind
   frühestens nach ≈ 250–300 Tagen auswertbar.

### 3.5 Anpassung der Methodik-Vorarbeit (offen gesagt)

Die Methodik ging von ≈ 700 gemeinsamen Tagen in der DB und einer Tagesprognose aus. Angepasst:

| Punkt | Methodik-Vorarbeit | hier |
|---|---|---|
| Einheit | Tag (eine Vorhersage) | Ereignis (Erstberührung), nach Tagen geclustert |
| Ohne Historien-Nachzug | nicht behandelt | **kein Holdout, kein Urteil**; nur Infrastruktur + Protokoll |
| Grenze Entwicklung/Holdout | 2026-06-30 / 2026-07-01 | **Regime-Schnitt**: Entwicklung ≈ 2025-03-02…2026-06-09 (465 Tage), Holdout = 2026-06-10 bis zum Tag vor Protokollstart (≥ 175 Tage) |
| Nachteil der neuen Grenze | – | Entwicklung (Klines/repariert) und Holdout (geprüfte Trades) unterscheiden sich in der Datenherkunft; für Minuten-OHLC vermutlich unerheblich **[Annahme]**, wird an Regime-B-Tagen gemessen (`kline_1m` gegen `bar_1m`) |
| Volumenprofil-Level | – | werden **nicht** vor P7 auf dem Holdout-Zeitraum „ausprobiert": das würde den einzigen sauberen Zeitraum verbrauchen |
| Vorwissen | benannt | bleibt: Der Nutzer kennt den Holdout-Zeitraum aus dem Chart; der Holdout schützt nur gegen rechnerische Anpassung |
| Stichtage des Protokolls | 180 und 365 abgedeckte Tage | 180 und 365 **Ereignistage** je Coin; wann das ist, hängt an der gemessenen Ereignisrate |
| Dauer bis zum Nachweis | „grob zweieinhalb Jahre" für 55 % | für die Tagesprognose nachgerechnet 2,7–3,9 Jahre; für Ereignisse erst nach BIAS-2 bezifferbar |

---

## 4. Bausteine des Tagesplans

Die Merkmalsbewertung der Vorarbeit bleibt gültig, wird aber **umsortiert**: Kontextmerkmale bestimmen die
bevorzugte Seite (§4.2), Strukturlevel die Zonen (§4.3), Orderflow die Bestätigung (§4.6).

### 4.1 Sitzung, Planzeitpunkt, gemeinsame Größen (E7)

- **Sitzung** `d` = `[S_d, S_d + 24 h)`. Bei einem 24/7-Markt ist `S_d` eine freie Festlegung und der
  wirksamste versteckte Hyperparameter: verschiebt man ihn, ändern sich Profile, Level, Kontext und
  Ereignisse gleichzeitig. Vorschlag: **00:00 UTC fest** (`offsetH = 0`) für Backtest, Registrierung und
  Protokoll – Projektstandard (KONZEPT §10.1), keine Sommerzeit. Jede andere Sitzung ist ein neuer, gezählter
  Versuch. Die Chart-Einstellung `offsetH` bleibt frei; die Plan-Ebene rechnet in UTC und sagt das.
- **Planzeitpunkt** `T0 = S_d`: der Plan nutzt nur Daten `< S_d`. **Gültig** von `S_d + 5 min` bis eine
  Minute vor Sitzungsende; Berührungen davor zählen nicht (der Plan muss nachweislich vorher geschrieben
  sein).
- Ein **Kontext-Update nach der Initial Balance** (`T1 = S_d + 60 min`, zusätzlich Rendite der ersten
  Stunde – das einzige *belegte* Richtungsmerkmal) ist als registrierte Zweitvariante vorgesehen, nicht in
  v1. Hier weichen die Vorarbeiten voneinander ab (Methodik: T0 primär; Merkmalsbewertung: beste Evidenz
  erst zu T1). Auflösung: Der Plan entsteht zu T0, weil Zonen vor T1 erreicht werden können; das
  T1-Update gilt nur für Ereignisse nach T1 und wird getrennt gewertet.
- `A_d` = Wilder-ATR(14) aus 14 abgeschlossenen Vorsitzungen. `z(x)` = z-Wert über die letzten 60 Sitzungen
  vor `d` (Aufwärmzeit 60 Tage), bei ±2 gekappt. OI zu `t`: letzter Punkt mit `ts ≤ t − 5 min`. Funding:
  nur abgerechnete Sätze `< t`. Beide Coins haben identische Parameter.

### 4.2 Kontext: bevorzugte Seite

| # | Merkmal | Definition (Stand T0) | Quelle im Repo | Begründung | Vorzeichen vorab | Evidenz |
|---|---|---|---|---|---|---|
| **K4** | Mehrtagestrend | `ln(C_{d−1}/C_{d−8}) / (√7 · A_d/C_{d−1})` | `kline_1m` / `bar_1d` | Zeitreihen-Momentum | **+** | **belegt** auf Wochensicht (Liu/Tsyvinski), nicht auf Tagessicht; in 1–2 Jahren mit „Bullen- oder Bärenjahr" vermengt |
| **K7** | Funding-Extrem | `z(Mittel der letzten 3 abgerechneten Sätze)`, wirksam nur bei `|z| > 1,5` | neu: `funding_rate` (§7.3) | hohes positives Funding = gehebelte Long-Überfüllung | **−** (Contrarian), siehe unten | Mechanik **belegt** (He et al.: Funding ist großteils Echo des jüngsten Trends); Prognosewert **plausibel**, nicht belegt; selten aktiv |
| **K6** | OI-Impuls × Richtung | `z(ΔOI% über 24 h) · sign(r 24 h)` | `oi_5m` | neuer Hebel hinter der Bewegung: tragfähig *oder* überfüllt | offen | **belegt** nur für Rohstoffe auf Monatssicht (Hong/Yogo); Krypto/Tag **plausibel** |
| **K3** | Vortagesrendite | `ln(C_{d−1}/O_{d−1}) / (A_d/O_{d−1})`, gekappt ±2 | `kline_1m` / `bar_1d` | Tages-Momentum oder -Reversal | offen | kein Test gefunden → **plausibel** |
| **K5** | Eröffnungslage zum Vortageswert | `(O(S_d) − pPOC) / A_d` (TPO-POC des Vortags) | TPO aus Minuten-OHLC | „Open in/außerhalb VA" in einer Zahl | offen | **Folklore** |
| **K1** | Erststunden-Rendite (nur T1-Update) | `ln(C(T1)/O(S_d)) / (A_d/O(S_d))` | `kline_1m` / `bar_1m` | Intraday-Momentum | **+** | **belegt** für Bitcoin (Shen et al. 2022; Wen et al. 2022 finden Momentum *und* Reversal); die Studien sagen die *letzte halbe Stunde* vorher, Spot bis ≈ 2020 |

**Kontextregel v1 (Vorschlag):** stetiger, gleichgewichteter Score nur aus Merkmalen mit vorab festem
Vorzeichen: `Score = z(K4) − K7*`; mittlere 50 % der rollierenden Score-Verteilung (60 Sitzungen) =
**neutral**, oberes Viertel long, unteres short. K6, K3, K5 werden berechnet, in der Begründung **angezeigt**
und einzeln ausgewertet, bestimmen aber die Seite nicht; sie sind Kandidaten für die eine erlaubte
Überarbeitung v2.

Dazu vier ehrliche Anmerkungen:

- **Widerspruch der Vorarbeiten zur Kombination:** Methodik = Votum {−1, 0, +1} je Merkmal und Summe (nah
  an der Checkliste); Merkmalsbewertung = stetiger z-Score (Schwellen je Kriterium sind zusätzliche
  Freiheitsgrade, Diskretisierung verwirft Information). Aufgelöst zugunsten des stetigen Scores; die
  Checkliste bleibt als *Darstellung* der Begründung.
- **Der Kontext v1 ist im Kern „7-Tage-Trend, an Funding-Extremtagen gedämpft".** Das ist der Stand der
  Evidenz zu T0, kein Mangel der Regel. Strukturproblem jeder langen Checkliste: steigt der Preis, sind
  „Open über VA", „VA höher", „CVD positiv", „Funding hoch", „Long-Liquidationen unten" gleichzeitig
  erfüllt – elf Punkte in eine Richtung sind ein bis zwei unabhängige Informationen.
- **Funding-Vorzeichen:** Im Beispiel des Nutzers steht „bearish, weil negatives Funding" (Lesart: Funding
  folgt der Stimmung). Die Merkmals-Vorarbeit setzt die Gegenthese (negatives Extrem = Shorts überfüllt =
  eher bullish). Belegt ist nur, dass Funding dem Trend *folgt*; welche Lesart Prognosewert hat, ist offen.
  Es muss **eine** vorab gewählt werden (E9) – oder K7 läuft mit offenem Vorzeichen nur explorativ.
- Kein angepasstes Modell in v1 (keine Regression, keine Bäume): bei dieser Stichprobe passt jede
  Gewichtsschätzung vor allem Rauschen an.

Nicht im Kontext, mit Grund: BTC/ETH-Gleichlauf (dasselbe Signal doppelt), Wochentag (Befunde nicht
beständig, Zellen zu klein), Long/Short-Ratios (nur Anekdoten; Zeitbezug der Ratio-Spalten in `oi_5m` laut
Inventar ungeprüft; live erst am Folgetag) – letztere explorativ.

### 4.3 Zonen: Schlüssel-Level

**Skepsis vorweg (aus der Merkmals-Vorarbeit):** Für Market-Profile-Level gibt es **keine begutachtete
Evidenz**. Die einzige Auswertung mit ausgewiesener Basisrate (Anbieterquelle, ES/NQ, Stundenbalken) zeigt
für die 80-%-Regel und den POC-„Magneten" **keinen Vorteil gegenüber gewöhnlicher Kursbewegung**. Level
nahe am Preis werden ohnehin oft gehandelt. Ob VAH/VAL/POC mehr sind als auffällige Preise, ist genau die
Frage, die der ereignisbasierte Backtest mit Placebo-Leveln klären soll – das Konzept unterstellt es nicht.

| Level | Definition (Stand T0) | Quelle | Verfügbar über | Evidenz | Erster Wurf |
|---|---|---|---|---|---|
| TPO-VAH / TPO-VAL | Value Area 70 % des Vortags, 30-min-Blöcke, feste Zeilengröße je Symbol | `computeTpo` (heute `apps/web`, Umzug nach core) | ≈ 700 Tage (Kline-Brücke) | **Folklore** | **ja** |
| Vortageshoch / -tief | Extrem der Vorsitzung | Minuten-OHLC | ≈ 700 Tage | **Folklore**; hohe Basisrate | **ja** |
| TPO-POC | Zeile mit den meisten TPOs | wie oben | ≈ 700 Tage | **Folklore**; Annäherungsseite oft unklar (liegt mitten im Wert) | als Ziel, nicht als Einstiegszone |
| VP-VAH / VP-VAL / VP-POC | Volumenprofil des Vortags | `fp_1d_b100` + `value-area.ts` (core) | **P7**, sonst ab 2026-06-10 | **Folklore** | nach P7; dann auch **Konfluenz** TPO + VP |
| naked Level älterer Sitzungen | VAH/VAL/POC, unberührt in (Profilende, T0] | `firstTouch` (Umzug nach core) mit `end = T0` | wie das zugrunde liegende Profil | **Folklore**; „Magnet" unbelegt | Stufe 2 |
| LZ1-Zonen | oberste geschätzte Zonen, eingefroren (§5.4) | `packages/core/src/liqzone/` + `zonesOf` (Umzug) | ab OI-Beginn + Einschwingen | Modell, unbelegt; richtungsmäßig zweideutig | **nur als Zielmarke**, Stufe 2 |

Regeln für alle Zonen:

- **Zone** = Band `[L − w, L + w]` um das Level `L`, `w = 0,10 · A_d` (ein Wert, vorab).
- **Zusammenlegen:** Level, deren Bänder sich überlappen, bilden **eine** Zone (ein Ereignis); die Zahl der
  beteiligten Level („Konfluenz") wird als Attribut geführt und beschreibend ausgewertet.
- **Zeilengröße** der Profile fest je Symbol (Vorschlag: 100 Referenz-Ticks wie `fp_1d_b100` und das
  LZ1-Raster – BTC 10 USDT, ETH 1 USDT). Sie beeinflusst VAH/VAL und ist ein gezählter Freiheitsgrad.
- Profile nur aus **vollständigen** Vorsitzungen; Lückentage liefern keine Level (ausgewiesen).

### 4.4 Setup je Zone

- **Richtung aus der Annäherungsseite:** Liegt `O(S_d)` unter der Zone, kommt der Preis von unten →
  **Short**-Setup (Zone als Widerstand, wie im Beispiel des Nutzers); liegt es darüber → **Long**-Setup.
  Eröffnung in der Zone → kein Setup.
- **Kontextbezug:** Jedes Setup ist „in Kontextrichtung", „gegen den Kontext" oder „Kontext neutral". Der
  Plan hebt Setups in Kontextrichtung hervor und zeigt die anderen zurückhaltend; **gerechnet und
  protokolliert werden alle** – sonst gäbe es den Vergleich (i) nicht.
- **Einstiegsbereich:** die Zone. Referenz-Einstieg für die Wertung: Limit am Level `L`, gefüllt nur bei
  **Durchhandeln** (mindestens ein Tick jenseits).
- **Notstop:** `L ± S`, `S = 0,5 · A_d` (E8). **Ziel Stufe 1:** `L ∓ S` (neutral). **Ziel Stufe 2:**
  nächstes Level in Setup-Richtung bzw. LZ1-Zone.
- Nur die **Erstberührung** je Zone und Sitzung; kein Wiedereinstieg, keine Teilgewinne, kein Nachziehen.
- Bewusst **nicht** in v1: das Gegen-Setup „Akzeptanz → mit dem Ausbruch handeln" (Fortsetzung). Es ist die
  naheliegende Erweiterung, aber ein eigener Satz Freiheitsgrade; die Ereignisdaten dafür fallen ohnehin an.

Widerspruch der Vorarbeiten zu Stop/Ziel: Merkmalsbewertung 1,0/1,0 ATR ab festem Zeitpunkt bzw. für
Level-Einstiege „Stop 0,5 ATR hinter dem Level"; Methodik 0,5 ATR symmetrisch als Label und 0,5/1,0 ATR als
Handelsregel. Auflösung: Für Zonen-Setups **Notstop 0,5 ATR hinter dem Level, neutrales Ziel 0,5 ATR**
(gleich weit, damit die Geometrie nichts vortäuscht); asymmetrische und strukturbezogene Ziele erst in
Stufe 2, aus der MFE/MAE-Verteilung des Entwicklungszeitraums begründet. 1,0/1,0 ATR bleibt der Standard
der Nebenkennzahl (§6.3).

### 4.5 Invalidierung: „Akzeptanz auf Zeitrahmen X" (E3)

Operational, point-in-time, ohne Ermessensspielraum. Kandidaten:

| Definition | Regel (Short-Setup; „jenseits" = über `L + w`) | Daten | Für | Gegen |
|---|---|---|---|---|
| **I1 – N Schlusskurse** | `N` aufeinanderfolgende **geschlossene** Kerzen des Zeitrahmens X schließen jenseits der Zone | OHLC | einfach, im Chart sofort nachvollziehbar, über ≈ 700 Tage rechenbar | zwei Parameter (X, N) |
| I2 – TPO-Perioden | wie I1 mit X = 30 min, gezählt in TPO-Blöcken der Sitzung | OHLC | passt zum TPO-Vokabular; entspricht der „Akzeptanz" der 80-%-Regel | ist I1 mit festem Raster |
| I3 – Volumenanteil | seit Berührung liegen ≥ q % des gehandelten Volumens jenseits der Zone | Footprint | nah an der Auktionsidee | braucht P7; zwei Parameter (q, Fenster); schwerer zu erklären |

Vorschlag: **I1 mit X = 30 min und N = 2** (zwei geschlossene 30-min-Kerzen jenseits der Zone, im festen
Raster ab Sitzungsbeginn – also zugleich I2). Ausstieg am Markt zur Eröffnung der nächsten Minute.
Begründung: gängige Akzeptanz-Definition der Market-Profile-Praxis, nur OHLC nötig, ein Wertepaar.
X = 15 min / N = 2 und X = 30 min / N = 1 laufen als registrierte Empfindlichkeit (gezählt). Der Notstop
greift unabhängig davon.

### 4.6 Bestätigung: „Absorption" (E4)

**Gemeint:** An der Zone wird aggressiv in Annäherungsrichtung gehandelt, aber der Preis kommt nicht voran –
jemand nimmt die Marktorders passiv auf.

**Evidenz:** Orderflow *erklärt* die gleichzeitige Preisbewegung (Cont et al.), und die Preiswirkung hängt
von der Tiefe ab – insofern **plausibel**. Für einen Vorhersagewert über Minuten hinaus fand die Vorarbeit
keinen Beleg; Stacked Imbalances, Delta seit Hoch/Tief und Chart-Divergenzen stuft sie als **Folklore** ein
(viele freie Parameter, im Nachhinein eindeutig, vorab nicht). Die Bestätigung ist deshalb **Stufe 2** und
wird als Zusatz gegen Stufe 1 gemessen, nicht vorausgesetzt.

**Operationale Definitionen** (Short-Setup; Fenster `M` Minuten ab Erstberührung; alle nur aus
geschlossenen Kerzen):

| Stufe | Definition | Daten | Historie |
|---|---|---|---|
| **B1 – Kerzen-Absorption** | eine 5-min-Kerze im Fenster, deren Hoch in der Zone liegt, die **unter** `L` schließt und deren Delta (Kauf − Verkauf) **positiv** und ≥ dem 80-%-Quantil der 5-min-Beträge der letzten 30 Sitzungen ist („Delta gegen die Kerzenrichtung") | Kauf/Verkauf je Minute (`kline_1m.taker_buy` bzw. `bar_1m`) | ≈ 700 Tage (Kline-Brücke) |
| B2 – Delta-Umkehr | wie B1, statt positivem Kerzen-Delta: Delta **seit dem Hoch** der Kerze negativ | `bar_1m.d_from_high`/`d_from_low` (COT) **[Code]** | nur mit Trades (P7 / ab 2026-06-10) |
| B3 – zonengenau | Kauf-Überschuss **in den Preiszeilen der Zone** über Schwelle, ohne Schluss jenseits der Zone | `fp_1m` | nur mit Trades |
| B4 – Buch-gestützt | passive Menge in der Zone nimmt trotz Marktorders nicht ab (`book_1m`: `q_inc`/`q_dec`, Ruhemenge) | `book_1m` | **ab 2026-11-30, nur vorwärts** |

Vorschlag: **B1** als eine registrierte Bestätigung der Stufe 2 mit `M = 30` Minuten; B2–B4 werden
mitgerechnet bzw. mitprotokolliert und sind explorativ. Einstieg nach Bestätigung: Markt zur Eröffnung der
nächsten Minute; Notstop und Ziel bleiben am Level verankert.

**Auswahl-Effekt, offen benannt:** Bestätigte Setups steigen später und zu anderem Preis ein; Ereignisse,
bei denen der Preis sofort dreht, bestätigen oft gar nicht und entgehen. Deshalb zwei Zahlen nebeneinander:
mittleres R **je bestätigtem Trade** und **je Ereignis** (unbestätigte = 0), jeweils gegen Stufe 1 auf
denselben Ereignissen. Die Fallzahl sinkt weiter **[zu messen]**.

**Gemeinsame Definition im Kern:** Die Absorptions-Erkennung liegt als reine Funktion in `packages/core`
und wird von Backtest, Protokoll **und** einer Chart-Markierung benutzt. Ein Absorptions-Marker für den
Chart steht in `KONZEPT.md` bisher nur als „Absorptionszonen – nice" (§6.1); eine eigene Etappe dafür ist
im Repo nicht beschrieben. Entsteht sie, benutzt sie dieselbe Funktion – nicht eine zweite Definition.

### 4.7 Verworfen oder nur explorativ

| Kriterium | Status | Grund |
|---|---|---|
| 80-%-Regel als Regel | verworfen; ihr Kern („Akzeptanz") lebt in §4.5 | einzige Auswertung mit Basisrate zeigt keinen Vorteil; selten; Definition schwankt |
| Opening Types | verworfen | qualitativ, viele Schwellen; deckungsgleich mit K1 |
| IB-Ausbruch | explorativ (IB-Hoch/-Tief als Zonen der laufenden Sitzung erst ab T1 möglich) | tritt fast immer ein; pfadabhängiger Zeitpunkt |
| Poor High/Low, Single Prints, Excess | Anzeige unschädlich; kein Baustein | hängt an der Zeilengröße; ohne Zeithorizont nicht falsifizierbar |
| TPO-Zählung über/unter POC | verworfen | widersprüchliche Deutung, kein Test |
| Stacked Imbalances als Zonen | explorativ | ≥ 4 freie Parameter, hängt an der Kachel-Zeilengröße |
| Big Trades | explorativ | Schwelle frei; unterhalb `big_floor_n` rückwirkend nicht rekonstruierbar |
| Gemeldete Liquidationen, Buch-Imbalance | nur Vorwärtsaufzeichnung | Daten erst seit 2026-11-30 |

---

## 5. Point-in-time-Schutz

### 5.1 Grundregel und Fallen

Ein Planbaustein zum Zeitpunkt `t` darf nur Daten nutzen mit **Ereigniszeit `< t` und Verfügbarkeitszeit
`≤ t`**. Bestätigung und Invalidierung nutzen nur **geschlossene** Kerzen; gehandelt wird frühestens zur
Eröffnung der nächsten Minute.

| Falle im vorhandenen Code **[Code]** | Regel |
|---|---|
| `/profiles/daily`, `computeTpo`, `bar_1d`, `fp_1d_*` kennen den ganzen Tag | nur für abgeschlossene Vorsitzungen. `computeTpo(… dataTo)` begrenzt nur die Fehlblockzählung, **nicht die Bars** – Bars vorher abschneiden |
| „naked" im Web = unberührt bis zum letzten geladenen Bar | „unberührt in (Profilende, T0]" (`firstTouch` mit `end = T0`) |
| Imbalance-Zonen hängen an der Kachel-Zeilengröße | festes R je Symbol, falls je genutzt |
| Tagesbezeichnung bei `offsetH ≠ 0` | entfällt mit `offsetH = 0`; trotzdem über `from/to` in ms verbinden, nie über `day` |
| provisorische Tage werden ≈ 07:45 UTC ersetzt | zu T0 ist der Vortag noch provisorisch: Level können sich nach der Finalisierung minimal verschieben. `state`/`version` mitschreiben; Abweichung täglich messen (§6.1 c) |
| OI mit Zeitstempel `t` liegt erst nach `t` vor; Archiv wird laut Doku gerade neu erzeugt | `ts ≤ t − 5 min`; `oi_5m.inserted_at` als Verfügbarkeitszeit |
| LZ1 liest nur zu `stateTime` | Stichzeitpunkt auf dem 5-min-Raster; Einschwingen W Tage |
| Lücken (Minuten ohne Zeile; 2026-10-27 00:02–00:30) | „unbekannt" statt 0; Sitzung liefert keine Level |

### 5.2 `PointInTimeView`

Plan- und Erkennungsfunktionen bekommen **keinen** Datenbankzugriff, nur eine Sicht mit festem `asOf`:

```ts
interface PointInTimeView {
  readonly asOf: number;                               // ms UTC
  candles1m(sym, from, to): Promise<Candle[]>;         // nur geschlossene Kerzen < asOf; wirft bei to > asOf
  openInterest(sym, from, to): Promise<OiPoint[]>;     // ts <= asOf − 5 min
  funding(sym, from, to): Promise<FundingPoint[]>;     // nur abgerechnete Sätze < asOf
  sessionProfile(sym, session, kind): Promise<Profile>;// 'tpo' | 'vp'; nur abgeschlossene Sitzungen
  footprint1m(sym, from, to): Promise<FpMinute[]>;     // nur geschlossene Minuten < asOf
}
type PlanFn = (view: PointInTimeView, sym: SymbolId) => Promise<DayPlan>;
```

- Schnittstelle in `packages/core/src/bias/` (ohne DB-Abhängigkeit); Implementierungen DB-gestützt (CLI)
  und In-Memory (Tests). Durchsetzung über ESLint `no-restricted-imports` (eine solche Regel gibt es im
  Repo heute nicht) und ohne `Date.now()`.
- Der **Plan** wird mit `asOf = T0` gerechnet. Die **Ereignis-Auswertung** (Berührung, Bestätigung,
  Invalidierung, Ausgang) ist eine getrennte Funktion, die die Sitzung Minute für Minute durchläuft und je
  Schritt nur die Vergangenheit sieht.

### 5.3 Verfälschungstest (Pflicht in der CI)

Für ≈ 50 zufällige `(Symbol, Sitzung)`:

1. Plan auf Originaldaten → `F_a`.
2. Alle Datensätze mit `ts ≥ T0` **löschen** → `F_b`.
3. Alle Datensätze mit `ts ≥ T0` **verfälschen** (Preise × 0,5–2, Kauf/Verkauf vertauscht, OI × 3,
   Funding-Vorzeichen gedreht, Tagesprofile/Tagesbars ab der laufenden Sitzung durch Unsinn ersetzt) → `F_c`.
4. Zusicherung: `F_a`, `F_b`, `F_c` **bitgleich** (Hash des kanonisch serialisierten Plans).

Dasselbe für die Ereignis-Auswertung an zufälligen Minuten `t`: Zustand bis `t` darf sich durch Löschen
oder Verfälschen von Daten `≥ t` nicht ändern. Der Test muss abgeleitete Tabellen vergiften (Tagesprofile,
`bar_1d`, LZ1-Zustand). **Leck-Köder:** ein absichtlich verbotener Baustein (Tageshoch der laufenden
Sitzung als Zone) muss an der Sicht mit einer Exception scheitern.

Jede Normalisierung (z-Wert, Quantil, ATR) ist eine Funktion von Daten `< t`; keine Schwelle als Quantil
der Gesamthistorie.

### 5.4 Einfrieren der LZ1-Parameter

LZ1 ist ein Modell mit unbelegten Annahmen (50/50, Hebelgewichte, mmr-Stufe 1; KONZEPT §13.13). Für alles,
was in Plan, Export oder Protokoll eingeht:

- genau **eine** Parametrierung, vorab: `LZ_MODEL`, `LZ_CORE_REVISION`, Rückblick W, Hebelgewichte und
  **ein** Halbwertszeit-Wert aus `defaultParams()`; als `lz_params_hash` in jeder Export- und Protokollzeile.
- Keine Änderung anhand von Ergebnissen. Eine Kalibrierung gegen gemeldete Liquidationen ist erst ab
  2026-11-30 möglich; rückwirkend angewandt trüge sie Zukunftswissen in den Backtest. Kalibrierung = **neue
  Version**, bewertet nur im Vorwärts-Protokoll.
- Vorbehalt: die mmr stammt aus den heutigen Brackets (`updateTime` 2025-08-19 laut Doku).
- Vor jeder Nutzung als Ziel sinnvoll: Validierung des Zonenmodells gegen die seit 2026-11-30 gemeldeten
  Liquidationen (eine CLI `liqzone-validate` gibt es im Repo nicht; sie passt als Unterbefehl in §7.3, ist
  aber nicht Teil dieses Konzepts).

---

## 6. Backtest-Design

### 6.1 Plausibilitätsproben der Kette

a) **Synthetische Irrfahrt:** ganze Kette auf simulierten Preisen → mittleres R ≈ 0 vor Kosten, negativ
   danach; echte Level = Placebo.
b) **Kontext-Permutation:** Kontext zufällig gegen die Tage verschoben → kein Unterschied mit/gegen.
c) **Wiedergabe-Gleichheit im Betrieb:** täglich den Plan von gestern aus der heutigen Datenbank neu rechnen
   und mit dem Protokoll vergleichen; Abweichungsquote in den Bericht (misst provisorisch gegen final und
   Kline- gegen Trade-Quelle).
d) **Verzögerungsprobe:** Level und Kontext um einen Tag verzögert. Wird das Ergebnis *besser*, stimmt die
   Zeitzuordnung nicht.

### 6.2 Vergleichsmaßstäbe

1. **Placebo-Level (Vergleich ii).** Für jeden Tag werden die Level-Abstände `(L − O(S_d))/A_d`
   **anderer Tage** (blockweise permutiert) auf den heutigen Eröffnungskurs und die heutige ATR übertragen.
   So haben Placebos dieselbe Distanz- und Volatilitätsverteilung, aber keinen Bezug zur gestrigen
   Struktur. Placebos innerhalb `w` eines echten Levels werden verworfen. Viele Ziehungen (z. B. 1 000)
   ergeben die Nullverteilung des mittleren R; der p-Wert ist der Anteil der Ziehungen mit mindestens
   gleich gutem Ergebnis. Zusätzlich **runde Preise** in gleicher Distanz als zweite, anschauliche Placebo-Art.
2. **Kontext (Vergleich i):** mit / gegen / neutral; Block-Permutation des Kontexts gegen die Tage
   (10 000 Wiederholungen) – berücksichtigt Drift und Long-Anteil automatisch.
3. **Naive Kontexte** auf denselben Ereignissen: immer long, immer short, Vortagesrichtung, Momentum der
   letzten 5 Sitzungen. Der Kontext v1 muss die beste davon schlagen (sein Kern *ist* Momentum).
4. **Long- und Short-Setups je für sich** – in einer Aufwärtsphase gewinnen Long-Setups an jeder Zone.

### 6.3 Kennzahlen und Intervalle

- **Mittleres R je Ereignis nach Kosten** (primär), Median, Summe R; **stationärer Block-Bootstrap über
  Tage** (alle Ereignisse beider Coins eines Tages zusammen; mittlere Blocklänge 5 und 10 Tage,
  10 000 Ziehungen, fester Startwert).
- Anteile der Ausgänge (Ziel / invalidiert / Notstop / Zeit), Trefferquote, MFE/MAE in ATR, Zeit bis zum
  Ausgang; Kosten je Trade in R.
- **Abdeckung:** Anteil der Tage mit ≥ 1 Ereignis, Ereignisse je Tag, Anteil „nicht erreicht" je Zonentyp;
  Füllquote des Referenz-Limits.
- Je Zonentyp, Konfluenz-Zahl, Coin, Long/Short, zeitlichem Viertel, Regime (ex ante definiert):
  **beschreibend**, mit n und Intervall. Daraus keine Regeln ableiten, ohne neu zu registrieren.
- **Nebenkennzahl Kontext als Richtungsprognose** (§2.1): Variante A (Vorzeichen bis Sitzungsende) und
  Variante B (Standard-Trade ab `S_d + 5 min`, symmetrisch 1,0 × ATR, Zeit-Ausstieg) je Tag mit
  nicht-neutralem Kontext. Dient der Einordnung („hat der Kontext allein Richtungswert?") und als Baseline;
  kein Erfolgskriterium, kein Produkt.

### 6.4 Mehrfachtest-Budget, Vorab-Registrierung, Holdout

**Freiheitsgrade** – mehr als bei einer Tagesprognose, deshalb je **ein** Wert, vorab:

| Baustein | Stellgrößen |
|---|---|
| Sitzung | Beginn; Gültigkeitsfenster |
| Kontext | Merkmale, Vorzeichen, Neutral-Breite |
| Zonen | Level-Satz, Profil-Zeilengröße, VA-Prozent, TPO-Blocklänge, Zonenbreite `w`, Zusammenlegen |
| Setup | Annäherungsregel, Notstop `S`, Ziel |
| Invalidierung | Zeitrahmen X, Anzahl N |
| Bestätigung | Art, Fenster `M`, Kerzenlänge, Schwelle |

**Budget:**

| Posten | Zahl |
|---|---|
| Registrierte Hypothesen Stufe 1 | **H1 Level:** Referenz-Setups an echten Zonen des ersten Wurfs (alle Kontexte) haben höheres mittleres R als an Placebo-Leveln. **H2 Kontext:** Setups in Kontextrichtung haben höheres mittleres R als Setups gegen den Kontext. Holm über beide, einseitig 5 % |
| Registrierte Hypothese Stufe 2 | **H3 Bestätigung:** B1 erhöht das mittlere R je Ereignis gegenüber Stufe 1 (gepaart). Eigene Registrierung, erst nach Stufe 1 |
| Zonentypen, Kontextmerkmale einzeln | explorativ (Holm/q-Wert als Spalte), nicht zur Auswahl |
| Parametervarianten | keine; registrierte Empfindlichkeiten (§4.5, `w` ±1 Stufe, `S` ±1 Stufe) nur als Bild; jede Zelle zählt im Versuchszähler |
| Überarbeitungen | höchstens **eine** (v2) auf dem Entwicklungszeitraum |

**Vorab-Registrierung** (vor der ersten Kennzahl): `docs/bias/PREREG-v1.md` + maschinenlesbare
`docs/bias/bias-spec-v1.json`, per Commit datiert. Inhalt: Coins, Zeitraum, Datenstand, Ausschlussregeln,
Aufwärmzeit; Sitzung; Kontextregel; Level-Satz und alle Profilparameter; Zonenregel; Setup, Invalidierung,
Bestätigung; Placebo-Verfahren; Hypothesen, Test, Niveau; Bootstrap-Einstellungen; Kostenmodell; Erfolgs-,
Abbruch- und Holdout-Kriterium; Auswertungsplan des Protokolls; „was ausdrücklich nicht gemacht wird".

- **Spec-Hash:** SHA-256 über die kanonisch serialisierte Spec; steht mit dem Git-Commit in jedem Ergebnis
  und jeder Protokollzeile.
- **Versuchszähler:** Tabelle `bias_trial`; jeder Lauf, der Kennzahlen ausgibt, schreibt seinen Eintrag
  selbst. Die Zahl verschiedener Spec-Hashes ist `N` für Reality Check/Deflated Sharpe und steht auf der
  Berichtsseite („Versuch k von N").
- **Erfolgskriterien** (bestimmen, was der Plan zeigen darf, §8.4):
  - *Level tragen:* H1 bestanden **und** mittleres R nach Kosten der echten Zonen > 0 mit unterer Grenze
    des 90-%-Intervalls > 0.
  - *Kontext trägt:* H2 bestanden **und** Setups in Kontextrichtung nach Kosten > 0 (untere 90-%-Grenze)
    **und** besser als der beste naive Kontext.
  - Jeweils: Abdeckung ≥ 30 % der Tage mit Ereignis; Punktschätzer bei beiden Coins und bei Long wie Short
    positiv; kein zeitliches Viertel deutlich negativ.
- **Abbruch:** H1 und H2 im Entwicklungszeitraum verfehlt → Holdout bleibt zu, keine Stufe 2; eine
  registrierte v2 erlaubt, danach Ende der Suche auf dieser Historie.
- Mehrfachtest-Verfahren: Holm für H1–H3; White's Reality Check über **alle** je gelaufenen Varianten;
  Deflated Sharpe Ratio (≥ 0,95) für die Ergebnisreihe der endgültigen Regel. Kein Verfahren korrigiert
  Versuche, die nicht protokolliert wurden (Blick auf den Chart, Vorauswahl aus der Literatur) – deshalb
  ist der Zähler wichtiger als das Verfahren und das Protokoll die einzige Zahl ohne dieses Problem.

**Holdout** (nur mit Historie ab 2025, §3.5):

| Abschnitt | Zeitraum | Zweck |
|---|---|---|
| Aufwärmzeit | 2025-01-01 … ≈ 2025-03-01 | Normalisierungen |
| Entwicklung | ≈ 2025-03-02 … 2026-06-09 (465 Tage) | Stufe 1, Einzelauswertungen, MFE/MAE, Stufe 2 |
| **Holdout** | 2026-06-10 … Tag vor Protokollstart | **einmalige** Auswertung der eingefrorenen Version |
| Vorwärts-Protokoll | ab Start | der eigentliche Beleg |

Der Lauf verweigert Daten ab dem Stichtag ohne `--unlock-holdout <spec_hash>`; jede Öffnung landet in
`holdout_access`; eine zweite Öffnung mit anderer Version verbraucht den Holdout (steht im Bericht). Wegen
seiner Größe ist das Holdout-Kriterium **kein Signifikanztest**, sondern eine Verträglichkeitsprüfung:
Punktschätzer > 0 R und > Placebo, und der Entwicklungswert liegt im 90-%-Intervall des Holdouts.

### 6.5 Vorwärts-Protokoll (nur anfügbar)

Tabelle `bias_plan` – eine Zeile je Symbol, Sitzung, Modellversion und **Zone**, plus eine Kopfzeile für
den Kontext:

| Spalte | Inhalt |
|---|---|
| `sym_id`, `session_day`, `model_version`, `zone_no` (0 = Kontext-Kopf) | Schlüssel |
| `planned_at`, `created_at`, `valid_from` | Soll-Zeitpunkt, Schreibzeit (DB-Uhr), Gültigkeitsbeginn |
| `spec_hash`, `git_commit`, `lz_params_hash`, `core_revision` | Herkunft |
| `context`, `score`, `context_features` (JSON) | Seite und Begründung |
| `zone_kind`, `level`, `zone_lo`, `zone_hi`, `confluence` | Zone |
| `side`, `with_context`, `entry`, `stop`, `target`, `targets2` (JSON), `inval_rule`, `confirm_rule` | Setup |
| `input_watermark`, `feature_hash` | Datenstand (letzte Minute, letzter OI-Slot, `data_day.version`/`state` der genutzten Tage) |
| `late` | `created_at > valid_from` → von der Auswertung ausgeschlossen, aber gezählt |
| `prev_hash`, `row_hash` | Hash-Kette: `row_hash = SHA-256(prev_hash ‖ kanonische Zeile)` |

- Schutz: der schreibenden Rolle fehlen `UPDATE`/`DELETE`; zusätzlich Trigger; täglicher Prüflauf der Kette;
  optional den Tages-Hash außerhalb verankern (z. B. Commit in ein Repo mit Remote).
- **Ereignisse und Ausgänge** stehen getrennt in `bias_event` (Berührung, Bestätigung, Ausgang, R, MFE/MAE)
  und sind jederzeit neu berechenbar; der Plan nie. Auch **Placebo-Zonen** werden vorab mitprotokolliert
  (fester Zufalls-Startwert je Tag), damit der Vergleich (ii) vorwärts genauso sauber ist.
- Ausgefallene Tage bleiben **fehlend** und werden nicht nachträglich erzeugt.
- **Auswertung nur an festen Stichtagen** (180 und 365 Ereignistage je Coin), Niveau je 2,5 %. Der laufende
  Stand ist sichtbar; „bestätigt" fällt nur an Stichtagen.
- Neue Modellversion: mindestens 90 Tage **Schatten** parallel, Statistik beginnt bei null. Eine
  Fehlerkorrektur, die das Verhalten ändert, ist eine neue Version.
- Zusätzlich je Ereignis mitprotokolliert (ohne Einfluss): B2–B4, Summen gemeldeter Liquidationen,
  Buch-Kennzahlen an der Zone, LZ1-Asymmetrie.

### 6.6 Kostenmodell

| Posten | Annahme | Status |
|---|---|---|
| Gebühren Binance USDⓈ-M, VIP 0, ohne BNB-Rabatt | Maker 0,02 %, Taker 0,05 % je Seite → Limit rein/Ziel per Limit 4 Bp; Limit rein/Markt raus (Invalidierung, Notstop, Zeit) 7 Bp; Markt rein/raus (Stufe 2) 10 Bp | **aus dem Gedächtnis der Vorarbeit, vor Nutzung gegen die Gebührenseite prüfen**; als Konfiguration, im Bericht ausgegeben |
| Slippage | 1 Bp je Marktausführung, 2 Bp am Notstop; Empfindlichkeit ×2 und ×4 | **Annahme**; ab 2026-11-30 aus `book_1m` messbar |
| Funding | je Abrechnung (00:00, 08:00, 16:00 UTC), über die die Position offen ist: `−Richtung · Satz · Nominal` | historische Sätze nach Import; prüfen, ob das Intervall durchgehend 8 h war |

Kosten in R: bei 50 Bp Abstand zum Notstop sind 10 Bp Gebühren + ≈ 3 Bp Slippage **0,26 R je Trade**, bei
100 Bp 0,13 R **[gerechnet in der Vorarbeit]**. Ein Notstop von 0,5 ATR macht die Kosten zu einem
bestimmenden Faktor; der Bericht zeigt sie je Trade in R ausdrücklich.

### 6.7 Simulation der Ereignisse

- **Datenbasis:** 1-min-Kerzen. **Mehrdeutige Minuten** (Einstieg und Notstop, oder Ziel und Notstop in
  derselben Kerze) werden über die Trades aufgelöst (aggTrades-Rohdatei des Tages; auf dem VPS nicht
  vorhanden, der Backtest läuft auf dem Mac). **Ohne Trades** (Kline-Brücke, Lückentag): konservativ
  **Notstop vor Ziel**; Anteil solcher Fälle berichten; Empfindlichkeit „alle mehrdeutigen = Notstop".
- **Limit-Einstieg/Ziel:** gefüllt nur bei **Durchhandeln** (mindestens ein Tick jenseits), Füllpreis =
  Limit. Hinweis: Limits an einer Zone füllen bevorzugt dann, wenn der Markt durchläuft; die
  Durchhandels-Regel fängt das nur teilweise ab.
- **Notstop:** Stop-Market, Füllung am ersten Handelspreis nach Auslösung, mindestens ein Tick schlechter,
  plus Slippage. **Invalidierung/Zeit-Ausstieg/Einstieg nach Bestätigung:** Markt zur Eröffnung der
  nächsten Minute, plus Slippage.
- Ergebnis in R und in Bp; kein Zinseszins. Gleichzeitige Setups (zwei Zonen, zwei Coins) sind keine
  unabhängigen Positionen: Drawdown je Coin oder mit geteiltem Risiko, und das angeben.

**Stufe 2 – Strukturziele:** nächstes Level in Setup-Richtung, naked Level, oberste LZ1-Zone – je mit
**Placebo-Ziel** in gleicher ATR-Distanz. Erst wenn echte Ziele häufiger erreicht werden als Placebos, ist
eine „Magnetwirkung" belegt. **Go Stufe 2:** H3 bestanden; Plateau in der 3 × 3-Empfindlichkeit;
DSR ≥ 0,95; positiv bei doppelter Slippage.

---

## 7. Architektur im Repo

Grundsatz wie bei `composeBars` (Importer und API rechnen mit demselben Code): Chart-Ebene, Export, Backtest
und Protokoll benutzen **dieselben reinen Funktionen** aus `packages/core`.

### 7.1 Kernmodul `packages/core/src/bias/` (neu, ohne I/O)

| Datei | Inhalt |
|---|---|
| `view.ts` | `PointInTimeView`, Datentypen, Fehlerklasse für Zeitverletzungen |
| `session.ts` | Sitzung, Gültigkeitsfenster, ATR, Normalisierungen |
| `context.ts`, `features/*.ts` | Kontextmerkmale (§4.2), Score, Seite, Begründung |
| `zones.ts` | Level aus TPO/VP/Vortagesextremen, Band, Zusammenlegen, naked zum Zeitpunkt t |
| `setup.ts` | Annäherungsseite, Einstieg, Notstop, Ziele; `DayPlan` |
| `events.ts` | Berührung, Invalidierung (§4.5), Ausgang, R, MFE/MAE; Simulation (§6.7) |
| `absorption.ts` | Bestätigungen B1–B4 – **die** gemeinsame Definition (§4.6) |
| `placebo.ts` | Placebo-Level und -Ziele |
| `label-day.ts` | Nebenkennzahl: Vorzeichen-Label und Standard-Trade (§6.3) |
| `spec.ts`, `chain.ts` | Spec-Typ, kanonische Serialisierung, `specHash`, `BIAS_CORE_REVISION`; Hash-Kette |
| `stats.ts` | Bootstrap über Tage, Block-Permutation, Holm, Reality Check, DSR (rein, mit Startwert) |

Export über `packages/core/src/index.ts` und – soweit die Web-Ebene sie braucht – `browser.ts`.

### 7.2 Umzug reiner Web-Funktionen nach core

Reiner Umzug **ohne Verhaltensänderung**, je eigener Commit, Web importiert danach aus
`@orderflow/core/browser`, Web-Tests bleiben unverändert grün:

| Heute **[Code]** | Ziel | gebraucht ab |
|---|---|---|
| `apps/web/src/lib/tpo/model.ts`: `computeTpo`, `tpoDayStart`, `tpoDayOf`, `blockOf` (+ `isProfileLadderR` aus `profile/model.ts`) | `packages/core/src/tpo/` | **BIAS-2** (TPO-Level sind Zonen des ersten Wurfs) |
| `apps/web/src/lib/profile/model.ts`: `firstTouch` | `packages/core/src/profile/` | BIAS-5 (naked zum Zeitpunkt t) |
| `apps/web/src/lib/liqzone/model.ts`: `zonesOf`, `topZones` (+ `LQZ_VALLEY`) | `packages/core/src/liqzone/zones.ts` | BIAS-5 (LZ1-Ziel), BIAS-6 (Mitprotokollieren) |
| `apps/web/src/lib/footprint-marks.ts`: `imbalanceFlags`, `stackZones`, `zoneTouch` | `packages/core/src/footprint/` | nur falls Imbalance-Zonen je genutzt werden (in v1 nicht) |
| Delta/CVD-Formeln aus `apps/web/src/lib/stats-grid.ts` (Modul importiert `lightweight-charts`) | neu in `packages/core/src/bias/` | BIAS-5 (Bestätigung) |

### 7.3 CLI, Importer, Tabellen

**Neues Workspace `apps/research/`** nach dem Importer-Muster (`node --env-file-if-exists=.env`, `parseArgs`,
Standard Probelauf, `--db` schreibt):

| Unterbefehl | Zweck |
|---|---|
| `bias-export --symbol --from --to [--out …jsonl]` | je Sitzung der Plan, je Zone die Ereigniszeile (Zustand, Ausgang, R, MFE/MAE), Placebos, Tageslabels, Datenstand (`data_day.version`, `immutable`), Revisionen |
| `bias-backtest --spec … --range dev|holdout [--unlock-holdout <hash>]` | Kennzahlen, Vergleiche, Intervalle → `result-<spec_hash>-<zeit>.json`; schreibt `bias_trial` |
| `bias-plan --db` | schreibt den Tagesplan ins Protokoll; systemd-Timer auf dem VPS kurz nach 00:00 UTC |
| `bias-events`, `bias-verify-chain` | Ereignisse nachtragen; Hash-Kette und Wiedergabe-Gleichheit prüfen |

**Importer** (`apps/importer/src/main.ts`, neue Unterbefehle neben `import`/`download`/`oi`):

- `importer funding` – nach dem Muster `importer oi`; Parser `packages/core/src/funding/`. Quelle:
  Monatsarchive `fundingRate` von Binance Vision und REST `/fapi/v1/fundingRate` **[Annahme, vor Bau
  prüfen]**; Fortschreibung im `book-recorder` neben `oi/`.
- `importer klines` – Kline-Brücke (§3.4): nur `kline_1m` + Manifest, **kein** `data_day`, kein Footprint.
  Zu prüfen: dass `kline_1m`-Zeilen ohne `data_day` nirgends als Chartdaten oder Qualitätsaussage
  erscheinen (ungeprüfte Tage nie als geprüft zeigen).

**Migrationen** (Nummern beim Bau vergeben; heute ist 0020 die letzte):

| Tabelle | Inhalt |
|---|---|
| `funding_rate` (+ Manifest) | `sym_id`, Abrechnungszeit, Satz, `src`, `inserted_at` |
| `bias_trial`, `holdout_access` | Versuchszähler, Holdout-Öffnungen |
| `bias_plan` | Vorwärts-Protokoll (§6.5), Trigger gegen UPDATE/DELETE |
| `bias_event` | Ereignisse und Ausgänge je Zone |
| `bias_level_day` (optional, später) | **Tagesmerkmale**: Level (TPO/VP), ATR, Kontextmerkmale je Sitzung; Schlüssel inkl. `BIAS_CORE_REVISION` und `data_day.version` – **Cache, nicht Wahrheit**; erst wenn die Berechnung zu teuer wird |

Rollen: neue Rolle `of_bias` (SELECT auf die Quelltabellen, INSERT auf die Bias-Tabellen), `of_api`
bekommt SELECT auf die Bias-Tabellen. Keine Hypertables nötig (wenige Zeilen je Tag).

### 7.4 API

`apps/api/src/routes/bias.ts` (`registerBiasRoutes` in `app.ts`), Vertrag in `docs/BIAS-API.md`:

- `GET /api/v1/bias?sym&from&to` – Tagespläne (Kontext, Zonen, Setups) mit Ereignissen, Modellversion und
  Nachweisstatus. Liest nur `bias_plan`/`bias_event`; rechnet nichts neu. Muster wie die Profil-Route:
  `guardedRead`, `serveVersioned`, ETag.
- `GET /api/v1/bias/report` – Kopfzahlen und Verweise auf die Ergebnisdateien (Entwicklung, Holdout,
  Protokoll getrennt).

Pläne für Tage **vor** Protokollstart liefert die Route getrennt und als „Backtest, nachträglich
gerechnet" gekennzeichnet – nie gemischt mit echten Plänen.

### 7.5 Web

- **Ebene „Plan":** `apps/web/src/lib/bias/model.ts` (rein, getestet) + `layer.ts` (Primitive), registriert
  in `controller.ts` wie die anderen Ebenen.
  - **Zone als Band** über die Sitzung (halbtransparent; Setups in Kontextrichtung kräftiger, andere blass).
  - **Linien für Einstieg / Stop / Ziel** nach dem Muster `profile/layer.ts` `line()` (`fillRect` in
    Bitmap-Koordinaten): **gestrichelt, solange unberührt; durchgezogen ab Berührung**; Marke am Ausgang
    (Ziel / invalidiert / Notstop / Zeit); Marke an der Bestätigung.
  - Etikett an der Zone: Art des Levels, Richtung, Invalidierungsregel in Worten („2 × 30-min-Schluss über
    103,4").
  - Eigener URL-Namensraum (`bs…`), abschaltbar, Standard aus. Keine Nutzerzeichnung.
- **Legende** (nicht ausblendbar): Kontext mit Begründung als kurze Liste (Trend, Funding, OI × Preis, Lage
  zum Vortageswert – je mit Wert), Modellversion, „UTC-Sitzung", und der **Nachweisstatus** getrennt für
  Level, Kontext und Bestätigung: „nicht geprüft" / „kein belegter Vorteil" / „Tendenz, nicht belegt" /
  „im Protokoll bestätigt" – mit Vorwärts-Stand („seit Start: n Ereignisse an x Tagen, mittleres R …,
  Intervall …"). Nie nur die Backtest-Zahl.
- **Berichtsseite** als eigene Ansicht wie TPO (`view=bias`): liest Ergebnisdateien/Tabellen, rechnet
  nichts. Drei getrennte Abschnitte **Entwicklung / Holdout / Vorwärts-Protokoll**. Kopfzeile:
  Modellversion · Versuch k von N · Ereignisse n an d Tagen (Abdeckung) · mittleres R [Intervall] · echte
  gegen Placebo-Level · mit gegen gegen Kontext · Urteil je Hypothese. Diagramme: kumuliertes R mit
  Placebo-Fächer, Ausgänge je Zonentyp, mit/gegen/neutral als Punkt-mit-Intervall, MFE/MAE,
  Empfindlichkeiten, Datenqualität (ausgeschlossene/verspätete/fehlende Tage, Abweichungsquote).
- **Feste Warnhinweise:** „Bei n Ereignissen an d Tagen ist ein Vorteil erst ab etwa X R erkennbar"
  (dynamisch, §3.2); „Versuch k"; „BTC und ETH sind keine zwei Bestätigungen"; „Für Market-Profile-Level
  gibt es keine begutachtete Evidenz"; „Slippage ist eine Annahme"; „LZ1 ist ein Modell, keine
  Börsendaten"; „Keine Anlageberatung".

### 7.6 Verträglichkeit alt/neu

Wie in den bisherigen Etappen (KONZEPT §13.11):

- **Alter Client, neuer Server:** unverändert; neue Routen und Tabellen stören nichts.
- **Neuer Client, alter Server:** die Ebene fragt nur, wenn `/symbols` die Fähigkeit `bias` meldet; sonst
  ist der Schalter nicht sichtbar.
- Migrationen nur additiv, mit `down`; Reihenfolge Migration → API → Web.
- Die Umzüge nach core ändern keine Ausgabe (Tests vorher/nachher gleich).
- Laufende Dienste und bestehende Tabellen bleiben unberührt; `bias-plan` ist ein eigener Prozess mit
  eigener Rolle.

---

## 8. Etappenplan

Aufwand in Personentagen (PT), eine Person mit KI-Unterstützung, **grobe Schätzung dieses Konzepts** (nur
P7 stammt aus KONZEPT §8). Nach jeder Etappe unabhängiges Review durch einen separaten Agenten, Commit je
Schritt.

### 8.1 Etappen

| Etappe | Inhalt | Go-Kriterium | Bei No-go | PT |
|---|---|---|---|---|
| **BIAS-0 Entscheidungen + Registrierung** | E1–E10 entscheiden; `PREREG-v1.md`, `bias-spec-v1.json`; Datenumfang **in der DB verifizieren** (Tage je Coin, Lücken, `oi_5m`-Abdeckung) | Spec committet, bevor irgendeine Kennzahl gerechnet wurde | – | 1–2 |
| **BIAS-1a Daten klein: Kline-Brücke + Funding** | `importer klines` 2025-01-01…2026-06-09, `importer funding` + Fortschreibung, Migrationen | Manifest/Checksums ok; Klines in Regime B = `bar_1m` innerhalb gemessener Toleranz; Funding lückenlos, Intervall geprüft | defekte Tage ausschließen und ausweisen | 2–3 |
| **BIAS-1b Daten groß: P7** | Historien-Reparatur laut KONZEPT §4.11/§8 | wie dort (`data_from` = 2025-01-01) | nicht reparierbare Tage bleiben `unverified` und für VP-Level ausgeschlossen | 6–10 |
| **BIAS-2 Kern, Zonen, Ereignisse, Export** | `core/bias`, Umzug `computeTpo`, `PointInTimeView`, Verfälschungstest, Zonen + Ereignis-Auswertung, Placebo-Verfahren, `bias-export`. **Noch keine Bewertung von Kontext oder Level.** | Verfälschungstest grün; Leck-Köder scheitert; Irrfahrt ≈ 0 R, echte = Placebo; **gemessen und berichtet:** Ereignisse je Tag und Zonentyp, Anteil „nicht erreicht", Anteile der Ausgänge über *alle* Ereignisse (ohne Kontext-Aufteilung), σ_R, ρ der Coins, Kosten in R; Power-Tabelle §3.3 mit echten Zahlen | Fehler beheben. Weniger als ≈ 150 Ereignistage im Entwicklungszeitraum → Erfolgskriterium nicht anwendbar, weiter nur mit Protokoll | 6–9 |
| **BIAS-3 Stufe 1: Zonen-Reaktion** | H1 (echte gegen Placebo-Level) und H2 (mit gegen gegen Kontext) auf dem Entwicklungszeitraum; Einzelauswertungen explorativ | Erfolgskriterien §6.4. Ein unplausibel gutes Ergebnis → Leck suchen, nicht feiern | eine registrierte v2; scheitert sie: Holdout bleibt zu → §8.4 | 2–3 |
| **BIAS-4 Holdout** | eingefrorene Version, einmalig | Verträglichkeitsprüfung §6.4 | kein weiteres Anpassen auf dieser Historie → §8.4 | 0,5–1 |
| **BIAS-5 Stufe 2: Bestätigung + Strukturziele** | `absorption.ts` (B1; B2–B4 explorativ), Umzug `firstTouch`/`zonesOf`, Strukturziele mit Placebo; nach P7 zusätzlich VP-Level und Konfluenz als eigene Registrierung | Go Stufe 2 (§6.7) | Plan ohne Bestätigungs- und Zielaussage (Zone + Invalidierung bleiben) | 5–7 |
| **BIAS-6 Vorwärts-Protokoll + Chart-Ebene** | (a) `bias_plan`/`bias_event`, Timer, Hash-Kette, Wiedergabe-Gleichheit; (b) API, Ebene, Legende, Berichtsseite | (a) < 2 % fehlend/verspätet, Kette geprüft; (b) Anzeige = Protokoll, Status korrekt, alt/neu verträglich | Betriebsfehler beheben; fehlende Tage bleiben fehlend | (a) 2–3, (b) 5–7 |
| **BIAS-7 Stichtage** | Auswertung nach 180 und 365 Ereignistagen | registriertes Kriterium | Anzeige zurückstufen (§8.4) | je 0,5–1 |

Summe ohne P7 ≈ 25–37 PT.

### 8.2 Abhängigkeiten und Parallelität

```
BIAS-0 ──► BIAS-2 ──► BIAS-6a (Protokoll) ───────────────────────────────► BIAS-7
   │          │  └──► BIAS-3 ──► BIAS-4 ──► BIAS-5 ──► BIAS-6b (volle Anzeige)
   ├──► BIAS-1a ──────┘ (vor BIAS-3)            ▲
   └──► BIAS-1b (P7) ───────────────────────────┘ (für VP-Level, zonengenaue Absorption)
```

- **Das Protokoll (BIAS-6a) startet so früh wie möglich – direkt nach BIAS-2 und dem Funding-Import, vor
  dem ersten Backtest-Ergebnis.** Weil die Regel a priori feststeht, ist das der sauberste Fall: ein Plan,
  der geschrieben wurde, bevor irgendjemand eine Kennzahl kannte. Jede Woche zählt; das Protokoll kostet
  wenig. Im Protokoll stehen ab dem ersten Tag auch VP-Level (seit 2026-06-10 vorhanden) und
  Buch-Kennzahlen – als mitlaufende, noch nicht gewertete Spalten.
- BIAS-1a und BIAS-2 laufen parallel (BIAS-2 wird an Regime-B-Daten entwickelt; bewertet wird nichts außer
  den kontextfreien Zählungen).
- P7 kann jederzeit parallel laufen. BIAS-3/4 hängen **nicht** an P7 (erster Wurf: TPO-Level und
  Vortagesextreme aus Minuten-OHLC). An P7 hängen VP-Level, Konfluenz TPO + VP und B2/B3.
- Die **Anzeige** im Chart ist vom Protokoll getrennt und folgt dem Urteil (E6).

### 8.3 Was ohne BIAS-1a/1b geht

Nur BIAS-0, BIAS-2 (Infrastruktur, Zählungen) und BIAS-6a (Protokoll). BIAS-3/4 werden **nicht** auf
175 Tagen gerechnet: das Ergebnis wäre nicht belastbar, würde aber den einzigen sauberen Zeitraum
verbrauchen, der später als Holdout dient.

### 8.4 Was angezeigt wird – je nach Urteil

Die Ergebnisse sind modular; „kein Vorteil nachweisbar" ist nach §3.3 für jeden Teil der wahrscheinlichste
Ausgang, auch wenn ein kleiner echter Vorteil existiert.

| Level tragen (H1) | Kontext trägt (H2) | Anzeige |
|---|---|---|
| ja | ja | voller Plan: Kontext, Zonen, Setups in Kontextrichtung hervorgehoben; Status „Tendenz, nicht belegt" bis zum ersten Stichtag |
| ja | nein | Zonen mit Setups nach Annäherungsseite, **ohne** bevorzugte Seite; Kontext nur als Beschreibung |
| nein | ja | Kontext als Beschreibung mit Hinweis; Zonen als **Orientierung** ohne Einstieg/Stop/Ziel |
| nein | nein | **„Marktkontext"**: die deterministisch richtigen Sachverhalte (Funding-Stand, OI-Veränderung, Trend, Lage zum Vortageswert, Level als Linien) – kein Setup, keine Richtung, fester Text „Im Backtest über n Ereignisse kein belegbarer Vorteil gegenüber Placebo-Leveln (mittleres R …, Intervall …)" |

In allen Fällen läuft das Protokoll weiter und wird sichtbar mitgezählt. **Nicht tun:** auf derselben
Historie mit neuen Zonen, Bestätigungen oder Invalidierungen weitersuchen, bis etwas „funktioniert". Neue
Ideen gehen als neue Version in den Schattenbetrieb des Protokolls. In ein bis zwei Jahren entsteht mit
Orderbuch und gemeldeten Liquidationen eine neue, unverbrauchte Datenbasis für eine zweite Registrierung.

---

## 9. Offene Entscheidungen für den Nutzer

| # | Entscheidung | Empfehlung | Begründung in einem Satz |
|---|---|---|---|
| **E1** | Wertungseinheit und Erfolgsdefinition | **Ereignis = Erstberührung einer Zone je Sitzung; Erfolg = mittleres R je Ereignis nach Kosten, gewertet nur in den Vergleichen echt/Placebo (H1) und mit/gegen Kontext (H2)**; Tagesprognose nur als Nebenkennzahl | Das misst, was der Plan behauptet, und trennt, ob Level oder Kontext tragen – eine Trefferquote wäre wegen der Invalidierung nicht gegen 50 % lesbar |
| **E2** | Zonen im ersten Wurf | **TPO-VAH, TPO-VAL, Vortageshoch, Vortagestief** (TPO-POC als Ziel); Volumenprofil-Level, Konfluenz und naked Level nach P7 bzw. in Stufe 2; LZ1 nur als Zielmarke | Nur diese sind aus Minuten-OHLC über ≈ 700 Tage rechenbar, und jeder weitere Zonentyp teilt die knappe Stichprobe |
| **E3** | Invalidierung („Akzeptanz auf Zeitrahmen X") | **zwei geschlossene 30-min-Kerzen jenseits der Zone** (Band ±0,10 ATR), dazu Notstop; 15 min/2 und 30 min/1 als registrierte Empfindlichkeit | Gängige Akzeptanz-Definition, nur OHLC nötig, im Chart sofort nachvollziehbar, ein einziges Wertepaar |
| **E4** | Bestätigung in Stufe 1 oder 2 | **Stufe 2**; eine Definition (B1 Kerzen-Absorption), buch-gestützte Absorption nur vorwärts mitprotokolliert | Erst muss feststehen, ob an den Zonen überhaupt etwas passiert; die Bestätigung kostet Fälle und hat einen Auswahl-Effekt |
| **E5** | P7 vorziehen? | **Kline-Brücke + Funding sofort (BIAS-1a); P7 parallel einplanen, spätestens vor den Volumenprofil-Leveln in BIAS-5** | Der erste Wurf braucht nur Minuten-OHLC, OI und Funding – ≈ 700 Tage für 2–3 PT; P7 wird für „VAL laut Volumenprofil" und zonengenaue Absorption zwingend |
| **E6** | Anzeige vor dem Nachweis | **Ja, als unverbindlicher „Plan/Kontext": Kontext mit Begründung und Zonen als Bänder mit Status „nicht geprüft", Standard aus; Einstieg/Stop/Ziel-Linien erst nach bestandenem BIAS-4** | Level und Sachverhalte sind richtig und nützlich; eingezeichnete Stops und Ziele ohne Beleg wären ein Versprechen |
| **E7** | Sitzungsdefinition | **UTC-Tag fest (`offsetH = 0`)** für Backtest und Protokoll; Chart-Offset bleibt frei | Die Sitzung ist der wirksamste versteckte Freiheitsgrad; UTC ist Projektstandard |
| **E8** | Notstop/Ziel des Referenz-Setups | **Notstop 0,5 × ATR(14) hinter dem Level, neutrales Ziel 0,5 × ATR davor**; Strukturziele erst in Stufe 2 mit Placebo | Gleich weite Abstände verhindern, dass die Geometrie einen Vorteil vortäuscht; der Preis sind hohe Kosten in R |
| **E9** | Kontextregel v1 und Funding-Vorzeichen | **Score nur aus Trend (+) und Funding-Extrem; Funding als Contrarian (negatives Extrem = eher bullish) – oder, wenn der Nutzer die Lesart seines Beispiels will, K7 mit offenem Vorzeichen nur explorativ**; neutrale Mitte 50 % | Ein Vorzeichen nachträglich „passend" zu wählen ist Anpassung; belegt ist nur, dass Funding dem Trend folgt |
| **E10** | Start des Vorwärts-Protokolls; T1-Update | **Protokoll sofort nach BIAS-2 + Funding, vor jedem Backtest-Ergebnis; Kontext-Update nach der IB als registrierte Zweitvariante, nicht in v1** | Ein früh protokollierter Plan ist später der wertvollste Datenpunkt; das T1-Update verdoppelt sonst die Hypothesen |

---

## 10. Ehrliche Erwartung

- **Realistische Effektgröße:** Der am besten dokumentierte Intraday-Richtungseffekt hat ein prädiktives
  R² von ≈ 1,6 % (Gao et al., S&P-500-ETF) – in dieser Literatur ein *großer* Effekt, umgerechnet
  ≈ 53–54 % Trefferquote (unter Normalverteilungsannahme). Ein Verbund weniger, teils redundanter
  Merkmale liegt realistisch bei **53–55 %**, das sind bei symmetrischem Ergebnis 0,06–0,10 R brutto je
  Ereignis – nicht 60–70 %. Praktiker-Quoten von 70–80 % beziehen sich auf Ereignisse mit hoher Basisrate
  oder halten der Nachrechnung nicht stand.
- **Für Level** gibt es keinen belegten Effekt, an dem man sich orientieren könnte. Die ehrliche
  Ausgangsvermutung ist „nicht besser als Placebo".
- **Kosten** liegen in derselben Größenordnung wie ein realistischer Bruttovorteil (§6.6).
- **Wahrscheinlichstes Ergebnis:** „mit Zufall vereinbar" – für Level, Kontext und Bestätigung je für sich.
  Nach §3.3 ist bei ≈ 320 effektiven Fällen erst ein mittleres R von ≈ 0,16 nachweisbar, eine Differenz
  zweier Gruppen erst ab ≈ 0,3 R. Ein *nachgewiesener* großer Vorteil wäre eher überschätzt oder ein Leck.
- **Was man trotzdem bekommt:** einen täglichen Plan mit sauber definierten Zonen, Invalidierungen und
  Kontext-Begründung; eine Prüf-Infrastruktur (Zeitschnitt, Verfälschungstest, Placebo, Versuchszähler);
  ein Protokoll, das mit jedem Tag wertvoller wird; und Klarheit darüber, welche der verbreiteten
  Kriterien hier nichts tragen.
- **Grenzen:** 1–2 Jahre decken wenige Marktphasen ab; BTC und ETH sind fast eine Stichprobe; Ereignisse
  eines Tages hängen zusammen; die Bausteine stammen aus Literatur und Praxis über genau diese Märkte und
  sind vorselektiert; der Nutzer kennt den Holdout-Zeitraum aus dem Chart; Slippage und Limit-Füllungen
  sind Annahmen; LZ1 ist ein Modell.
- **Das Feature ist ein Analysewerkzeug und keine Anlageempfehlung.** Ergebnisse der Vergangenheit sagen
  nichts Sicheres über die Zukunft. Die Software handelt nicht und gibt keine Handlungsanweisung.

---

## 11. Was für dieses Konzept nicht verifiziert wurde

- **Datenumfang in der DB** (Beginn 2026-06-10, Tage je Coin, Lücken, OI-Abdeckung): nur aus der Doku.
  Erste Aufgabe in BIAS-0.
- **Kline-Rohdateien** 2025-01-01…2026-06-09 vollständig auf dem Mac: laut Doku; nicht nachgesehen.
- **Ereignisraten:** wie oft Zonen je Sitzung erreicht werden, Anteile der Ausgänge, Streuung von R,
  Füllquote, Anteil mehrdeutiger Minuten, Häufigkeit der Bestätigung – alles ungemessen (BIAS-2). Die
  Szenarien in §3.3 sind Annahmen.
- **Binance-Angaben:** Funding-Archiv/-Endpunkt, Gebührensätze, 8-h-Abrechnungsintervall im ganzen Zeitraum.
- **Zeitbezug der Ratio-Spalten** in `oi_5m` (laut Inventar offen).
- **Korrelation der Ergebnisse** BTC/ETH; **Abweichung `kline_1m` gegen `bar_1m`** für OHLC und Taker-Saldo.
- **LZ1 auf Kline-Minuten** (statt `bar_1m`) vor 2026-06-10: nicht geprüft.
- **Geplante Etappe „Absorptions-Marker":** im Repo nicht beschrieben (nur „Absorptionszonen – nice" in
  KONZEPT §6.1); der Bezug in §4.6 ist deshalb allgemein gehalten.
- **Literatur:** siehe Kennzeichnung in §12. Volltexte von Shen et al. und Wen et al. wurden in der
  Vorarbeit nur über Abstract/Repositoriumseintrag geprüft.
- **Aufwandsschätzungen** in §8 sind grob und nicht aus Messungen abgeleitet.
- Im Code stichprobenartig bestätigt: `oi_5m`/`oi_day` (0020), `kline_1m` mit `taker_buy` und `bar_1m` mit
  `d_from_low/d_from_high` (0004), kein „funding" im Repo, `value-area.ts` in core,
  `computeTpo` (nimmt Bars mit OHLC, Blocklänge, IB, VA-Prozent, Zeilenbreite)/`firstTouch`/`zonesOf`/
  `imbalanceFlags` in `apps/web`, `stats-grid.ts` importiert `lightweight-charts`, Routenmuster in
  `apps/api/src/app.ts`, Rollenmuster (0018), keine `no-restricted-imports`-Regel, keine CLI
  `liqzone-validate`.

---

## 12. Quellen

Aus den Vorarbeiten übernommen. **(ungeprüft)** = dort aus dem Gedächtnis zitiert, nicht nachgeschlagen.
Die gesamte Quellenliste der Methodik-Vorarbeit wurde laut ihrem eigenen Hinweis nicht online nachgeprüft.

**Merkmale und Mikrostruktur (in der Vorarbeit über die genannte Adresse eingesehen)**

- Shen, Urquhart, Wang (2022): Bitcoin intraday time-series momentum. Financial Review 57(2). https://centaur.reading.ac.uk/100181
- Gao, Han, Li, Zhou (2018): Market intraday momentum, JFE – nur über die Zusammenfassung von Alpha Architect (2014): https://alphaarchitect.com/2014/08/attention-prop-traders-the-first-half-hour-of-trading-predicts-the-last-half-hour/
- Wen, Bouri, Xu, Zhao (2022): Intraday return predictability in the cryptocurrency markets. NAJEF 62, 101733. https://ideas.repec.org/a/eee/ecofin/v62y2022ics1062940822000833.html
- Liu, Tsyvinski: Risks and Returns of Cryptocurrency. NBER WP 24877 / RFS 2021. https://nber.org/papers/w24877
- Cont, Kukanov, Stoikov (2014): The Price Impact of Order Book Events. https://arxiv.org/abs/1011.6402
- Koutmos, Wei (2023): Order-Imbalance und Bitcoin-Crashs. https://link.springer.com/article/10.1007/s11156-023-01148-1
- He, Manela, Ross, von Wachter: Fundamentals of Perpetual Futures. https://arxiv.org/pdf/2212.06888
- Hong, Yogo (2012): What does futures market interest tell us …, JFE 105(3). https://www.nber.org/papers/W16712
- Giagkiozis, Said (2023): Reconciling Open Interest with Traded Volume in Perpetual Swaps. https://arxiv.org/pdf/2310.14973
- Aleti, Mizrach (2021): Periodicity in Cryptocurrency Volatility and Liquidity. https://arxiv.org/pdf/2109.12142
- Garcia Seuma (2026): Preprint zu Liquidationskaskaden, arXiv 2607.27070 (nicht begutachtet). https://arxiv.org/abs/2607.27070
- Explainable Patterns in Cryptocurrency Microstructure (2026), arXiv 2602.00776 (Preprint). https://arxiv.org/html/2602.00776
- Harvey, Liu, Zhu (2016): … and the Cross-Section of Expected Returns. https://nber.org/papers/w20592
- Bailey, López de Prado (2014): The Deflated Sharpe Ratio. https://papers.ssrn.com/abstract=2460551
- Bailey, Borwein, López de Prado, Zhu: The Probability of Backtest Overfitting. https://papers.ssrn.com/abstract=2326253

**Praktiker / Anbieter (nicht begutachtet)**

- Tradeify: Market Profile (80-%-Regel, IB, POC-Revisit auf ES/NQ, Stundenbalken). https://tradeify.co/education/market-profile
- NexusFi: 80 Percent Rule. https://nexusfi.com/a/concepts/80-percent-rule
- QuantInsti: Opening Range Breakout. https://www.quantinsti.com/articles/opening-range-breakout-strategy/
- Arbeitspapier „Order Flow Imbalance BTC" (Negativbefund, 3 Tage). https://vankyle00.github.io/trading-models/docs/models/03-order-flow-imbalance-btc.html
- The Block (2024): K33 zu negativem Funding (sieben Episoden). https://www.theblock.co/post/315831/perp-signal-bitcoin-bottom-bullish-year-end-k33

**Ungeprüft (aus dem Gedächtnis der Vorarbeiten)**

- López de Prado (2018): Advances in Financial Machine Learning, Kap. 3 (Triple Barrier), 7 (Purged k-fold). (ungeprüft)
- White (2000): A Reality Check for Data Snooping, Econometrica 68(5); Hansen (2005): SPA-Test, JBES 23(4). (ungeprüft)
- Politis, Romano (1994): The Stationary Bootstrap, JASA 89. (ungeprüft)
- Brown, Cai, DasGupta (2001): Interval Estimation for a Binomial Proportion; Wilson (1927). (ungeprüft)
- Pesaran, Timmermann (1992): A Simple Nonparametric Test of Predictive Performance. (ungeprüft)
- Holm (1979); Benjamini, Hochberg (1995); Romano, Wolf (2005); Brier (1950). (ungeprüft)
- Moskowitz, Ooi, Pedersen (2012): Time series momentum. (ungeprüft)
- Dawes (1979): The robust beauty of improper linear models; DeMiguel, Garlappi, Uppal (2009): 1/N. (ungeprüft)
- Dalton: Mind over Markets; Markets in Profile. Steidlmayer/CBOT. Crabel (1990). Engle (1982), Bollerslev (1986). (ungeprüft)
- Binance: Gebührenübersicht USDⓈ-M Futures, https://www.binance.com/en/fee/futureFee – Sätze (ungeprüft).

Vorarbeiten zu diesem Konzept (nicht im Repo): Code-/Dateninventar, Merkmalsbewertung, Backtest-Methodik,
alle Stand 2026-12-02.
