# Refill R2 – Kalibrierung: vorab festgelegte Auswertung (Präregistrierung)

Fassung **`r2-prereg-3`**, festgelegt am 2026-12-07, **eingefroren am 2026-12-08**, **bevor irgendein Ergebnis der
Zielgröße angesehen wurde**.

**Einfrierstand.** Prüfsumme aller Konstanten der Fassung (`calibConstantsJson`, sha256; steht in jedem Bericht und
in `selection.json`): **`3960062b04efa3423aebe1d2425ee532502225426852e09d392c020d10b56a28`**. Rechenlogik = Commit
**`00392fd`** auf `feat/refill-r2`. Der Einfrier-Commit selbst kann seinen eigenen Hash nicht enthalten; er ist der
direkte Nachfolger von `00392fd` und ändert nur dieses Dokument und einen Code-Kommentar (keine Logik, keine
Konstante – die Prüfsumme ist vor und nach ihm gleich). Zeigt ein Bericht eine andere Prüfsumme oder läuft das
Werkzeug auf einem Stand mit anderer Rechenlogik als `00392fd` (bis auf Kommentare), ist es nicht diese Fassung.
**Protokollort:** `$OF_RELEASE_DIR/state/…`, sonst `~/.cache/orderflow-binance/state/…` (§7.4) – alle Läufe
deshalb **ohne gesetztes `OF_RELEASE_DIR`** ausführen, sonst entstünden zwei Protokolle.
Alle Zahlen stehen als Konstanten in `packages/core/src/refill/calib.ts` (`CALIB_VERSION`, `CALIB`, `CALIB_GRID`,
Tageslisten). Werkzeug: `node apps/refill/src/main.ts calib …` (§12). Die Fassungen `r2-prereg-1` und `-2` wurden nie
eingefroren und nie benutzt; sie wurden nach unabhängigen Reviews vor dem Einfrieren ersetzt (Änderungsprotokoll §14).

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
| **bestanden** (§7.2) | zusätzlich zu den manuellen Reglern einen wählbaren Modus „kalibriert" mit genau der geprüften Einstellung; „manuell" bleibt Standard und unverändert. Geprüft ist dabei der **erste Marker je 15 min** an einem Coin, nicht jeder Marker |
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
den Änderungen von Fassung 2 (symmetrische Zielgröße, G ≥ V0, Erkennung = Ende + 30 s + 61 s, keine Höchstdauer) und
Fassung 3 wurde das Raster **nicht** mehr verändert; die neuen Anzahlen stehen in §13.

## 5. Kontrollen – womit verglichen wird

**Kontrolle A – gleich viel Handel an einer Wand, aber kaum nachgeladen.** Dieselben Bedingungen wie oben (Größe,
vorher sichtbar, **Wand aufgebraucht G ≥ V0**, Preis hält), nur: nachgeladen **N < ¼ · V0**. Ereignisse mit
¼ V0 ≤ N < k · V0 zählen zu keiner Gruppe. Die Frage ist also: „Wenn eine Wand weggehandelt wurde – hält der Kurs
öfter, wenn sie nachgeladen wurde, als wenn nicht?" Weil große Ereignisse anders laufen können als kleine, wird A
**auf die Mischung der Refill-Ereignisse umgerechnet**: Für jede Kombination aus Symbol, Seite und Größenklasse
(Größe 10–20 Tsd., 20–40 Tsd., … USDT) wird die Haltquote von A bestimmt und mit dem Anteil der Refill-Ereignisse in
dieser Kombination gewichtet. Refill-Ereignisse in Kombinationen ganz ohne A werden für A nicht verglichen (gezählt).

