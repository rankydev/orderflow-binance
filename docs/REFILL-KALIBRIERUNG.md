# Refill R2 – Kalibrierung: vorab festgelegte Auswertung (Präregistrierung)

Festgelegt am 2026-12-07, **bevor irgendein Ergebnis der Zielgröße vorlag**. Fassung `r2-prereg-1`
(`CALIB_VERSION` in `packages/core/src/refill/calib.ts`; alle Zahlen dieses Dokuments stehen dort als Konstanten).
Werkzeug: `node apps/refill/src/main.ts calib …` (§12). Nach dem ersten Lauf der Phase `tune` wird diese Datei
inhaltlich nicht mehr geändert; Nachträge stehen unten als datierte Abweichungen mit Begründung. Eine inhaltliche
Änderung an Ereignis, Zielgröße, Kontrollen, Raster oder Regeln ist eine **neue Fassung** (`r2-prereg-2` …) mit
neuen, noch nicht angesehenen Prüftagen.

Begriffe wie in `docs/KONZEPT-REFILL.md`: „Refill" bzw. „nachgeladen", nie „Iceberg" oder „versteckte Order". Alle
Buchwerte sind Schätzungen aus dem sichtbaren Buch (L2, 100-ms-Takt); der Nachschub N ist eine Untergrenze.

## 0. Worum es geht (in Kürze)

Im Chart zeigt die Refill-Ebene Stellen, an denen gehandelt wurde und das sichtbare Buch danach wieder auffüllte.
Die heutigen Schwellen sind vorläufig und von Hand gesetzt. Diese Auswertung soll klären, **ob es eine
Einstellung gibt, bei der der Preis an Refill-Stellen messbar öfter hält als an vergleichbaren Stellen ohne
Refill** – und wenn ja, welche. Gedacht ist das als Hinweis auf verteidigte Stellen für Umkehr-Einstiege an Levels,
Zeithorizont Minuten bis etwa eine Stunde.

Damit wir uns nicht selbst täuschen, wird **alles vorher festgelegt**: was ein Ereignis ist, was „hält" heißt,
womit verglichen wird, welche wenigen Einstellungen probiert werden, an welchen Tagen eingestellt und an welchen
geprüft wird, und ab wann ein Unterschied „klar" ist. „Kein Standard ableitbar" ist ein zulässiges, gleichwertiges
Ergebnis. Die manuellen Regler im Chart bleiben in jedem Fall vollständig erhalten; ein kalibriertes Ergebnis
käme nur als zusätzlicher, wählbarer Modus dazu.

## 1. Frage

Hält der Preis nach einem Refill-Ereignis (§2) innerhalb von 15 Minuten öfter, als er durchbricht – **und zwar
klar öfter als** (A) nach gleich großem Handel an einer sichtbaren Wand ohne Nachschub und (B) nach zufälligen
Berührungen derselben Preisstufe am selben Tag ohne Refill-Ereignis?

## 2. Ereignis: Episoden fest zusammenfassen

Grundlage sind die gespeicherten Episoden (`refill_episode`, Regelversion 1, nur Nachrechnung `src = 1`, ohne die
Stichprobe unter F). Eine Episode ist ein Angriff auf **eine** Preisstufe (KONZEPT-REFILL §2). Weil der Markt eine
Stufe selten nur auf einem Tick verteidigt, werden Episoden **fest und unabhängig vom Zoom** zu Ereignissen
zusammengefasst:

| Regel | Wert |
|---|---|
| gleiche Seite | Bid-Stufe (Verkäufer greifen an, Käufer laden nach) bzw. Ask-Stufe |
| Pause | eine Episode schließt sich an, wenn ihr Beginn höchstens **30 s** nach dem spätesten Ende des Ereignisses liegt |
| Breite | höchste minus tiefste Stufe des Ereignisses höchstens **2 Bp** des Preises (BTC bei 90 000 USDT: 18 USDT) |
| Höchstdauer | erste bis letzte Episode höchstens **10 min**; danach beginnt ein neues Ereignis |
| mehrere passende | das Ereignis mit dem spätesten Ende, dann die kleinste Entfernung zur Kernstufe, dann die tiefere Kernstufe |

