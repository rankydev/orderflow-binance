# Refill R2 – Kalibrierung: vorab festgelegte Auswertung (Präregistrierung)

Fassung **`r2-prereg-2`**, festgelegt am 2026-12-07, **bevor irgendein Ergebnis der Zielgröße angesehen wurde**.
Alle Zahlen stehen als Konstanten in `packages/core/src/refill/calib.ts` (`CALIB_VERSION`, `CALIB`, `CALIB_GRID`,
Tageslisten). Werkzeug: `node apps/refill/src/main.ts calib …` (§12). Die Fassung `r2-prereg-1` wurde nie
eingefroren und nie benutzt; sie wurde nach einem unabhängigen Review vor dem Einfrieren ersetzt (Gründe in §14).

Ab dem ersten Lauf der Phase `tune` wird diese Datei inhaltlich nicht mehr geändert; Nachträge stehen unten als
datierte Abweichungen mit Begründung. Eine Änderung an Ereignis, Zielgröße, Kontrollen, Raster oder Regeln ist eine
**neue Fassung** mit neuen, noch nicht angesehenen Prüftagen.

Begriffe wie in `docs/KONZEPT-REFILL.md`: „Refill" bzw. „nachgeladen", nie „Iceberg" oder „versteckte Order". Alle
Buchwerte sind Schätzungen aus dem sichtbaren Buch (L2, 100-ms-Takt); der Nachschub N ist eine Untergrenze.

## 0. Worum es geht – und was am Ende im Chart passiert

Die Refill-Ebene zeigt Stellen, an denen gehandelt wurde und das sichtbare Buch danach wieder auffüllte. Die
heutigen Schwellen sind von Hand gesetzt. Diese Auswertung klärt, **ob es eine Einstellung gibt, nach der sich der
Kurs messbar öfter in die verteidigte Richtung bewegt als nach vergleichbaren Stellen ohne Nachschub** – gedacht
als Hinweis für Umkehr-Einstiege an Levels, Zeithorizont Minuten bis etwa eine Stunde.

| Ergebnis | was du im Chart bekommst |
|---|---|
| **bestanden** (§7.2) | zusätzlich zu den manuellen Reglern einen wählbaren Modus „kalibriert" mit genau der geprüften Einstellung; „manuell" bleibt Standard und unverändert |
| **kein Standard ableitbar** | nichts ändert sich; die manuellen Regler bleiben, wie sie sind |
| **nicht auswertbar** (§7.3) | Daten unvollständig – später mit vollständigen Daten prüfen |

„Kein Standard ableitbar" ist ein zulässiges, gleichwertiges Ergebnis. Damit wir uns nicht selbst täuschen, ist
alles vorher festgelegt: was ein Ereignis ist, was gemessen wird, womit verglichen wird, welche 24 Einstellungen
probiert werden, an welchen Tagen eingestellt und geprüft wird, und ab wann ein Unterschied „klar" ist.

## 1. Frage

Bewegt sich der Kurs nach einem Refill-Ereignis (§2) innerhalb von 15 Minuten öfter zuerst um einen festen Betrag
in die verteidigte Richtung als in die Gegenrichtung – **und zwar klar öfter als** (A) nach gleich großem Handel an
einer sichtbaren Wand ohne nennenswerten Nachschub und (B) nach Berührungen derselben Preisstufe zu anderen Zeiten
desselben Tags ohne Refill-Ereignis?

## 2. Ereignis

Grundlage: gespeicherte Episoden (`refill_episode`, Regelversion 1, nur Nachrechnung `src = 1`, ohne die Stichprobe
unter F). Eine Episode ist ein Angriff auf **eine** Preisstufe (KONZEPT-REFILL §2). Episoden werden **fest und
unabhängig vom Zoom** zu Ereignissen zusammengefasst:

| Regel | Wert |
|---|---|
| gleiche Seite | Bid-Stufe (Verkäufer greifen an, Käufer laden nach) bzw. Ask-Stufe |
| Pause | eine Episode gehört dazu, wenn sie höchstens **30 s** nach dem spätesten Ende des Ereignisses beginnt |
| Breite | höchste minus tiefste Stufe höchstens **2 Bp** des Preises (BTC bei 90 000 USDT: 18 USDT) |
| Dauer | **keine Höchstdauer**: ein Ereignis endet erst, wenn 30 s lang nichts Passendes kam – so fällt die Erkennung nie mitten in einen laufenden Angriff |
| mehrere passende | das mit dem spätesten Ende, dann die kleinste Entfernung zur Kernstufe, dann die tiefere Kernstufe |