**Kontrolle B – dieselbe Preisstufe später am Tag, ohne bekanntes Refill-Ereignis.** Je Refill-Ereignis bis zu **3**
Sekunden, in denen wieder an der Kernstufe gehandelt wurde – **erst nach** dem 60-min-Messfenster des Ereignisses
und höchstens 6 h nach seinem Beginn, im selben UTC-Tag (auch das Messfenster der Ziehung endet vor Mitternacht).
Die Berührungen werden **in Zeitfolge** durchgegangen, jede bekommt einen eigenen, fest bestimmten Münzwurf
(Wahrscheinlichkeit 50 %). Eine Berührung wird genommen, wenn
- in ihrer Wartezeit an dieser Stufe (± 2 Bp) kein Refill-Ereignis dieser Zelle **derselben Seite** lag, das **bis zur
  Erkennung der Ziehung schon erkannt** war (ebenso kein so erkanntes ungültiges/unklares Ereignis dieser Seite und
  keine Lücke der Erkennung);
- der Kurs bis zur gleichen Wartezeit ebenso „hielt" (höchstens x · ATR über denselben Rand, ATR bei der Berührung).

Gemessen genauso (ab dem Kurs bei der Erkennung der Ziehung, d aus der ATR dort). **Vergleich:** Δ_B = Haltquote
**aller** gezählten Refill-Ereignisse − Haltquote der Ziehungen; die entschiedenen Ziehungen eines Ereignisses zählen
zusammen einmal (Gewicht 1/Anzahl).

**Warum so (Zukunftswissen vermeiden):** Jede Auswahl darf nur benutzen, was zum Messbeginn des jeweiligen Falls
schon feststand. Vier naheliegende Varianten verstoßen dagegen und wurden im Placebo (§7.6) gemessen:
(1) Ziehungen wegen eines Ereignisses verwerfen, das erst **nach** ihrem Messbeginn als Refill-Ereignis erkannt wird
(ob es eines wird, hängt vom Kurs danach ab) – im Placebo des Reviewers Δ_B bis +6 pp zugunsten „bestanden";
(2) Ziehungen **vor** dem Ereignis – sie wissen, dass der Kurs später wieder bei P steht – Δ_B bei 60 min ≈ +4 pp;
(3) eine Ziehung **gleichverteilt** unter allen Berührungen eines Fensters wählen – das normiert über spätere
Berührungen und bevorzugt Kurse, die danach wegliefen: B-Quote bis ≈ 9 pp zu hoch (gegen „bestanden", aber
verzerrt); (4) nur Ereignisse **mit** Ziehungen vergleichen – ob es später Berührungen gibt, hängt vom Ergebnis des
Ereignisses ab – Δ_B ≈ −1 bis −2 pp. Die jetzige
Regel zeigt im Placebo keine messbare Verzerrung (§7.6).

**Was B inhaltlich ist – und was nicht.** B ist ein **späterer Wiedertest derselben Stufe**, frühestens gut eine
Stunde nach dem Ereignis, kein gleichzeitiger Vergleich. Das heißt im Einzelnen:
- Die Berührungen liegen meist in aufeinanderfolgenden Sekunden; die bis zu drei Ziehungen eines Ereignisses fallen
  deshalb praktisch auf **dieselbe Rückkehr** zur Stufe (der Münzwurf bewirkt wenig). B ist faktisch „die erste
  Rückkehr zur Stufe frühestens gut eine Stunde später".
- An der Stufe lag vorher **ein Refill-Ereignis dieser Zelle**. Haben verteidigte Stufen ein „Gedächtnis", liegt die
  B-Quote selbst über 50 % und Δ_B wird kleiner; bricht der zweite Test eher, wird Δ_B größer – beides sagt nichts
  über den Nachschub zum Ereigniszeitpunkt.
- Die **Anlaufrichtung** ist nicht festgelegt: 1–6 h später kann der Kurs die Stufe von der anderen Seite erreichen.
- Mehrere Ereignisse an derselben Stufe teilen sich dieselbe Rückkehr: die B-Fälle sind dann **nicht unabhängig**;
  die Zahl „Ereignisse mit B" überschätzt die Information.
- B wird über BTC und ETH zusammengefasst, **ohne** Umrechnung auf die Mischung der Ereignisse (anders als A).
- B gibt es nur, wenn der Kurs zur Stufe zurückkehrt (eher ruhigere Phasen).

