import { describe, expect, it } from "vitest";
import sharp from "sharp";
import {
  PDF_MAX_KANTE,
  PDF_MAX_SEITEN,
  PDF_MAX_SEITEN_BYTES,
  auswahlAufloesen,
  istFotoQuelle,
  istPdfMime,
  parseFotoId,
  pdfSeitenId,
  pdfSeitenName,
  pdfSeitenRastern,
  zeilenErweitern,
} from "./pdf-seiten";

/** Minimales PDF mit einer farbigen Fläche je Seite, ohne pdf-lib. */
function pdfMitSeiten(farben: Array<[number, number, number]>, breite = 240, hoehe = 320): Uint8Array {
  const chunks: Buffer[] = [];
  let len = 0;
  const offsets: number[] = [];
  const add = (s: string) => {
    const b = Buffer.from(s, "latin1");
    chunks.push(b);
    len += b.length;
  };
  const obj = (n: number, body: string) => {
    offsets[n] = len;
    add(`${n} 0 obj\n${body}\nendobj\n`);
  };
  add("%PDF-1.4\n");
  const kids: number[] = [];
  const pageObjs: { page: number; content: number; stream: string }[] = [];
  let next = 3;
  for (const [r, g, b] of farben) {
    const stream = `${r} ${g} ${b} rg\n0 0 ${breite} ${hoehe} re\nf\n`;
    pageObjs.push({ page: next, content: next + 1, stream });
    kids.push(next);
    next += 2;
  }
  obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  obj(2, `<< /Type /Pages /Count ${farben.length} /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] >>`);
  for (const p of pageObjs) {
    obj(
      p.page,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${breite} ${hoehe}] /Contents ${p.content} 0 R /Resources << /ProcSet [/PDF] >> >>`,
    );
    obj(p.content, `<< /Length ${Buffer.byteLength(p.stream, "latin1")} >>\nstream\n${p.stream}endstream`);
  }
  const startxref = len;
  const count = next - 1;
  let xref = `xref\n0 ${count + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= count; i++) xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  add(xref);
  add(`trailer\n<< /Size ${count + 1} /Root 1 0 R >>\nstartxref\n${startxref}\n%%EOF\n`);
  return new Uint8Array(Buffer.concat(chunks));
}

describe("PDF-Mime und Seiten-Ids", () => {
  it("erkennt PDF und Bild, kein Video", () => {
    expect(istPdfMime("application/pdf")).toBe(true);
    expect(istPdfMime("application/pdf; charset=binary")).toBe(true);
    expect(istPdfMime("application/x-pdf")).toBe(true);
    expect(istPdfMime("APPLICATION/PDF")).toBe(true);
    expect(istFotoQuelle("image/jpeg")).toBe(true);
    expect(istFotoQuelle("image/jpg")).toBe(true);
    expect(istFotoQuelle("application/pdf")).toBe(true);
    expect(istFotoQuelle("video/mp4")).toBe(false);
    expect(istFotoQuelle("application/octet-stream")).toBe(false);
  });

  it("benennt Seiten mit Dateiname und Seite", () => {
    expect(pdfSeitenName("Wohnzimmer.pdf", 2)).toBe("Wohnzimmer.pdf · Seite 2");
    expect(pdfSeitenName("  ", 1)).toBe("PDF · Seite 1");
  });

  it("löst Anhang- und Seiten-Ids auf", () => {
    expect(parseFotoId("att_1")).toEqual({ attachmentId: "att_1", seite: null });
    expect(parseFotoId(pdfSeitenId("att_1", 3))).toEqual({ attachmentId: "att_1", seite: 3 });
    expect(parseFotoId("att_1~p0")).toEqual({ attachmentId: "att_1~p0", seite: null });
    expect(auswahlAufloesen(["img", pdfSeitenId("pdf", 1), pdfSeitenId("pdf", 2), "pdf"])).toEqual(
      new Map<string, Set<number> | null>([
        ["img", null],
        ["pdf", null],
      ]),
    );
    const nur = auswahlAufloesen([pdfSeitenId("pdf", 2)]);
    expect(nur.get("pdf")).toEqual(new Set([2]));
  });
});

describe("pdfSeitenRastern", () => {
  it("rastert jede Seite als JPEG unter der Kanten- und Größengrenze", async () => {
    const bytes = pdfMitSeiten(
      [
        [0.9, 0.1, 0.1],
        [0.1, 0.2, 0.8],
      ],
    );
    const vorher = Buffer.from(bytes);
    const r = await pdfSeitenRastern(bytes);
    expect(Buffer.from(bytes).equals(vorher)).toBe(true);
    expect(r.gekappt).toBe(false);
    expect(r.seiten).toHaveLength(2);
    expect(r.seiten.map((s) => s.seite)).toEqual([1, 2]);
    for (const s of r.seiten) {
      expect(s.mimeType).toBe("image/jpeg");
      expect([...s.bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
      expect(s.bytes.byteLength).toBeLessThanOrEqual(PDF_MAX_SEITEN_BYTES);
      expect(Math.max(s.width, s.height)).toBeLessThanOrEqual(PDF_MAX_KANTE);
      expect(Math.max(s.width, s.height)).toBeGreaterThan(0);
    }
    expect(Buffer.compare(r.seiten[0]!.bytes, r.seiten[1]!.bytes)).not.toBe(0);
  });

  it("kappt die Seitenzahl und die lange Kante", async () => {
    const r = await pdfSeitenRastern(pdfMitSeiten([[0.2, 0.7, 0.2], [0.2, 0.2, 0.2], [0.7, 0.7, 0.1]], 2000, 3000), {
      maxSeiten: 2,
      maxKante: 640,
    });
    expect(r.gekappt).toBe(true);
    expect(r.seiten).toHaveLength(2);
    expect(Math.max(r.seiten[0]!.width, r.seiten[0]!.height)).toBeLessThanOrEqual(640);
    const meta = await sharp(r.seiten[0]!.bytes).metadata();
    expect(meta.format).toBe("jpeg");
  });

  it("liefert bei Bytes, die kein PDF sind, keine Seiten", async () => {
    const r = await pdfSeitenRastern(new Uint8Array(Buffer.from("kein pdf")));
    expect(r.seiten).toEqual([]);
    expect(r.gekappt).toBe(false);
  });

  it("hält die Standardgrenze, damit ein Lauf nicht dutzende Seiten zeichnet", () => {
    expect(PDF_MAX_SEITEN).toBeLessThanOrEqual(8);
    expect(PDF_MAX_KANTE).toBeLessThanOrEqual(1600);
  });
});

describe("zeilenErweitern", () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
  const pdf = Buffer.from("%PDF-1.4").toString("base64");
  const bild = { id: "img", fileName: "kueche.jpg", mimeType: "image/jpeg", fileSize: 4, fileContent: jpeg };
  const datei = { id: "pdf", fileName: "Wohnzimmer.pdf", mimeType: "application/pdf", fileSize: 8, fileContent: pdf };
  const seiten = new Map([
    [
      "pdf",
      [
        { page: 1, fileName: "Wohnzimmer.pdf · Seite 1", mimeType: "image/jpeg", fileSize: 4, fileContent: jpeg },
        { page: 2, fileName: "Wohnzimmer.pdf · Seite 2", mimeType: "image/jpeg", fileSize: 4, fileContent: jpeg },
      ],
    ],
  ]);

  it("ersetzt ein PDF durch JPEG-Seiten und lässt das Roh-PDF weg", () => {
    const out = zeilenErweitern([datei, bild, { ...datei, id: "vid", mimeType: "video/mp4", fileName: "a.mp4" }], seiten, null);
    expect(out.map((z) => z.mimeType)).toEqual(["image/jpeg", "image/jpeg", "image/jpeg"]);
    expect(out.map((z) => z.fileName)).toEqual(["Wohnzimmer.pdf · Seite 1", "Wohnzimmer.pdf · Seite 2", "kueche.jpg"]);
    expect(out.every((z) => z.fileContent !== pdf)).toBe(true);
    expect(out[0]).toMatchObject({ id: "pdf~p1", quellId: "pdf", seite: 1, label: "Wohnzimmer.pdf · Seite 1" });
    expect(out[2]).toMatchObject({ id: "img", quellId: "img", seite: null });
  });

  it("nimmt bei einer Seiten-Auswahl nur diese Seite", () => {
    const out = zeilenErweitern([datei, bild], seiten, auswahlAufloesen(["pdf~p2"]));
    expect(out.map((z) => z.id)).toEqual(["pdf~p2"]);
  });
});
