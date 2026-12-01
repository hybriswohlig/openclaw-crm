import { describe, expect, it } from "vitest";
import { ADRESSE_FOLGT } from "./kalkulation-p15";
import { adresseEcht, adresseFolgtEinsetzen, angabenFehlenText, angabenLink, fehlendeVpsAngaben, jobFehlerText, kvRouteOffen } from "./dokument-angaben";

describe("fehlendeVpsAngaben", () => {
  it("Kundenanschrift und Nachname sind Pflicht", () => {
    expect(fehlendeVpsAngaben({ kunde: { nachname: "Muster", adresse: "Hauptstr. 1, 72218 Wildberg" } })).toEqual([]);
    expect(fehlendeVpsAngaben({ kunde: { nachname: "Muster" } })).toEqual(["auszug"]);
    expect(fehlendeVpsAngaben({ kunde: { nachname: " ", adresse: "—" } })).toEqual(["kundenname", "auszug"]);
    expect(fehlendeVpsAngaben({})).toEqual(["kundenname", "auszug"]);
  });

  it("Text der Sperre", () => {
    expect(angabenFehlenText("KV", ["auszug"])).toBe("KV nicht erstellt: Kundenanschrift fehlt. Angaben ergänzen.");
    expect(angabenFehlenText("RE", ["kundenname", "auszug"])).toBe(
      "Rechnung nicht erstellt: Kundenname fehlt, Kundenanschrift fehlt. Angaben ergänzen."
    );
  });
});

describe("jobFehlerText", () => {
  it("Viktoria: aus dem Skill-Abbruch wird ein verständlicher Satz", () => {
    expect(jobFehlerText("skill exited with code 2. stderr tail: Kundenanschrift fehlt.", "KV")).toEqual({
      text: "KV nicht erstellt: Kundenanschrift fehlt.",
      angabenFehlen: true,
    });
  });

  it("bekannte Felder der Vorlage", () => {
    expect(jobFehlerText("skill exited with code 2. stderr tail: ValueError: Umzug.von.Adresse fehlt", "AB").text).toBe(
      "AB nicht erstellt: Auszugsadresse fehlt."
    );
    expect(jobFehlerText("skill exited with code 2. stderr tail: kunde.nachname fehlt", "RE").text).toBe(
      "Rechnung nicht erstellt: Kundenname fehlt."
    );
  });

  it("Traceback: die letzte Zeile ohne Fehlerklasse zählt", () => {
    const roh = 'skill exited with code 1. stderr tail: Traceback (most recent call last):\n  File "x.py", line 3\nRuntimeError: Vorlage nicht gefunden.';
    expect(jobFehlerText(roh, "KV")).toEqual({ text: "KV nicht erstellt: Vorlage nicht gefunden.", angabenFehlen: false });
  });

  it("nur Gründe, die man in der Akte beheben kann, bekommen den Link (Review M5)", () => {
    expect(jobFehlerText("skill exited with code 2. stderr tail: Telefon fehlt", "KV")).toEqual({
      text: "KV nicht erstellt: Telefon fehlt.",
      angabenFehlen: false,
    });
    expect(jobFehlerText("skill exited with code 2. stderr tail: Preis fehlt", "AB").angabenFehlen).toBe(false);
    expect(jobFehlerText("skill exited with code 2. stderr tail: Vorlage fehlt", "KV").angabenFehlen).toBe(false);
    // Fälligkeitsdatum ist nicht das Umzugsdatum.
    expect(jobFehlerText("skill exited with code 2. stderr tail: Fälligkeitsdatum fehlt", "RE")).toEqual({
      text: "Rechnung nicht erstellt: Fälligkeitsdatum fehlt.",
      angabenFehlen: false,
    });
    expect(jobFehlerText("skill exited with code 2. stderr tail: Umzugsdatum fehlt", "AB")).toEqual({
      text: "AB nicht erstellt: Umzugsdatum fehlt.",
      angabenFehlen: true,
    });
    expect(jobFehlerText("RE nicht erstellt: Preis fehlt.", "RE").angabenFehlen).toBe(false);
    expect(jobFehlerText("Rechnung nicht erstellt: Kundenname fehlt, Kundenanschrift fehlt. Angaben ergänzen.", "RE").angabenFehlen).toBe(true);
  });

  it("abgelaufen, leer und schon übersetzte Texte", () => {
    expect(jobFehlerText("abgelaufen", "KV").text).toBe("KV nicht erstellt: Der Job hat zu lange gedauert. Bitte neu erstellen.");
    expect(jobFehlerText(null, "AB")).toEqual({ text: "AB nicht erstellt.", angabenFehlen: false });
    expect(jobFehlerText("KV nicht erstellt: Kundenanschrift fehlt. Angaben ergänzen.", "KV").angabenFehlen).toBe(true);
    expect(jobFehlerText("Verbindung verloren", "KV").text).toBe("KV nicht erstellt: Verbindung verloren.");
  });

  it("Entrümpelung: gleiche Adressen blockieren nicht, VPS-Meldungen werden übersetzt", () => {
    const gleich = { kunde: { nachname: "Muster", adresse: "Lindenweg 3, 70563 Stuttgart" }, auftrag: { strecke_von: "Lindenweg 3, 70563 Stuttgart", strecke_nach: "Lindenweg 3, 70563 Stuttgart" } };
    expect(fehlendeVpsAngaben({ ...gleich, document_details: { serviceType: "clearance" } })).toEqual([]);
    expect(fehlendeVpsAngaben({ ...gleich, service_type: "clearance" })).toEqual([]);
    expect(fehlendeVpsAngaben({ ...gleich, document_details: { serviceType: "move" } })).toEqual(["einzug_gleich"]);
    expect(adresseEcht(ADRESSE_FOLGT)).toBe(false);
    expect(adresseEcht("—")).toBe(false);
    expect(
      fehlendeVpsAngaben({
        kunde: { nachname: "Muster", adresse: ADRESSE_FOLGT },
        auftrag: { strecke_von: ADRESSE_FOLGT, strecke_nach: ADRESSE_FOLGT },
      })
    ).toEqual(["auszug"]);
    expect(jobFehlerText("skill exited with code 2. stderr tail: Einsatzort fehlt.", "KV")).toEqual({
      text: "KV nicht erstellt: Einsatzort fehlt.",
      angabenFehlen: true,
    });
    expect(jobFehlerText("skill exited with code 2. stderr tail: Termin der Entrümpelung: gültiges Datum JJJJ-MM-TT erforderlich.", "AB")).toEqual({
      text: "AB nicht erstellt: Termin der Entrümpelung fehlt oder ist ungültig.",
      angabenFehlen: true,
    });
    // Meldung der VPS-Vorlage beim Umzug („Umzug.to.Adresse fehlt.“) war bisher nicht übersetzt.
    expect(jobFehlerText("skill exited with code 2. stderr tail: Umzug.to.Adresse fehlt.", "KV").text).toBe("KV nicht erstellt: Einzugsadresse fehlt.");
    expect(jobFehlerText("skill exited with code 2. stderr tail: Umzug.from.Adresse fehlt.", "KV").text).toBe("KV nicht erstellt: Auszugsadresse fehlt.");
  });

  it("Link in die Akte", () => {
    expect(angabenLink("deal 1")).toBe("/app/leads/deal%201?angaben=1");
  });
});