Werte eines Ereignisses: **Kernstufe** P = Stufe der einzelnen Episode mit dem größten G (bei Gleichstand die
frühere); **Rand** = äußerste Stufe in Durchbruchsrichtung (Bid: tiefste, Ask: höchste); **G** = Σ gehandelt,
**Größe** = Σ G · P in USDT; **N** = Σ max(0, G − (V0 − V1)) je Episode (nachgeladen, Untergrenze); **V0** = Summe
über die verschiedenen Stufen, jeweils sichtbar vor der ersten Episode dort. **Ungültig**, wenn eine Episode ein
Ausschluss-Kennzeichen trägt (Lücken, Stufe außerhalb des bekannten Buchs, kein Buch, Datenende) oder V0/V1 fehlen –
nie ausgewertet, aber gezählt.

**Erkennung = Messbeginn = spätestes Ende + 30 s + 61 s.** Bis dahin ist jede Episode, die sich noch hätte
anschließen können (Beginn ≤ Ende + 30 s), sicher beendet (Episoden dauern höchstens 60 s) und erkannt (+ 1 s).
Live steht das Ereignis zu diesem Zeitpunkt also eindeutig fest; offline wird kein späteres Wissen benutzt.

**Tagesgrenzen.** Ein Ereignis gehört zum UTC-Tag seiner ersten Episode. Gebildet wird über den ganzen Vortag (falls
gespeichert), damit nichts an Mitternacht zerschnitten wird; ohne Vortag werden Ereignisse aus den ersten 30 s des
Tags ausgeschlossen. **Ereignisse, deren längstes Messfenster (Erkennung + 60 min) über Mitternacht reicht, werden
ausgeschlossen** (gezählt): kein Ereignis misst Kurse eines anderen Tags, also auch kein Einstelltag Kurse eines
Prüftags. Gelesen werden aus dem Vortag nur Episoden (für die Ereignisbildung) und Kurse der letzten gut 70 min
(Schwankung und Volumen vor den ersten Ereignissen) – das betrifft auch Prüftage als Vortage (2.12. für 3.12.,
5.12. für 6.12.), aber nie deren Ergebnisse.

## 3. Zielgröße: Was kommt zuerst?