Werte eines Ereignisses:

- **Kernstufe** P = Stufe der Episode mit dem größten G (bei Gleichstand die frühere). Halt und Durchbruch werden
  daran gemessen.
- **Rand** = äußerste Stufe in Durchbruchsrichtung (Bid-Ereignis: tiefste, Ask-Ereignis: höchste Stufe).
- **G** = Σ G der Episoden (gehandelt), **Größe** = Σ G · P in USDT.
- **N** = Σ max(0, G − (V0 − V1)) je Episode (nachgeladen, Untergrenze; V1 = sichtbar 1 s nach dem Ende).
- **V0** = Summe über die verschiedenen Stufen: sichtbar vor der **ersten** Episode an dieser Stufe.
- **ungültig**, wenn auch nur eine Episode ein Ausschluss-Kennzeichen trägt (Lücke Buch/Trades/Detektor, Stufe
  außerhalb des bekannten Bereichs, kein Buch, Datenende) oder V0/V1 fehlen. Ungültige Ereignisse werden nie
  ausgewertet, aber gezählt.
- **Erkennung** = spätestes Ende + 30 s. Erst dann steht fest, dass sich nichts mehr anschließt; **ab hier wird
  gemessen**. (Würde man früher messen, wüsste man schon, dass der Preis in den 30 s nicht zurückkam – das wäre ein
  Blick in die Zukunft.)

