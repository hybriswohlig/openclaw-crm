import { describe, expect, it, vi } from "vitest";
import { pdfSeitenMitSpeicher, tabelleFehlt, type CacheStand, type PdfSeitenSpeicher } from "./pdf-seiten-cache";
import type { PdfRasterErgebnis } from "./pdf-seiten";

function speicher(): PdfSeitenSpeicher & { staende: CacheStand[]; geschrieben: number } {
  const staende: CacheStand[] = ["leer"];
  let geschrieben = 0;
  let cache: CacheStand = "leer";
  return {
    staende,
    get geschrieben() {
      return geschrieben;
    },
    async lesen() {
      staende.push(cache);
      return cache;
    },
    async schreiben(_id, seiten) {
      geschrieben++;
      cache = seiten.map(({ width: _w, height: _h, ...s }) => s);
    },
  };
}

const anhang = {
  id: "pdf",
  fileName: "Sofa.pdf",
  mimeType: "application/pdf",
  fileContent: Buffer.from("%PDF").toString("base64"),
};

const raster: PdfRasterErgebnis = {
  gekappt: false,
  seiten: [{
    seite: 1,
    mimeType: "image/jpeg",
    bytes: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    width: 10,
    height: 20,
  }],
};

describe("pdfSeitenMitSpeicher", () => {
  it("rastert einmal und liest danach den Cache", async () => {
    const rastern = vi.fn(async () => raster);
    const s = speicher();
    const erst = await pdfSeitenMitSpeicher(anhang, s, rastern);
    const nochmal = await pdfSeitenMitSpeicher(anhang, s, rastern);
    expect(erst.map((x) => x.fileName)).toEqual(["Sofa.pdf · Seite 1"]);
    expect(erst[0]!.fileContent).toBe(raster.seiten[0]!.bytes.toString("base64"));
    expect(nochmal).toEqual(erst);
    expect(rastern).toHaveBeenCalledTimes(1);
    expect(s.geschrieben).toBe(1);
  });

  it("speichert ein leeres Ergebnis, damit ein kaputtes PDF nicht jedes Mal neu läuft", async () => {
    const rastern = vi.fn(async (): Promise<PdfRasterErgebnis> => ({ seiten: [], gekappt: false }));
    const s = speicher();
    expect(await pdfSeitenMitSpeicher(anhang, s, rastern)).toEqual([]);
    expect(await pdfSeitenMitSpeicher(anhang, s, rastern)).toEqual([]);
    expect(rastern).toHaveBeenCalledTimes(1);
  });

  it("rastert ohne Speicher, wenn die Tabelle fehlt", async () => {
    const rastern = vi.fn(async () => raster);
    const s: PdfSeitenSpeicher = {
      lesen: async () => "fehlt",
      schreiben: async () => {
        throw new Error("soll nicht schreiben");
      },
    };
    const seiten = await pdfSeitenMitSpeicher(anhang, s, rastern);
    expect(seiten).toHaveLength(1);
    expect(rastern).toHaveBeenCalledTimes(1);
  });

  it("lässt Bilder unangetastet", async () => {
    const rastern = vi.fn(async () => raster);
    const s = speicher();
    expect(await pdfSeitenMitSpeicher({ ...anhang, mimeType: "image/jpeg" }, s, rastern)).toEqual([]);
    expect(rastern).not.toHaveBeenCalled();
  });
});

describe("tabelleFehlt", () => {
  it("erkennt die fehlende Cache-Tabelle", () => {
    expect(tabelleFehlt(Object.assign(new Error("relation missing"), { code: "42P01" }))).toBe(true);
    expect(tabelleFehlt({ cause: { code: "42P01" } })).toBe(true);
    expect(tabelleFehlt(new Error("sonstwas"))).toBe(false);
  });
});