Δ_B ist damit eher eine zweite, andersartige Hürde als „gleicher Ort, ähnliche Zeit". Gegen einen Fehlalarm schützt
die Und-Verknüpfung mit Δ_A (§9); die Eigenheiten von B kosten vor allem Trennschärfe.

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
  überlappen gezählte Messfenster einer Gruppe nie (15 min: höchstens 96 Fälle je Symbol-Tag). **Geprüft wird damit
  „der erste Marker je Horizontlänge", nicht jeder Marker** (§9). B-Ziehungen gibt es nur für gezählte Ereignisse.
- **Unsicherheit:** Bootstrap über feste 4-h-Blöcke (Tag × 6 Blöcke, beide Symbole gemeinsam, auch leere Blöcke),
  10 000 Wiederholungen, Startwert 20261207 + Index des Horizonts; berichtet wird das 90-%-Intervall (5. bis 95.
  Perzentil) von Δ_A = Quote Refill − Quote A und Δ_B = Quote Refill − Quote B. Nicht bestimmbares Δ zählt in einer
  Wiederholung mit −100 Prozentpunkten. **Ehrlich:** Das Intervall behandelt die Blöcke eines Tags als unabhängig und
  erfasst die Abhängigkeit zwischen ganzen Tagen (Extremtage) nicht. Die eigentliche Absicherung sind die Tagesregeln.
- **Konsistenz je Kalendertag** (BTC und ETH zusammengefasst, weil stark korreliert): Δ_A > 0 **und** Δ_B > 0 an
  mindestens **3 von 4** Tagen (Nachmessung **11 von 14**). Fester Nenner: ein fehlender Tag zählt als nicht erfüllt.
- **Fester Nenner auch sonst:** Mindestzahlen werden aus der **Soll**-Zahl der Symbol-Tage gebildet (Prüftage 8,
  Nachmessung 28), nicht aus den vorhandenen.

### 7.1 Auswahl auf den Einstelltagen

Wählbar sind Zellen mit (je 24 h Daten) mindestens **20** gezählten, entschiedenen Refill-Ereignissen, höchstens
**500** Markern (alle Refill-Ereignisse vor der Entclusterung – mehr wäre Markerflut), je Kontrolle mindestens **10**
Vergleichsfällen (A: entschiedene Fälle; B: Ereignisse, die Ziehungen beisteuern) und Δ_A > 0, Δ_B > 0 an ≥ 3 von 4
Einstelltagen. Gewählt wird die mit dem größten **min(5.-Perzentil Δ_A, 5.-Perzentil Δ_B)** bei 15 min; Gleichstand
→ mehr Ereignisse. Ist dieser Wert **≤ 0** oder nichts wählbar: **„kein Standard ableitbar"**, die Prüftage bleiben
ungeöffnet. Das Ergebnis steht in `selection.json` (Fassung, Zelle, Prüfsummen der gelesenen Dateien, Prüfsumme der
Konstanten, eigene Prüfsumme); nur diese Datei öffnet die Prüftage.

### 7.2 Entscheidung auf den Prüftagen („klar besser")

Für die eine gewählte Zelle müssen **alle** Prüfungen gelten (Hauptwert 15 min):

| Prüfung | Bedingung |
|---|---|
| Anzahl | ≥ 20 gezählte entschiedene Ereignisse je **Soll**-Symbol-Tag (Prüftage: ≥ 160) |
| Kontrollen | A ≥ 10 und Ereignisse mit Ziehungen B ≥ 10 je Soll-Symbol-Tag (≥ 80) – weniger: der Vergleich ist nicht belegbar |
| Abstand | **im Mittel** Δ_A ≥ **5 Prozentpunkte** und Δ_B ≥ **5 Prozentpunkte** |
| Unsicherheit | **und** das untere Ende (5. Perzentil) von Δ_A und Δ_B liegt noch **über 0** |
| beide Symbole | Δ_A > 0 und Δ_B > 0 für BTCUSDT und ETHUSDT je allein |
| Tage | an ≥ 3 von 4 Prüftagen Δ_A > 0 und Δ_B > 0 (fehlender Tag = nicht erfüllt) |
| ohne einzelnen Tag | lässt man irgendeinen Prüftag weg, bleiben Δ_A > 0 und Δ_B > 0 |
| Nebenhorizonte | bei 5 und 60 min Δ_A ≥ 0 und Δ_B ≥ 0 |

