import { describe, expect, it, vi } from "vitest";
import { ADRESSE_FOLGT } from "@/lib/kalkulation-p15";
import type { RechnerAnfrage } from "@/services/rechner/eingabe";
import { kvDruckAdresse, lageDerAdresse, mitOrtsstrecke, ortsPaar, ORT_OHNE_STRASSE, ortFuerGeocode, type OrtsKm } from "./ortsstrecke";

describe("Ort ohne Straße", () => {
  it("Unterreichenbach und Unterhaugstett sind Orte, keine Straßen", () => {
    expect(lageDerAdresse("Unterreichenbach")).toEqual({ lage: "ort", route: "Unterreichenbach", ort: "Unterreichenbach" });
    expect(lageDerAdresse("75389 Unterreichenbach")).toMatchObject({ lage: "ort", ort: "Unterreichenbach" });
    expect(lageDerAdresse("Königstr. 1, 70173 Stuttgart").lage).toBe("genau");
    expect(lageDerAdresse(ADRESSE_FOLGT).lage).toBe("keine");
    expect(lageDerAdresse("").lage).toBe("keine");
  });

  it("Paar von Ort zu Ort, nicht bei fehlendem Ziel und nicht bei zwei Straßen", () => {
    expect(ortsPaar({ auftragsart: "umzug", von_adresse: "Unterreichenbach", nach_adresse: "Unterhaugstett" })).toEqual({
      von: "Unterreichenbach",
      nach: "Unterhaugstett",
      vonOrt: "Unterreichenbach",
      nachOrt: "Unterhaugstett",
    });
    expect(ortsPaar({ auftragsart: "umzug", von_adresse: "75389 Unterreichenbach", nach_adresse: "75385 Unterhaugstett" })?.vonOrt).toBe(
      "Unterreichenbach"
    );
    expect(ortsPaar({ auftragsart: "umzug", von_adresse: "Unterreichenbach" } satisfies RechnerAnfrage)).toBeNull();
    expect(ortsPaar({ auftragsart: "umzug", von_adresse: "Königstr. 1, 70173 Stuttgart", nach_adresse: "Gartenweg 2, 71032 Böblingen" })).toBeNull();
    expect(ortsPaar({ auftragsart: "entruempelung", von_adresse: "Unterreichenbach" })).toBeNull();
  });

  it("Strecke von Ortsmitte zu Ortsmitte ersetzt 0 km", async () => {
    const strecke = vi.fn(async () => ({ km: 18.36, minuten: 22.4 }));
    const anfrage = await mitOrtsstrecke(
      { auftragsart: "umzug", von_adresse: "Unterreichenbach", nach_adresse: "Unterhaugstett" },
      strecke,
      false
    );
    expect(strecke).toHaveBeenCalledWith(ortFuerGeocode("Unterreichenbach"), ortFuerGeocode("Unterhaugstett"));
    expect(anfrage.strecke_km).toBe("18.4");
    expect(anfrage.strecke_min).toBe("22");
  });

  it("eine gesetzte Kilometer-Vorgabe und eine fehlende Entfernung bleiben stehen", async () => {
    const strecke = vi.fn(async (): Promise<OrtsKm | null> => ({ km: 18, minuten: 20 }));
    const basis = { auftragsart: "umzug", von_adresse: "Unterreichenbach", nach_adresse: "Unterhaugstett", strecke_km: "9" };
    expect(await mitOrtsstrecke(basis, strecke, true)).toBe(basis);
    expect(strecke).not.toHaveBeenCalled();
    strecke.mockResolvedValueOnce(null);
    const ohne = await mitOrtsstrecke(
      { auftragsart: "umzug", von_adresse: "Unterreichenbach", nach_adresse: "Unterhaugstett" },
      strecke,
      false
    );
    expect(ohne.strecke_km).toBeUndefined();
  });

  it("der KV druckt nur den Ort, keine Straße und keine erfundene Adresse", () => {
    expect(kvDruckAdresse("Unterreichenbach")).toBe("Unterreichenbach");
    expect(kvDruckAdresse("75389 Unterreichenbach")).toBe("Unterreichenbach");
    expect(kvDruckAdresse("Königstr. 1, 70173 Stuttgart")).toBe("Königstr. 1, 70173 Stuttgart");
    expect(kvDruckAdresse(ADRESSE_FOLGT)).toBe(ADRESSE_FOLGT);
    expect(kvDruckAdresse("Unterreichenbach")).not.toMatch(/\d/);
    expect(ORT_OHNE_STRASSE).toBe("Ort, keine genaue Adresse");
  });
});