Gemessen wird **ab dem Kurs bei Messbeginn**: S = letzter gehandelter Preis bis zum Ende der Sekunde der Erkennung
(live: „ab hier ± d"). In den folgenden H Sekunden (Sekundenhoch/-tief aus den aggTrades der Binance-Vision-Dateien):

- **Halt**: der Kurs erreicht zuerst S + d (Bid-Stufe) bzw. S − d (Ask-Stufe) – also die Richtung, die die Stufe
  verteidigt;
- **Durchbruch**: der Kurs erreicht zuerst S − d (Bid) bzw. S + d (Ask);
- **gleichzeitig**: beides in derselben Sekunde – zählt halb;
- **offen**: keines von beiden im Horizont – zählt nicht zur Quote, wird berichtet;
- **ohne vollen Horizont**: Daten fehlen im Fenster – ausgeschlossen, gezählt.

**Betrag d relativ zur Schwankung.** ATR = mittlere Spanne der 1-min-Kerzen der **60 min vor dem Ereignis** (nur
Minuten mit Handel, mindestens 30, die ganze Stunde mit Daten; sonst „ohne Kontext", ausgeschlossen).
**d(H) = 0,5 · ATR · √(H in Minuten)**, mindestens 2 Ticks:

| Horizont | d | Beispiel BTC, ATR 60 USDT | Beispiel ETH, ATR 3 USDT | Rolle |
|---|---|---|---|---|
| 5 min | 1,12 · ATR | 67 USDT | 3,4 USDT | Nebenwert |
| **15 min** | **1,94 · ATR** | **116 USDT** | **5,8 USDT** | **Hauptwert** |
| 60 min | 3,87 · ATR | 232 USDT | 11,6 USDT | Nebenwert |

**Haltquote** = (Halt + ½ · gleichzeitig) / (Halt + Durchbruch + gleichzeitig). Weil die Schranken symmetrisch um S
liegen, ergibt ein **zufälliger Kursverlauf für jede Gruppe 50 %** – egal, wo der Kurs bei Messbeginn relativ zur
Stufe steht. Ein Unterschied zwischen den Gruppen kann deshalb nicht mechanisch aus dem Startpunkt kommen (ein
Placebo-Test mit zufälligem Kursverlauf belegt das, auch wenn Fälle nach ihrem Startpunkt sortiert werden). Aussagekraft
hat nur der **Unterschied** zu den Kontrollen, nicht die Quote allein.

**Startabstand (nur Kennzahl):** wie weit der Kurs bei Messbeginn schon in Halte-Richtung von der Kernstufe weg ist,
in ATR. Wird je Zelle und Gruppe berichtet (Ereignis/A/B), beeinflusst die Zielgröße aber nicht.

## 4. Kandidatenraster: 24 Einstellungen, vorab fest

Ein gültiges Ereignis mit Kontext ist in einer Einstellung (Zelle) ein **Refill-Ereignis**, wenn alles gilt:

| Bedingung | in Worten | Werte |
|---|---|---|
| Größe | gehandelt (USDT) ≥ s · Gesamtumsatz der Stunde davor | s ∈ {0,1 %; 0,2 %; 0,4 %} |
| vorher sichtbar | V0 ≥ v · G (eine echte Wand, kein Staub) | v ∈ {10 %; 30 %} |
| Wand aufgebraucht | G ≥ V0: mindestens so viel gehandelt, wie vorher sichtbar war | fest |
| nachgeladen | N > 0 und N ≥ k · V0 | k ∈ {1; 2} |
| Preis hält bis zur Erkennung | vom ersten Trade bis zur Erkennung höchstens x · ATR über den Rand hinaus gehandelt | x ∈ {0,25; 0,5} |

3 · 2 · 2 · 2 = **24 Zellen** (Kennung z. B. `s0.002-v0.3-k1-x0.25`). Mehr wird nicht probiert.

**Woher die Werte kommen (offengelegt).** Nur anhand von **Anzahlen** im Blindlauf auf 3.12./6.12. (keine
Zielgröße): Größe zuerst {0,01; 0,03; 0,1 %} (mehrere tausend Marker je Symbol-Tag), dann {0,1; 0,3; 1 %} (oberste
Stufe fast leer), dann {0,1; 0,2; 0,4 %}; vorher sichtbar {10; 50 %} → {10; 30 %} (50 % mit k = 2 fast leer). Nach
den Änderungen dieser Fassung (symmetrische Zielgröße, G ≥ V0, Erkennung + 61 s, keine Höchstdauer) wurde das
Raster **nicht** mehr verändert; die neuen Anzahlen stehen in §13.

## 5. Kontrollen – womit verglichen wird

**Kontrolle A – gleich viel Handel an einer Wand, aber kaum nachgeladen.** Dieselben Bedingungen wie oben (Größe,
vorher sichtbar, **Wand aufgebraucht G ≥ V0**, Preis hält), nur: nachgeladen **N < ¼ · V0**. Ereignisse mit
¼ V0 ≤ N < k · V0 zählen zu keiner Gruppe. Die Frage ist also: „Wenn eine Wand weggehandelt wurde – hält der Kurs
öfter, wenn sie nachgeladen wurde, als wenn nicht?" Weil große Ereignisse anders laufen können als kleine, wird A
**auf die Mischung der Refill-Ereignisse umgerechnet**: Für jede Kombination aus Symbol, Seite und Größenklasse
(Größe 10–20 Tsd., 20–40 Tsd., … USDT) wird die Haltquote von A bestimmt und mit dem Anteil der Refill-Ereignisse in
dieser Kombination gewichtet. Refill-Ereignisse in Kombinationen ganz ohne A werden für A nicht verglichen (gezählt).

**Kontrolle B – dieselbe Preisstufe zu anderer Zeit, ohne Refill-Ereignis.** Je Refill-Ereignis bis zu **3** Sekunden
desselben UTC-Tags im Abstand bis 3 h, in denen an der Kernstufe gehandelt wurde, in einer aus Symbol/Zeit/Seite/Stufe
fest bestimmten Zufallsreihenfolge (höchstens 200 geprüft). Angenommen nur, wenn
- sich die Messfenster nicht überschneiden: das Fenster der Ziehung (bis 60 min nach ihrer Erkennung) endet vor dem
  Ereignis oder beginnt erst nach dessen 60-min-Fenster – kein gemeinsamer Kursverlauf;
- in der Wartezeit an dieser Stufe (± 2 Bp) kein Refill-Ereignis dieser Zelle **derselben Seite**, kein ungültiges
  oder unklares Ereignis dieser Seite und keine Lücke der Erkennung lag;
- der Kurs bis zur gleichen Wartezeit ebenso „hielt" (höchstens x · ATR über denselben Rand).

Gemessen genauso (ab dem Kurs bei der Erkennung der Ziehung, d aus der ATR dort). **Paarung:** Δ_B vergleicht nur
Ereignisse, die entschieden sind **und** mindestens eine entschiedene Ziehung haben; jedes solche Ereignis zählt
einmal, seine entschiedenen Ziehungen zusammen ebenfalls einmal (Gewicht 1/Anzahl). **Bekannte Schwäche:** Ziehungen
gibt es nur, wenn der Kurs die Stufe in den 3 h erneut berührt; Ziehungen vor dem Ereignis wissen, dass der Kurs
später wieder bei P war. Bei symmetrischen Schranken verschiebt das die Haltquote nicht, erhöht aber den Anteil
„offen" und kann B weniger trennscharf machen.

## 6. Tage

Daten liegen für 30.11. (ab 12:32 UTC) bis 7.12. vor, je BTCUSDT und ETHUSDT; 3.–5.12. sind Extremtage.

| Rolle | Tage | Bemerkung |
|---|---|---|
| **Einstelltage** | 30.11., 1.12., **3.12.**, **6.12.** | 3.12./6.12. sind schon „angesehen" (§13) und müssen deshalb hierher; alle 8 Symbol-Tage nötig |
| **Prüftage** | 2.12., 4.12., 5.12., 7.12. | zwei Extremtage; genau **einmal** geöffnet, genau **die** von `tune` gewählte Zelle |
| **Nachmessung** | **8.12.–21.12.2026** (14 Tage, alle, keine Auswahl) | frühestens am 22.12.; unverändertes Werkzeug, dieselbe Zelle, dieselben Regeln |

Ereignisse je Symbol-Tag werden auf **24 h Daten** umgerechnet (30.11. ist nur ein halber Tag).

## 7. Regeln in Zahlen

**Warum nicht einfach Ereignisse zählen:** Ereignisse kurz nacheinander am selben Coin teilen sich den Kursverlauf
– 500 Ereignisse an einem Tag sind keine 500 unabhängigen Beobachtungen. Deshalb:

- **Entclusterung:** je Symbol und Gruppe (Refill-Ereignis bzw. A; beide Seiten zusammen) zählt für einen Horizont H
  nur ein Fall, dessen Messbeginn mindestens H nach dem des zuletzt gezählten liegt (der frühere gewinnt). So
  überlappen gezählte Messfenster einer Gruppe nie (15 min: höchstens 96 Fälle je Symbol-Tag). B-Ziehungen gibt es
  nur für gezählte Ereignisse.
- **Unsicherheit:** Bootstrap über feste 4-h-Blöcke (Tag × 6 Blöcke, beide Symbole gemeinsam, auch leere Blöcke),
  10 000 Wiederholungen, Startwert 20261207 + Index des Horizonts; berichtet wird das 90-%-Intervall (5. bis 95.
  Perzentil) der Unterschiede Δ_A = Quote Refill − Quote A und Δ_B = Quote Refill − Quote B. Nicht bestimmbares Δ
  zählt in einer Wiederholung mit −100 Prozentpunkten. **Ehrlich:** Das Intervall behandelt die Blöcke eines Tags als
  unabhängig und erfasst die Abhängigkeit zwischen ganzen Tagen (Extremtage) nicht. Die eigentliche Absicherung
  sind deshalb die Tages- und Symbolregeln unten.
- **Konsistenz je Symbol-Tag:** Δ_A > 0 **und** Δ_B > 0 an mindestens **¾** der Symbol-Tage (6 von 8; Nachmessung
  21 von 28).

### 7.1 Auswahl auf den Einstelltagen

Wählbar sind Zellen mit (je 24 h Daten) mindestens **20** gezählten, entschiedenen Refill-Ereignissen, höchstens
**500** Markern (alle Refill-Ereignisse vor der Entclusterung – mehr wäre Markerflut), je Kontrolle mindestens **10**
Vergleichsfällen (A: entschiedene Fälle; B: Ereignisse mit Gegenstück) und konsistentem Vorzeichen an ≥ 6 von 8
Symbol-Tagen. Gewählt wird die mit dem größten **min(5.-Perzentil Δ_A, 5.-Perzentil Δ_B)** bei 15 min; Gleichstand →
mehr Ereignisse. Ist dieser Wert **≤ 0** oder nichts wählbar: **„kein Standard ableitbar"**, die Prüftage bleiben
ungeöffnet. Das Ergebnis steht in `selection.json` (Fassung, Zelle, Prüfsummen der gelesenen Dateien, eigene
Prüfsumme); nur diese Datei öffnet die Prüftage.

### 7.2 Entscheidung auf den Prüftagen („klar besser")

Für die eine gewählte Zelle müssen **alle** Prüfungen gelten (Hauptwert 15 min):

| Prüfung | Bedingung |
|---|---|
| Anzahl | ≥ 20 gezählte entschiedene Ereignisse je vorhandenem Symbol-Tag (bei 8: ≥ 160) |
| Kontrollen | A ≥ 10 und Ereignisse mit Gegenstück in B ≥ 10 je Symbol-Tag – weniger: der Vergleich ist nicht belegbar |
| Abstand | Δ_A ≥ **5 Prozentpunkte** und Δ_B ≥ **5 Prozentpunkte** |
| Unsicherheit | unteres Ende (5. Perzentil) von Δ_A **und** Δ_B **> 0** |
| beide Symbole | Δ_A > 0 und Δ_B > 0 für BTCUSDT und ETHUSDT je allein |
| Symbol-Tage | an ≥ 6 von 8 Symbol-Tagen Δ_A > 0 und Δ_B > 0 |
| ohne einzelnen Tag | lässt man irgendeinen Prüftag weg, bleiben Δ_A > 0 und Δ_B > 0 |
| Nebenhorizonte | bei 5 und 60 min Δ_A ≥ 0 und Δ_B ≥ 0 |

Sonst: **„kein Standard ableitbar"**. Es wird nicht nachträglich an Zelle, Kontrollen oder Schwellen gedreht.

### 7.3 „Nicht auswertbar" (vom Werkzeug hart geprüft)

- Einstelltage: nicht alle 8 Symbol-Tage vorhanden (gespeichert, `ok`/`tail_pending`).
- Prüftage: weniger als 6 von 8, Nachmessung weniger als 21 von 28 Symbol-Tagen vorhanden – fehlende Tage zählen
  dagegen, es wird nicht still mit weniger gerechnet.
- Mehr als 10 % der gezählten Fälle (Ereignisse + A, 15 min) ohne vollen Horizont.

Dann Exit 5 und Bericht „nicht auswertbar" – nicht „kein Standard". Prüfung später mit vollständigen Daten.

### 7.4 Einmaligkeit und Nachmessung

`test` und `followup` lesen die Zelle nur aus `selection.json` und laufen je Fassung **einmal**: jeder Lauf wird in
`calib-protocol.jsonl` (im Exportverzeichnis) eingetragen; ein zweiter Lauf geht nur mit `--rerun` und steht dann
fett als „WIEDERHOLUNG" im Bericht. Die Nachmessung prüft 8.–21.12. nach §7.2 (Symbol-Tage: 21 von 28, „ohne
einzelnen Tag" über alle 14 Tage). Erst sie erlaubt die Beschriftung „bestätigt".

## 8. Daten und Export

| Daten | Quelle | Weg |
|---|---|---|
| Episoden je Symbol-Tag | `refill_episode` (Server, dauerhaft) | `deploy/refill-export.sh` (nur lesend) |
| Status, Lücken der Erkennung, Einheiten | `refill_status`, `refill_gap`, `symbol` | in derselben Abfrage |
| Kurse je Sekunde, Volumen, ATR | aggTrades der Binance-Vision-Tagesdateien (öffentlich, dauerhaft) | Datenverzeichnis wie die Nachrechnung; fehlende mit `--download` (mit `.CHECKSUM`) |
| Levels | – | nicht gebraucht; der Ortsfilter `loc` ist nicht Teil der Kalibrierung |

Nicht gebraucht werden die Rohbuch-Tabellen (nach 14 Tagen gelöscht); die Auswertung ist jederzeit wiederholbar.
Für 30.11.–7.12. braucht das Werkzeug die Vision-Dateien 29.11.–7.12., für die Nachmessung 7.12.–21.12.

```
deploy/bin/mask.sh ~/.cache/orderflow-binance/state/refill-export.log \
  deploy/refill-export.sh 2026-11-30 2026-12-07
```

- Je Symbol-Tag **eine** psql-Sitzung als **`of_api`** (nur Leserechte; Rollen-Standard und Sitzung
  `default_transaction_read_only = on`) mit **einer** Transaktion `REPEATABLE READ READ ONLY`: Metadaten, Zähler und
  Episoden aus derselben Momentaufnahme; `statement_timeout` 120 s, `lock_timeout` 2 s. Der Server sortiert nicht
  (keine Sortier-Temp-Dateien), sortiert wird auf dem Mac. Ausgabe gzip über ssh, gespeichert nur auf dem Mac
  (`~/.cache/orderflow-binance/refill-export/`, mit `SHA256SUMS`); abgebrochene `*.tmp` werden entfernt.
- Auf dem Server wird **nichts** geschrieben (keine Datei, keine Tabelle, kein Release, kein Compose-Aufruf – die
  DB-Sperre `db-ctl.sh guard` wird nicht berührt).
- **Vor jedem Symbol-Tag** geprüft, sonst Exit 3: nicht 07:40–09:30 UTC, nicht in den 5 min vor einem Refill-Timerlauf
  (10:00, 12:00, …, 22:00 UTC) oder während er läuft (Dienst aktiv, Sperre 7042029), und höchstens 13 der 16
  Verbindungen von `of_api` belegt (die API hat Vorrang).
- Voraussetzung: alle Tage gespeichert (`deploy/book.sh refill-status 10`).
- Erwartung (lokal gemessen 3.12./6.12., Wegwerf-DB): 10,6 / 6,3 / 5,0 / 3,1 MB je Symbol-Tag, Abfrage 0–2 s; für
  16 Symbol-Tage grob 60–110 MB und – geschätzt, am Server nicht gemessen – 3–6 min.

## 9. Was ausdrücklich NICHT behauptet wird

- Kein Handelssignal und keine Aussage über Gewinn: gemessen wird nur, ob der Kurs ab Messbeginn eher d in die
  verteidigte Richtung als d in die Gegenrichtung läuft – ohne Kosten, Einstieg, Stopp, Größe.
- Keine Ursache: ein Unterschied heißt nicht, dass der Nachschub das Halten bewirkt.
- Nicht „ein großer Teilnehmer", nicht „versteckte Order": N ist eine Untergrenze aus dem sichtbaren Buch (KONZEPT-REFILL §8).
- Keine Aussage über einzelne Ereignisse, nur über Anteile vieler; keine über andere Coins, Zeiträume, Marktphasen.
- Geprüft wird auf der Nachrechnung (`src = 1`); ob Live-Episoden (R4) dieselben Ereignisse ergeben, gehört nicht
  zur Aussage.
- Die gewählte Zelle ist nicht „das Optimum", nur die beste von 24 vorab festgelegten. Der Ortsfilter ist nicht
  kalibriert; „kalibriert" zusammen mit dem Ortsfilter ist eine ungeprüfte Kombination.

## 10. Durchgerechnetes Beispiel (auch als Test: `packages/core/test/refill-calib.test.ts`)

BTCUSDT, Kurs um 90 000 USDT, Bid-Seite. Drei gespeicherte Episoden:

| Beginn (UTC) | Ende | Stufe | G | V0 | V1 | N = G − (V0 − V1) |
|---|---|---|---|---|---|---|
| 10:00:05 | 10:00:06 | 90 000,0 | 2,0 BTC | 1,5 | 1,2 | 1,7 |
| 10:00:20 | 10:00:22 | 89 998,5 | 3,0 BTC | 0,5 | 0,8 | 3,3 |
| 10:00:40 | 10:00:41 | 90 000,0 | 1,5 BTC | 1,2 | 1,0 | 1,3 |

**Ereignis:** Pausen ≤ 30 s, Breite 1,5 USDT → eines. Kernstufe 89 998,5 (größte einzelne Episode), Rand 89 998,5.
G = 6,5 BTC (585 000 USDT), N = 6,3 BTC, V0 = 1,5 + 0,5 = 2,0 BTC, G ≥ V0 erfüllt. Erkennung = 10:00:41 + 30 s +
61 s = **10:02:12**.

**Kontext und Zellen:** Umsatz 9:00–10:00 = 250 Mio. USDT → 0,23 % (erfüllt 0,1 % und 0,2 %, nicht 0,4 %); V0/G =
31 % (10 % und 30 %); N/V0 = 3,15 (k = 1 und 2); ATR = 60 USDT, tiefster Trade bis 10:02:12 = 89 990,0 → 8,5 USDT
unter dem Rand ≤ 0,25 · 60 = 15 (x = 0,25 und 0,5). → Refill-Ereignis in **16** Zellen (alle mit s ≤ 0,2 %).

**Zielgröße (15 min):** d = 0,5 · 60 · √15 = 116,19 USDT. Kurs bei 10:02:12: S = 90 010,0 (Startabstand
(90 010 − 89 998,5) / 60 = 0,19 ATR – nur berichtet). Halt bei ≥ 90 126,19, Durchbruch bei ≤ 89 893,81, gemessen
10:02:13–10:17:12. Erreicht der Kurs um 10:07:30 90 126,30 und war vorher nie bei 89 893,81 → **Halt**. Ein Treffer
erst um 10:17:13 zählte nicht mehr (offen).

**Kontrolle A:** ein anderes Bid-Ereignis mit G = 6,0 BTC, V0 = 3,0 (G ≥ V0), N = 0,4 < ¼ · 3,0 → A, Größenklasse wie
das Beispiel. **Kontrolle B:** z. B. um 12:40:05 wurde bei 89 998,5 gehandelt (innerhalb von 3 h nach 10:00:05), dort lief
kein Refill-Ereignis, und das Fenster beginnt nach dem 60-min-Fenster des Ereignisses (bis 11:02:12) → Erkennung nach
derselben Wartezeit (127 s) um 12:42:12, gemessen ab dem Kurs dort.

**Entscheidungsbeispiel (erfunden):** Refill 58 %, A 50 %, B 51 % → Δ_A = 8, Δ_B = 7 Prozentpunkte; unteres Ende
+2 bzw. +1 → Abstand und Unsicherheit erfüllt; dazu müssen Anzahl, Kontrollen, beide Symbole, Symbol-Tage, „ohne
einzelnen Tag" und Nebenhorizonte stimmen. Läge das untere Ende bei −1 → „kein Standard ableitbar".

## 11. Ausgaben und Exit-Codes

`report.md` (Kennzahlen je Symbol-Tag, je Zelle Marker/24 h, Ereignisse, A, gezählte Fälle, Ereignisse mit B,
Ziehungen, ohne vollen Horizont, Startabstände; ab `tune` Quoten, Δ mit Intervall, Konsistenz, Auswahl bzw.
Entscheidung), `cells.csv`, `tech.json`, bei `tune` `selection.json`; `calib-protocol.jsonl` im Exportverzeichnis.
Exit 0 = Zelle gewählt bzw. Standard ableitbar, 4 = kein Standard ableitbar, 5 = nicht auswertbar.

## 12. Ablauf

```
# 1. Export (Server, nur lesend) – §8
# 2. Blindlauf: nur Einstelltage, nur Anzahlen; von allen anderen Tagen nur, ob die Dateien da sind
node apps/refill/src/main.ts calib --phase tech --episodes ~/.cache/orderflow-binance/refill-export \
  --data <Vision-Datenverzeichnis> --work <Arbeitsverzeichnis> [--download] --out <Ziel>/tech
# 3. Einstelltage: 24 Zellen, Auswahl §7.1 → <Ziel>/tune/selection.json
node apps/refill/src/main.ts calib --phase tune  … --out <Ziel>/tune
# 4. nur wenn 3. eine Zelle wählt: Prüftage, einmal
node apps/refill/src/main.ts calib --phase test --selection <Ziel>/tune/selection.json … --out <Ziel>/test
# 5. Nachmessung ab 22.12. (8.–21.12. exportiert)
node apps/refill/src/main.ts calib --phase followup --selection <Ziel>/tune/selection.json … --out <Ziel>/followup
```

Laufzeit (Mac): Blindlauf 14,7 s für 4 Symbol-Tage (3.12./6.12.), ≈ 0,7 GB; Bootstrap aller 24 Zellen × 3 Horizonte
× 10 000 auf synthetischen Zählern 8,6 s. Für 8 Symbol-Tage grob 40 s erwartet.

## 13. Was vor dem Einfrieren gesehen wurde (vollständig)

- Anzahlen im Blindlauf auf 3.12./6.12. (Episoden, Ereignisse, Kontrollen, Ausschlüsse, Laufzeit) – Grundlage der
  Rasterwahl (§4).
- In Fassung 1 wurde einmal `tune` auf 3.12./6.12. **gerechnet** (für die Laufzeit), mit Ausgabe nach `/dev/null`;
  Bericht, Auswahl und Exit-Code wurden nicht angesehen, das Ausgabeverzeichnis ungelesen gelöscht. Es betrifft nur
  Einstelltage.
- Der Reviewer hat auf BTC 3.12. und ETH 6.12. nur **Eingangsgrößen bis zur Erkennung** gezählt (Skript
  `review-r2/offset.ts`, nicht im Repo): mittlerer Startabstand in Halte-Richtung ≈ 0,3–0,6 ATR je Gruppe und der
  Anteil G < V0 (Kontrolle A 39–75 %, Ereignisse 0–5 %). Daraus folgten die symmetrische Zielgröße und G ≥ V0.
- Nach den Änderungen erneut nur Anzahlen (Blindlauf, 4 Symbol-Tage): Marker je 24 h 4–718 je Zelle; gezählte
  Refill-Ereignisse bei 15 min 15–309, Kontrolle A 24–200, Ereignisse mit B 10–167; ohne vollen Horizont 0;
  mittlerer Startabstand Refill 0,85–1,28 ATR, A 0,72–0,94, B 0,55–1,28 (nur Kennzahl). Raster unverändert.
- Die vorläufigen Marker sind seit R3 für **alle** Tage im Chart sichtbar. Ein Eindruck aus dem Chart ist keine
  Messung und hat nichts hier bestimmt, lässt sich für die Prüftage aber nicht ausschließen. Deshalb ist die
  **Nachmessung 8.–21.12.** die eigentlich unberührte Prüfung.

## 14. Danach

Besteht §7.2, kommt die Einstellung als **zusätzlicher, wählbarer Modus „kalibriert"** neben die unveränderten
manuellen Regler; **„manuell" bleibt Standard**. Ob „kalibriert" je Standard wird, ist eine spätere, ausdrückliche
Entscheidung des Nutzers. Besteht §7.2 nicht, bleibt alles, wie es ist.

**Änderungen gegenüber `r2-prereg-1` (vor dem Einfrieren, nach Review):** Zielgröße symmetrisch um den Kurs bei
Messbeginn statt um die Stufe (sonst lag die Nullerwartung je nach Startabstand bei 57–65 % statt 50 %, mechanisch
bis ≈ 6 Prozentpunkte zugunsten der Ereignisse); G ≥ V0 für Ereignisse und Kontrolle A; Erkennung + 61 s; keine
Höchstdauer; Messfenster nie über Mitternacht; Kontrolle B ohne gemeinsames Messfenster und gepaart nur über
entschiedene Fälle; Entclusterung; Konsistenz-, Kontroll- und „ohne einzelnen Tag"-Regel; „nicht auswertbar" hart
geprüft; Auswahldatei und Einmaligkeit; Nachmessung fest 8.–21.12.

## Nachträge

(keine)