Sonst: **„kein Standard ableitbar"**. Es wird nicht nachträglich an Zelle, Kontrollen oder Schwellen gedreht.

### 7.3 „Nicht auswertbar" (vom Werkzeug hart geprüft)

- Einstelltage: nicht alle 8 Symbol-Tage vorhanden (gespeichert, `ok`/`tail_pending`).
- Prüftage: weniger als 6 von 8, Nachmessung weniger als 21 von 28 Symbol-Tagen vorhanden. Auch darüber zählen
  fehlende Tage gegen die Regeln in §7.2 (fester Nenner); still mit weniger gerechnet wird nie.
- Mehr als 10 % der gezählten Fälle (Ereignisse + A, 15 min) ohne vollen Horizont.

Dann Exit 5 und Bericht „nicht auswertbar" – nicht „kein Standard". Ein solcher Lauf **verbraucht den einmaligen
Lauf nicht**; Prüfung später mit vollständigen Daten.

### 7.4 Einmaligkeit und Nachmessung

`test` und `followup` lesen die Zelle nur aus `selection.json` und laufen je Fassung und Phase **einmal**. Jeder Lauf
wird an einem **festen Ort** eingetragen, unabhängig vom Export- und Ausgabeverzeichnis:
`~/.cache/orderflow-binance/state/refill-calib-protocol.jsonl` (bzw. `$OF_RELEASE_DIR/state/…`), Schlüssel Fassung +
Phase. Ein zweiter Lauf geht nur mit `--rerun` und steht dann fett als „WIEDERHOLUNG" im Bericht; Läufe mit
„nicht auswertbar" zählen nicht. Die Prüfsumme über **alle Konstanten** dieser Fassung steht in `selection.json`
und jedem Bericht; weicht sie ab (Konstante geändert ohne neue Fassung), bricht `test`/`followup` ab. Die
Nachmessung prüft 8.–21.12. nach §7.2 (Tage: 11 von 14, „ohne einzelnen Tag" über alle 14 Tage) und **verweigert
vor dem 22.12.2026**. Erst sie erlaubt die Beschriftung „bestätigt".

### 7.5 Zusatzauswertung ohne Einfluss: Startabstand

Für die gewählte bzw. geprüfte Zelle werden Δ_A und Δ_B bei 15 min zusätzlich getrennt nach Startabstand
**unter 1 ATR** und **ab 1 ATR** berichtet (Schwelle vorab: ungefähr der Median der Anzahlen aus §13). Grund: Ein
Kurs, der bis zur Erkennung schon weit weggelaufen ist, könnte im echten Markt selbst etwas vorhersagen. Diese
Aufteilung hat **keinen Einfluss** auf Auswahl und Entscheidung; sie zeigt nur, ob ein Ergebnis an einer Hälfte hängt.
**Bei einem Bestehen ist sie mitzulesen:** Im Gegen-Placebo des Reviewers (§9) entstand Δ_A ≈ +7 pp allein aus
Kursschwung, wenn „nachgeladen" nur mit dem Startabstand zusammenhing.

### 7.6 Placebo: prüft die Methode selbst

Rein synthetische Irrfahrt-Tage laufen durch den **echten** Ablauf (Ereignisbildung, Rollen, Entclusterung, Zielgröße,
Kontrollen; `evaluateSymDay`). „Nachschub" wird zufällig zugeteilt, absichtlich abhängig vom Startabstand (der Fall,
der in Fassung 1 zur Verzerrung führte). Ohne Vorhersagekraft müssen Δ_A und Δ_B in allen Horizonten bei 0 liegen.
Voller Lauf: `node apps/refill/scripts/calib-placebo.ts` (1 500 Tage, 600 Episoden je Tag, ≈ 70–85 s); in der
Unit-Suite eine verkleinerte Fassung (120 Tage, |Δ| ≤ 3 Standardfehler). Ergebnis des vollen Laufs (Fassung 3,
Prozentpunkte ± Standardfehler über Tage):