**Tagesgrenzen.** Ein Ereignis gehört zum UTC-Tag seiner ersten Episode. Gebildet wird über den ganzen Vortag und die
ersten 15 min des Folgetags, damit nichts an Mitternacht zerschnitten wird. Fehlt die Datei des Vortags, werden
Ereignisse mit Beginn in den ersten 30 s des Tags ausgeschlossen; fehlt die des Folgetags, solche, deren Erkennung
nach Mitternacht läge. Beide werden gezählt („Tagesgrenze").

## 3. Zielgröße: Was kommt zuerst – Halt oder Durchbruch?

Ab der ersten vollen Sekunde nach der Erkennung wird im Sekundenverlauf (Hoch/Tief je Sekunde aus den aggTrades der
Binance-Vision-Tagesdateien) geprüft, was zuerst eintritt:

- **Halt**: der Preis entfernt sich um mindestens **d** von der Kernstufe in Halte-Richtung (Bid-Stufe: Hoch ≥ P + d;
  Ask-Stufe: Tief ≤ P − d).
- **Durchbruch**: der Preis geht um mindestens **d** über die Kernstufe hinaus (Bid: Tief ≤ P − d; Ask: Hoch ≥ P + d).
- **gleichzeitig**: beides in derselben Sekunde – zählt **halb** als Halt.
- **offen**: keines von beiden im Horizont – zählt nicht zur Quote, wird berichtet.
- **ohne vollen Horizont**: Daten enden vorher oder eine Tagesdatei fehlt im Fenster – ausgeschlossen, gezählt.

**Betrag d relativ zur Schwankung.** ATR = mittlere Spanne (Hoch − Tief) der 1-min-Bars der **60 min vor dem
Ereignis** (nur Minuten mit Handel; mindestens 30 solche Minuten und die ganze Stunde mit Daten, sonst „ohne
Kontext", ausgeschlossen und gezählt). **d(H) = 0,5 · ATR · √(H in Minuten)**, mindestens 2 Ticks:

| Horizont H | d | Rolle |
|---|---|---|
| 5 min | 1,12 · ATR | Nebenwert |
| **15 min** | **1,94 · ATR** | **Hauptwert der Entscheidung** |
| 60 min | 3,87 · ATR | Nebenwert |

**Haltquote** = (Halt + ½ · gleichzeitig) / (Halt + Durchbruch + gleichzeitig). 50 % hieße „wie ein Münzwurf".

## 4. Kandidatenraster: 24 Zellen, vorab fest

Ein gültiges Ereignis mit Kontext ist in einer Zelle ein **Refill-Ereignis**, wenn alle vier Bedingungen gelten:

| Bedingung | Bedeutung | Werte |
|---|---|---|
| Größe | Größe ≥ s · Volumen (USDT, beide Seiten) der Stunde vor dem Ereignis | s ∈ {0,1 %; 0,2 %; 0,4 %} |
| Mindest-V0 | V0 ≥ v · G (vorher sichtbare Wand, kein Staub) | v ∈ {10 %; 30 %} |
| Nachschub | N > 0 und N ≥ k · V0 | k ∈ {1; 2} |
| Preis hält bis zur Erkennung | vom ersten Trade bis zur Erkennung höchstens x · ATR über den Rand hinaus gehandelt | x ∈ {0,25; 0,5} |

3 · 2 · 2 · 2 = **24 Zellen** (Kennung z. B. `s0.002-v0.3-k1-x0.25`). Mehr wird nicht probiert. Größe relativ zum
laufenden Volumen statt fester USDT-Schwelle, damit ruhige und bewegte Tage vergleichbar sind; „Preis hält" relativ
zur ATR statt fester 2 Bp.

**Woher die Werte des Rasters kommen (offen gelegt).** Die Größen-Stufen wurden zweimal verschoben, und zwar nur
anhand der **Anzahl** Ereignisse je Zelle im Blindlauf auf 3.12./6.12. (keine Zielgröße berechnet): zuerst
{0,01 %; 0,03 %; 0,1 %} (zu viele Marker, mehrere tausend je Symbol-Tag), dann {0,1 %; 0,3 %; 1 %} (oberste Stufe
fast leer), jetzt {0,1 %; 0,2 %; 0,4 %}; Mindest-V0 von {10 %; 50 %} auf {10 %; 30 %} (50 % mit k = 2 fast leer).
Das ist Kalibrierung auf Eingangsgrößen (KONZEPT-REFILL §9) und vor jeder Ergebnisrechnung geschehen.

## 5. Kontrollen

**Kontrolle A – gleich viel Handel, kaum Nachschub.** Ereignisse, die in der Zelle Größe, Mindest-V0 und „Preis hält
bis zur Erkennung" ebenso erfüllen, aber **N < ¼ · V0** haben (die sichtbare Wand wurde abgehandelt und kaum
nachgeladen). Damit unterscheiden sich die Gruppen nur im Nachschub. Ereignisse mit ¼ V0 ≤ N < k · V0 sind weder
noch. Weil Größe die Quote beeinflussen kann, wird A auf die Verteilung der Refill-Ereignisse **geschichtet**
(Schicht = Symbol, Seite, Größenklasse ⌊log2(Größe / 10 000 USDT)⌋): Quote A = Σ über Schichten (Anteil der
Ereignisse in der Schicht · Quote A in der Schicht). Ereignisse in Schichten ohne A werden für Δ_A nicht verglichen
(gezählt).

**Kontrolle B – dieselbe Stufe, andere Zeit, kein Refill-Ereignis.** Je Refill-Ereignis bis zu **3** Sekunden τ
desselben UTC-Tags im Abstand **5–60 min** vom Beginn, in denen an der Kernstufe gehandelt wurde (Tief ≤ P ≤ Hoch),
in zufälliger, aus Symbol/Zeit/Seite/Stufe fest bestimmter Reihenfolge (höchstens 200 geprüft). Angenommen nur,
wenn von τ bis τ + (dieselbe Wartezeit wie beim Ereignis) an dieser Stufe (± 2 Bp) **kein Refill-Ereignis dieser
Zelle**, kein ungültiges oder unklares Ereignis und keine Lücke der Erkennung lag, die ATR bei τ bestimmbar ist und
der Preis bis dahin ebenso „hielt" (höchstens x · ATR über denselben Rand). Gemessen wird ab τ + Wartezeit mit dem
d aus der ATR bei τ. Gepaart: Δ_B vergleicht nur Ereignisse, zu denen es Ziehungen gibt; jedes Ereignis und seine
Ziehungen zählen je einmal.

## 6. Tage: Einstellen, Prüfen, Nachmessen

Daten liegen für 30.11. (ab 12:32 UTC) bis 7.12. vor, je BTCUSDT und ETHUSDT; 3.–5.12. sind Extremtage.

| Rolle | Tage | Begründung |
|---|---|---|
| **Einstelltage** | 30.11., 1.12., **3.12.**, **6.12.** | 3.12. und 6.12. sind schon „angesehen" (lokale Entwicklungsdaten, Blindlauf, Chartbilder der vorläufigen Regel) und müssen deshalb hierher; ein Extremtag |
| **Prüftage** | 2.12., 4.12., 5.12., 7.12. | zwei Extremtage, zwei normale; werden genau **einmal** geöffnet, mit genau **einer** Zelle |
| **Nachmessung** | ab 8.12., mindestens 10 neue Tage, frühestens am 22.12. ausgewertet | unverändertes Werkzeug (`r2-prereg-1`), dieselbe Zelle, dieselbe Regel (§7.2) |

Ehrlichkeit über das schon Gesehene: Bei der Vorbereitung wurden auf 3.12./6.12. **nur** technische Kennzahlen
betrachtet (Anzahl Episoden, Ereignisse, Kontrollen je Zelle, Laufzeit); die Zielgröße wurde dort nie berechnet
(Blindlauf, §12). Die vorläufigen Marker sind aber seit R3 für **alle** Tage im Chart sichtbar; ein Eindruck aus dem
Chart ist keine Messung und hat das Raster nicht bestimmt, ganz ausschließen lässt er sich für die Prüftage nicht.
Deshalb ist die **Nachmessung auf Tagen nach dieser Festlegung** die eigentlich unberührte Prüfung (§7.4).

Das Werkzeug liest in jeder Phase nur deren Tage (für Tagesgrenzen auch Episoden und Trades der Nachbartage, aber
keine Ereignisse und Kontrollen anderer Tage).

## 7. Statistik und Regeln

Ereignisse desselben Tages und derselben Stunden hängen zusammen. Unsicherheit deshalb per **Block-Bootstrap**:
Block = UTC-Tag × 4-h-Abschnitt (beide Symbole gemeinsam, 6 Blöcke je Tag), **10 000** Ziehungen mit Zurücklegen,
fester Startwert 20261207; berichtet wird das **90-%-Intervall** (5. bis 95. Perzentil) von
Δ_A = Quote Ereignis − Quote A (standardisiert) und Δ_B = Quote Ereignis − Quote B. Eine Ziehung, in der ein Δ nicht
bestimmbar ist, zählt mit −100 Prozentpunkten (nur vorsichtiger).

### 7.1 Auswahl auf den Einstelltagen

1. Wählbar sind nur Zellen mit **20 bis 500** entschiedenen Ereignissen je Symbol-Tag im Mittel (weniger: zu wenig
   für eine Aussage; mehr: Markerflut, kein brauchbarer Hinweis).
2. Gewählt wird die Zelle mit dem größten **min(5.-Perzentil Δ_A, 5.-Perzentil Δ_B)** im Hauptwert (15 min);
   Gleichstand → mehr Ereignisse.
3. Ist dieser Wert **≤ 0** oder keine Zelle wählbar: **Abbruch, „kein Standard ableitbar"** (§7.3). Die Prüftage
   bleiben dann ungeöffnet.

Hier werden 24 Zellen × 3 Horizonte gerechnet – das ist das Probieren. Es geschieht nur auf den Einstelltagen;
die Prüftage sehen genau eine Zelle.

### 7.2 Entscheidung auf den Prüftagen („klar besser" als Zahl)

Für die **eine** gewählte Zelle müssen **alle** Bedingungen gelten:

| Prüfung | Bedingung |
|---|---|
| Anzahl | mindestens **200** entschiedene Ereignisse (Hauptwert, alle Prüftage) |
| Abstand | Δ_A ≥ **5 Prozentpunkte** und Δ_B ≥ **5 Prozentpunkte** (Punktschätzung, 15 min) |
| Unsicherheit | 5.-Perzentil von Δ_A **und** Δ_B **> 0** |
| beide Symbole | Δ_A > 0 und Δ_B > 0 je für BTCUSDT und ETHUSDT allein |
| Tage | an mindestens **3 von 4** Prüftagen Δ_A > 0 und Δ_B > 0 |
| Nebenhorizonte | bei 5 und 60 min Δ_A ≥ 0 und Δ_B ≥ 0 (nicht schlechter) |

Sonst lautet das Ergebnis **„kein Standard ableitbar"**. Es wird nicht nachträglich an Zelle, Kontrollen oder
Schwellen gedreht, bis es passt.

### 7.3 Abbruch und „nicht auswertbar"

- Keine Zelle wählbar oder bestes unteres Ende ≤ 0 auf den Einstelltagen → **kein Standard ableitbar**, Prüftage
  bleiben ungeöffnet (für eine spätere Fassung).
- Weniger als 6 der 8 Prüf-Symbol-Tage verfügbar (Export, Datenlücken) oder mehr als 10 % der Ereignisse ohne
  vollen Horizont → **nicht auswertbar** (nicht „kein Standard"); Prüfung später mit vollständigen Daten.
- Prüfung nicht bestanden → **kein Standard ableitbar**; die manuellen Regler bleiben, wie sie sind. Ein neuer Versuch
  braucht eine neue Fassung und Prüftage, die diese Fassung noch nicht gesehen hat.

### 7.4 Nachmessung

Nach mindestens 10 weiteren Tagen (ab 8.12., frühestens am 22.12.) wird die gewählte Zelle mit **unverändertem**
Werkzeug (`--phase followup --cell …`) nach §7.2 geprüft (Tage-Regel: ¾ der Tage). Erst ein bestandener Nachtest
erlaubt die Beschriftung „bestätigt"; scheitert er, verliert der kalibrierte Modus diese Beschriftung (Entwurf im
Bericht zu R2, §13).

## 8. Daten

| Daten | Quelle | Weg |
|---|---|---|
| Episoden je Symbol-Tag | `refill_episode` (Server, dauerhaft) | `deploy/refill-export.sh` (nur lesend, §8.1) |
| Status, Lücken der Erkennung, Einheiten | `refill_status`, `refill_gap`, `symbol` | dieselbe Metadatei |
| Preisverlauf 1 s, Volumen, ATR | aggTrades der Binance-Vision-Tagesdateien (öffentlich, dauerhaft) | Datenverzeichnis wie die Nachrechnung; fehlende mit `--download` (mit `.CHECKSUM`) |
| Levels (pdh/pdl, VAH/VAL) | – | **nicht gebraucht**: Kontrolle B nimmt dieselbe Stufe; der Ortsfilter `loc` ist nicht Teil der Kalibrierung |

Nicht gebraucht werden `book_diff`/`book_snap` (Rohbuch, nach 14 Tagen gelöscht) – die Auswertung ist jederzeit
wiederholbar, solange `refill_episode` und die Vision-Dateien da sind. Für 30.11.–7.12. braucht das Werkzeug die
Vision-Dateien 29.11.–8.12.

### 8.1 Export vom Server (nur lesend)

```
deploy/bin/mask.sh ~/.cache/orderflow-binance/state/refill-export.log \
  deploy/refill-export.sh 2026-11-30 2026-12-07
```

Je Symbol-Tag eine lesende Abfrage (`deploy/sql/refill-export.sql`: `BEGIN … READ ONLY`, `statement_timeout`
300 s, `lock_timeout` 2 s), über ssh als Text übergeben; die gzip-komprimierte Ausgabe wird nur auf dem Mac
gespeichert (`~/.cache/orderflow-binance/refill-export/`, mit `SHA256SUMS`). Auf dem Server wird **nichts**
geschrieben – keine Datei, keine Tabelle, kein Release. Vor dem Lesen bricht das Skript mit Exit 3 ab, wenn es dort
07:45–09:30 UTC ist oder ein Refill-Lauf läuft (Timer `orderflow-refill` 10:00–22:00 UTC alle 2 h, Sperre 7042029).
Die Zeilenzahl jeder Datei wird gegen einen Zähler aus derselben Momentaufnahme geprüft. Voraussetzung: 7.12. ist
gespeichert (`deploy/book.sh refill-status 10` zeigt `ok`; das gibt es erst nach dem Timerlauf, sobald die
Vision-Datei des 8.12. vorliegt).

Erwartung (lokal gemessen an 3.12./6.12. in einer Wegwerf-DB mit derselben Abfrage): BTC 3.12. 725 016 Zeilen →
10,6 MB, ETH 3.12. 6,3 MB, BTC 6.12. 5,0 MB, ETH 6.12. 3,1 MB; je Symbol-Tag 0–2 s Abfragezeit. Für 16 Symbol-Tage
grob **60–110 MB** und – geschätzt, auf dem Server nicht gemessen (Columnstore, 2 vCPU, Übertragung) – **3–6 min**.

## 9. Was ausdrücklich NICHT behauptet wird

- Kein Handelssignal und keine Aussage über Gewinn: gemessen wird nur, ob der Preis eher um d wegläuft als um d
  durchbricht – ohne Kosten, Einstieg, Stopp, Größe.
- Keine Ursache: Ein Unterschied heißt nicht, dass der Nachschub das Halten bewirkt (beides kann z. B. von einem
  dritten Umstand kommen).
- Nicht „ein großer Teilnehmer", nicht „versteckte Order": N ist eine Untergrenze aus dem sichtbaren Buch;
  Market Maker, Storno/Neuanlage und Spoofing sind nicht unterscheidbar (KONZEPT-REFILL §8).
- Keine Aussage über einzelne Ereignisse – nur über Anteile vieler.
- Keine Aussage über andere Coins, andere Zeiträume oder andere Marktphasen als die gemessenen; acht Tage, davon
  drei extrem, sind wenig.
- Die gewählte Zelle ist nicht „das Optimum", nur die beste von 24 vorab festgelegten.
- Der Ortsfilter (Levels) ist nicht kalibriert; er bleibt ein manueller Regler.

## 10. Durchgerechnetes Beispiel

BTCUSDT, Kurs um 90 000 USDT, Bid-Seite (Verkäufer greifen an). Drei gespeicherte Episoden:

| Beginn (UTC) | Stufe | G | V0 | V1 | N = G − (V0 − V1) |
|---|---|---|---|---|---|
| 10:00:05 | 90 000,0 | 2,0 BTC | 1,5 | 1,2 | 1,7 |
| 10:00:20 | 89 998,5 | 3,0 BTC | 0,5 | 0,8 | 3,3 |
| 10:00:40 (Ende 10:00:41) | 90 000,0 | 1,5 BTC | 1,2 | 1,0 | 1,3 |

**Ereignis:** Pausen 15 s und 20 s (≤ 30 s), Breite 1,5 USDT (≤ 18 USDT) → ein Ereignis. Kernstufe 89 998,5
(größtes G), Rand 89 998,5 (tiefste Stufe). G = 6,5 BTC ≈ 585 000 USDT; N = 1,7 + 3,3 + 1,3 = 6,3 BTC; V0 = 1,5
(Stufe 90 000,0, erste Episode dort) + 0,5 (Stufe 89 998,5) = 2,0 BTC. Erkennung = 10:00:41 + 30 s = 10:01:11.

**Kontext:** Volumen 9:00–10:00 = 250 Mio. USDT; ATR der 1-min-Bars 9:00–10:00 = 60 USDT. Tiefster Trade
10:00:05–10:01:11 = 89 990,0 → 8,5 USDT unter dem Rand.

**Zellen:** Größe 585 000 / 250 Mio. = 0,23 % → erfüllt s = 0,1 % und 0,2 %, nicht 0,4 %. V0/G = 31 % → v = 10 % und
30 %. N/V0 = 3,15 → k = 1 und 2. 8,5 USDT ≤ 0,25 · 60 = 15 → x = 0,25 und 0,5. Also Refill-Ereignis in den
2 · 2 · 2 · 2 = 16 Zellen mit s ∈ {0,1 %; 0,2 %}.

**Zielgröße (15 min):** d = 0,5 · 60 · √15 = 116,2 USDT. Halt = Hoch ≥ 89 998,5 + 116,2 = 90 114,7; Durchbruch =
Tief ≤ 89 882,3; gemessen von 10:01:12 bis 10:16:11. Steigt der Kurs um 10:07:30 auf 90 115 und war vorher nie
unter 89 882,3 → **Halt**. Bei 5 min (d = 67,1 USDT) wäre z. B. bis 10:06:11 keines erreicht → **offen** (zählt
nicht zur Quote).

**Kontrolle A:** Um 11:20 ein anderes Bid-Ereignis mit G = 6,0 BTC (540 000 USDT, Größenklasse ⌊log2 54⌋ = 5 wie das
Beispiel), V0 = 3,0, N = 0,4 < ¼ · 3,0 → kaum Nachschub → Kontrolle A in derselben Schicht, gemessen genauso.

**Kontrolle B:** Zufällige Sekunden 9:00–9:55 oder 10:05–11:00, in denen bei 89 998,5 gehandelt wurde, z. B. 10:41:12;
Wartezeit wie beim Ereignis (66 s) → gemessen ab 10:42:18 mit der ATR von 9:41–10:41.

**Entscheidungsbeispiel (erfunden):** Ereignisse 58 % Halt, A (standardisiert) 50 %, B 51 % → Δ_A = 8, Δ_B = 7
Prozentpunkte; 5.-Perzentil Δ_A = +2, Δ_B = +1 → Abstand und Unsicherheit erfüllt; zusätzlich müssen Anzahl, beide
Symbole, Tage und Nebenhorizonte stimmen. Wäre das 5.-Perzentil −1 → „kein Standard ableitbar", auch wenn 8 Punkte
nach viel aussehen.

## 11. Ausgaben

`report.md` (technische Kennzahlen; je Zelle Ereignisse, Kontrolle A, Ziehungen B, Ereignisse ohne B, ohne vollen
Horizont; ab `tune` Quoten, Δ mit Intervall, Auswahl bzw. Entscheidung), `cells.csv` (je Zelle und Horizont alle
Zahlen), `tech.json` (je Symbol-Tag Episoden, Ereignisse, Ausschlüsse nach Grund, Trades, Dateien, Laufzeit,
Speicher). Exit 0 = Standard ableitbar bzw. Zelle gewählt, 4 = kein Standard ableitbar.

## 12. Ablauf

```
# 1. Export (Server, nur lesend) – §8.1
# 2. Blindlauf: nur Anzahlen und Laufzeit, keine Zielgröße
node apps/refill/src/main.ts calib --phase tech --episodes ~/.cache/orderflow-binance/refill-export \
  --data <Vision-Datenverzeichnis> --work <Arbeitsverzeichnis> [--download] --out <Ziel>/tech
# 3. Einstelltage: 24 Zellen, Auswahl §7.1
node apps/refill/src/main.ts calib --phase tune  … --out <Ziel>/tune
# 4. nur wenn 3. eine Zelle wählt: Prüftage, genau diese Zelle, §7.2 – einmal
node apps/refill/src/main.ts calib --phase test --cell <Kennung> … --out <Ziel>/test
# 5. Nachmessung ab 22.12. (≥ 10 Tage ab 8.12.), §7.4
node apps/refill/src/main.ts calib --phase followup --cell <Kennung> … --out <Ziel>/followup
```

Gemessen (Mac, 3.12./6.12., je BTC und ETH): Blindlauf 15,4 s für 4 Symbol-Tage, höchstens ≈ 0,7 GB RSS; mit
Zielgröße und Bootstrap (24 Zellen × 3 Horizonte × 10 000) 20 s, ≈ 0,76 GB. Für 8 Tage etwa das Doppelte.

## 13. Danach

Liefert §7.2 einen Standard, kommt er als **zusätzlicher Modus „kalibriert"** neben die unveränderten manuellen
Regler (Entwurf im Bericht zu R2: Parameter `mode`, Beschriftung, Umschalten, alte Links). Liefert er keinen, bleibt
alles, wie es ist.

## Nachträge

(keine)