describe("Adresse folgt", () => {
  it("setzt nur die leere Seite und kopiert die andere Straße nicht", () => {
    const r = adresseFolgtEinsetzen({
      kunde: { nachname: "Muster" },
      auftrag: { strecke_von: "Königstr. 1, 70173 Stuttgart" },
    });
    const auftrag = r.auftrag as { strecke_von: string; strecke_nach: string };
    const kunde = r.kunde as { adresse: string };
    expect(auftrag.strecke_von).toBe("Königstr. 1, 70173 Stuttgart");
    expect(auftrag.strecke_nach).toBe(ADRESSE_FOLGT);
    expect(kunde.adresse).toBe(ADRESSE_FOLGT);
  });

  it("Entrümpelung bekommt kein Ziel", () => {
    const r = adresseFolgtEinsetzen({
      kunde: { adresse: "Hauptstr. 1" },
      auftrag: {},
      document_details: { serviceType: "clearance" },
    });
    expect((r.auftrag as { strecke_nach?: string }).strecke_nach).toBeUndefined();
    expect(kvRouteOffen({ auftrag: { strecke_von: "Hauptstr. 1" }, document_details: { serviceType: "clearance" } })).toEqual({
      beladen: false,
      entladen: false,
    });
  });

  it("ohne auftrag gilt die Entladeadresse nicht als fehlend", () => {
    expect(kvRouteOffen({ kunde: { adresse: "Hauptstr. 1" } })).toEqual({ beladen: false, entladen: false });
    expect(kvRouteOffen({ kunde: {}, auftrag: { strecke_von: "Hauptstr. 1" } })).toEqual({ beladen: false, entladen: true });
  });
});