| Zelle | Horizont | Ereignisse | A | Ereignisse mit B | Haltquote Ereignis | Δ_A | Δ_B |
|---|---|---|---|---|---|---|---|
| s0.001-v0.1-k1-x0.25 | 5 min | 96 713 | 32 846 | 65 993 | 50,05 % | +0,14 ± 0,32 | +0,08 ± 0,23 |
| | 15 min | 61 438 | 27 484 | 41 111 | 49,88 % | +0,19 ± 0,36 | −0,07 ± 0,31 |
| | 60 min | 23 608 | 16 177 | 15 427 | 49,80 % | −0,05 ± 0,51 | −0,30 ± 0,50 |
| s0.001-v0.1-k1-x0.5 | 5 min | 136 190 | 70 926 | 96 231 | 50,12 % | +0,27 ± 0,23 | +0,41 ± 0,20 |
| | 15 min | 75 344 | 49 985 | 52 152 | 49,93 % | +0,17 ± 0,28 | +0,09 ± 0,28 |
| | 60 min | 25 348 | 21 628 | 17 063 | 49,91 % | +0,23 ± 0,47 | +0,39 ± 0,51 |

Anforderung |Δ| ≤ 1,5 pp: erfüllt (größter Wert 0,41 pp; höchstens ≈ 2 Standardfehler, bei 12 Werten erwartbar).
Zum Vergleich die Varianten aus §5, die Zukunftswissen benutzen: Δ_B bis −2 pp bzw. +4 pp in demselben Placebo.

### 7.7 Güte: wie wahrscheinlich ist „bestanden"?

Überschlag per Simulation (`node apps/refill/scripts/calib-power.ts`, synthetische Zählungen: 4 Prüftage × 2 Symbole,
Kontrollen wahr 50 %, Refill 50 % + δ, Tag-zu-Tag-Schwankung je 3 pp; 300 Simulationen je Feld). Anteil bestanden
nach §7.2:

| Fallzahlen je Symbol-Tag (Ereignisse / A / Ereignisse mit B) | δ = 0 | δ = 5 pp | δ = 7 pp | δ = 10 pp |
|---|---|---|---|---|
| an den Mindestzahlen (20 / 10 / 10) | 1 % | 8 % | 16 % | 24 % |
| mittel (50 / 35 / 25) | 1 % | 26 % | 44 % | 67 % |
| hoch (90 / 50 / 35) – **nach §13 nicht erreichbar** | 1 % | 28 % | 64 % | 84 % |

Realistisch liegt die Fallzahl zwischen „an den Mindestzahlen" und „mittel" (nach §13 höchstens etwa 77 gezählte
Ereignisse und 35 Ereignisse mit B je Symbol-Tag): bei einem echten Vorteil von 5–7 pp also **etwa 8–44 %** Chance
zu bestehen. Die Simulation ist **eher günstig**: Nebenhorizonte wie der Hauptwert, B-Fälle unabhängig (tatsächlich
teilen sich oft mehrere Ereignisse dieselbe Rückkehr, §5) und B neutral bei 50 % (unter Kursstruktur eher nicht,
§9). Echte Werte liegen eher darunter.

Bei reinem Zufall besteht die Regel in etwa 1 % der Fälle – sie schützt gut vor Fehlalarm. Dafür ist sie streng:
**„kein Standard ableitbar" ist auch bei einem echten, mäßigen Unterschied (5–7 Prozentpunkte) das wahrscheinlichere
Ergebnis**, erst recht bei wenigen Fällen. Die Mindestzahlen (20 Ereignisse, je 10 Kontrollfälle je Symbol-Tag) sind
Untergrenzen, tragen allein aber kein Urteil über 5 pp. Nach den Anzahlen aus §13 erreichen nur Zellen am oberen
Ende die Mindestzahl an B-Fällen: **„kein Standard" kann allein an zu wenigen Vergleichsfällen in B liegen** – das
ist dann keine Aussage über den Nachschub.

### 7.8 Prüfung jeder Auswahlregel auf Zukunftswissen

| Regel | benutzt nur, was zum Messbeginn des Falls feststeht? |
|---|---|
| Ereignisbildung, Erkennung + 91 s | ja – jede anschließbare Episode ist bis dahin beendet und erkannt |
| Rolle Refill / Kontrolle A (Größe, V0, G ≥ V0, N, Preis hält) | ja – Episodenwerte bis 1 s nach Episodenende, Kurs bis zur Erkennung, Volumen/ATR davor |
| Entclusterung | ja – ein Fall zählt, wenn der zuletzt gezählte Fall (früherer Messbeginn) mindestens H zurückliegt |
| Mitternachts-Ausschluss | ja – hängt nur von der Uhrzeit der Erkennung ab |
| Kontrolle B | ja seit Fassung 3 – nur spätere Berührungen, in Zeitfolge mit eigenem Münzwurf, nur schon erkannte Ereignisse sortieren aus; ihr Ereignis liegt in ihrer Vergangenheit |
| Mindestzahlen, Wählbarkeit | betreffen ganze Zellen, nicht einzelne Fälle; Zählung „entschieden" hängt vom Ergebnis ab, gilt aber für alle Gruppen gleich |
| Schichten ohne A (für Δ_A nicht verglichen) | auf Ebene der Schicht; abhängig davon, ob A-Fälle entschieden sind – wie oben |
| „offen" nicht in der Quote | für alle Gruppen gleich; Anteile werden berichtet |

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
- Geprüft ist **der erste Marker je Horizontlänge** an einem Coin (Entclusterung, §7), nicht jeder Marker: folgen
  im Chart mehrere Marker innerhalb von 15 min, sagt das Ergebnis über die späteren nichts.
- Die Güte ist begrenzt (§7.7): „kein Standard" heißt nicht „kein Effekt".
- **Die Haltquote allein sagt nichts, und Δ_A allein auch nicht.** Gegen-Placebo des Reviewers (synthetische Kurse
  mit Struktur, echter Ablauf, je 300 Tage, Zelle s0.001-v0.1-k1-x0.5, 15 min; Skript `review-r2/counter.ts`, nicht
  im Repo): Bei **Kursschwung** (langsam wechselnde Drift) liegt die Haltquote aller Gruppen bei ≈ 65 %, und wenn
  „nachgeladen" nur mit dem Startabstand zusammenhängt, erreicht **Δ_A +7,2 ± 0,6 pp** ohne jede Wirkung des
  Nachschubs (5/60 min: +8,6 / +6,8). Δ_B blieb in allen Szenarien ≤ 0 (bis −4,1 ± 0,7 pp bei Kursschwung,
  −1,5 ± 0,5 bei Rückkehr zum Mittel); Schwankungs-Cluster und Trendtage verfälschten nichts (|Δ| ≤ 1,1 pp). Deshalb
  zählen **nur beide Kontrollen zusammen**: die Und-Verknüpfung verhinderte dort den Fehlalarm. Δ_B ist unter
  Struktur aber nicht neutral – das kostet Trennschärfe, nicht Sicherheit. Eine Struktur, die beide Δ fälschlich
  positiv macht, wurde nicht gefunden, ist mit vier Szenarien aber nicht ausgeschlossen.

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
das Beispiel. **Kontrolle B:** Ab 11:02:12 (Ende des 60-min-Fensters) werden die Sekunden, in denen bei 89 998,5
gehandelt wurde, der Reihe nach durchgegangen; z. B. 12:40:05 gewinnt den Münzwurf, bis 12:42:12 war dort kein
Refill-Ereignis dieser Zelle erkannt und der Kurs hielt → Erkennung nach derselben Wartezeit (127 s) um 12:42:12,
gemessen ab dem Kurs dort. Δ_B vergleicht alle gezählten Refill-Ereignisse mit allen solchen Ziehungen.

**Entscheidungsbeispiel (erfunden):** Refill 58 %, A 50 %, B 51 % → Δ_A = 8, Δ_B = 7 Prozentpunkte; unteres Ende
+2 bzw. +1 → Abstand und Unsicherheit erfüllt; dazu müssen Anzahl, Kontrollen, beide Symbole, Tage, „ohne
einzelnen Tag" und Nebenhorizonte stimmen. Läge das untere Ende bei −1 → „kein Standard ableitbar".

## 11. Ausgaben und Exit-Codes

`report.md` (Kennzahlen je Symbol-Tag, je Zelle Marker/24 h, Ereignisse, A, gezählte Fälle, Ereignisse mit B,
Ziehungen, ohne vollen Horizont, Startabstände; ab `tune` Quoten, Δ mit Intervall, Konsistenz, Auswahl bzw.
Entscheidung, Zusatzauswertung §7.5, Prüfsumme der Konstanten), `cells.csv`, `tech.json`, bei `tune`
`selection.json`; Protokoll `~/.cache/orderflow-binance/state/refill-calib-protocol.jsonl`.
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
# Methodenprüfung (rein synthetisch, jederzeit): Placebo §7.6, Güte §7.7
node apps/refill/scripts/calib-placebo.ts
node apps/refill/scripts/calib-power.ts
```

Laufzeit (Mac): Blindlauf 15 s für 4 Symbol-Tage (3.12./6.12.), ≈ 0,7 GB; Bootstrap aller 24 Zellen × 3 Horizonte
× 10 000 auf synthetischen Zählern 8,6 s; volles Placebo ≈ 70 s; Güte-Simulation ≈ 10 s. Für 8 Symbol-Tage grob
40 s erwartet.

## 13. Was vor dem Einfrieren gesehen wurde (vollständig)

- Anzahlen im Blindlauf auf 3.12./6.12. (Episoden, Ereignisse, Kontrollen, Ausschlüsse, Laufzeit) – Grundlage der
  Rasterwahl (§4).
- In Fassung 1 wurde einmal `tune` auf 3.12./6.12. **gerechnet** (für die Laufzeit), mit Ausgabe nach `/dev/null`;
  Bericht, Auswahl und Exit-Code wurden nicht angesehen, das Ausgabeverzeichnis ungelesen gelöscht. Es betrifft nur
  Einstelltage.
- Der Reviewer hat auf BTC 3.12. und ETH 6.12. nur **Eingangsgrößen bis zur Erkennung** gezählt (Skript
  `review-r2/offset.ts`, nicht im Repo): mittlerer Startabstand in Halte-Richtung ≈ 0,3–0,6 ATR je Gruppe und der
  Anteil G < V0 (Kontrolle A 39–75 %, Ereignisse 0–5 %). Daraus folgten die symmetrische Zielgröße und G ≥ V0.
- Nach den Änderungen von Fassung 2 erneut nur Anzahlen (Blindlauf, 4 Symbol-Tage): Marker je 24 h 4–718 je Zelle;
  gezählte Refill-Ereignisse bei 15 min 15–309, Kontrolle A 24–200; ohne vollen Horizont 0; mittlerer Startabstand
  Refill 0,85–1,28 ATR, A 0,72–0,94 (nur Kennzahl). Raster unverändert.
- Fassung 3 (Kontrolle B neu): Anzahlen der Ereignisse mit Ziehungen bei 15 min erst 1–78 (Münzwurf 20 %, bis 3 h),
  daraufhin – nur wegen der Anzahl – Münzwurf 50 % und bis 6 h: **5–139** je Zelle über 4 Symbol-Tage. Alles
  andere unverändert. Placebo und Güte sind rein synthetisch (keine echten Kurse, keine echten Episoden).
- Die vorläufigen Marker sind seit R3 für **alle** Tage im Chart sichtbar. Ein Eindruck aus dem Chart ist keine
  Messung und hat nichts hier bestimmt, lässt sich für die Prüftage aber nicht ausschließen. Deshalb ist die
  **Nachmessung 8.–21.12.** die eigentlich unberührte Prüfung.

## 14. Danach

Besteht §7.2, kommt die Einstellung als **zusätzlicher, wählbarer Modus „kalibriert"** neben die unveränderten
manuellen Regler; **„manuell" bleibt Standard**. Ob „kalibriert" je Standard wird, ist eine spätere, ausdrückliche
Entscheidung des Nutzers. Besteht §7.2 nicht, bleibt alles, wie es ist.

**Änderungsprotokoll.** Einfrieren am 2026-12-08 (nur Text, Fassung bleibt `r2-prereg-3`, Prüfsumme der Konstanten
unverändert): Einfrierstand im Kopf; §5 Kontrolle B als späterer Wiedertest beschrieben (Gedächtnis der Stufe,
Anlaufrichtung, geteilte Rückkehr, Pooling ohne Umrechnung, Wirkung des Münzwurfs); §7.7 realistische Spanne 8–44 %,
Zeile „hoch" als nicht erreichbar, günstige Annahmen, „kein Standard" auch wegen zu weniger B-Fälle; §9/§7.5
Gegen-Placebo (Δ_A allein aus Kursschwung, Und-Verknüpfung schützt); Protokollort und `OF_RELEASE_DIR`; drei
Textkorrekturen (§4 Fassungsbezug, §5 „vier Varianten", §7.6 Laufzeit).

`r2-prereg-3` gegenüber `-2` (nach Nachreview): Kontrolle B sortiert nur noch wegen schon
erkannter Ereignisse aus, zieht nur Berührungen **nach** dem Messfenster des Ereignisses, in Zeitfolge mit eigenem
Münzwurf (50 %, bis 6 h), und Δ_B vergleicht alle gezählten Ereignisse mit B (keine Paarung) – alles, um
Zukunftswissen zu vermeiden (§5, §7.8); Placebo über den echten Ablauf mit Anforderung |Δ| ≤ 1,5 pp (§7.6);
Konsistenz je Kalendertag 3 von 4 (Nachmessung 11 von 14) statt je Symbol-Tag; feste Nenner (Soll-Tage) für
Anzahl, Kontrollen und Konsistenz; Protokoll an festem Ort, „nicht auswertbar" verbraucht keinen Lauf, Nachmessung
erst ab 22.12., Prüfsumme aller Konstanten; Güte offen genannt (§7.7); Zusatzauswertung nach Startabstand (§7.5);
„erster Marker je Horizontlänge" in §0/§9.

`r2-prereg-2` gegenüber `-1` (vor dem Einfrieren, nach Review): Zielgröße symmetrisch um den Kurs bei
Messbeginn statt um die Stufe (sonst lag die Nullerwartung je nach Startabstand bei 57–65 % statt 50 %, mechanisch
bis ≈ 6 Prozentpunkte zugunsten der Ereignisse); G ≥ V0 für Ereignisse und Kontrolle A; Erkennung + 61 s; keine
Höchstdauer; Messfenster nie über Mitternacht; Kontrolle B ohne gemeinsames Messfenster und gepaart nur über
entschiedene Fälle; Entclusterung; Konsistenz-, Kontroll- und „ohne einzelnen Tag"-Regel; „nicht auswertbar" hart
geprüft; Auswahldatei und Einmaligkeit; Nachmessung fest 8.–21.12.

## Nachträge

(keine)
