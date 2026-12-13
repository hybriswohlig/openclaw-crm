import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Wächter „nur Mensch“: Wer im API-Code prüft, ob ein Mensch fragt, nimmt
 * `istMensch(ctx)` aus `@/lib/ist-mensch` (Cookie-Sitzung und nicht über MCP).
 * Ein direkter Vergleich von `authMethod` mit "cookie" oder "api_key" lässt
 * einen Bot durch, der sich über MCP mit E-Mail und Passwort anmeldet. Dieser
 * Test sucht solche Vergleiche (beide Werte, `===`/`!==`/`==`/`!=`, beide
 * Reihenfolgen) unter `src/app/api` und in den gemeinsamen Routen-Vorläufen
 * und lässt nur die Ausnahmen unten zu, jede mit Grund.
 */
const SRC = path.join(__dirname, "..");
const API = path.join(SRC, "app", "api");

/** Gemeinsame Vorläufe außerhalb von `src/app/api`, die Routen als Nur-Mensch-Sperre nutzen. */
const VORLAEUFE = [
  "lib/einsatz-route.ts",
  "lib/kv-editor-route.ts",
  "lib/verschickt-sperre.ts",
  "lib/kalkulation-versionen-antwort.ts",
];

/**
 * Erlaubte direkte Vergleiche: Datei (relativ zu `src`) → Grund. Jeder Eintrag
 * muss noch einen Treffer haben, sonst ist er veraltet und fliegt raus.
 */
const AUSNAHMEN: Record<string, string> = {
  "app/api/mcp/route.ts":
    "geld: ctx.authMethod === \"api_key\" && ctx.apiKeyGeld: Freigabe der Geld-Werkzeuge nur für Schlüssel mit Scope. " +
    "Keine Nur-Mensch-Sperre; eine Sitzung (mit oder ohne MCP) bekommt die Werkzeuge nie.",
};

const VERGLEICH = [
  /authMethod\s*[!=]==?\s*["'`](?:cookie|api_key)["'`]/g,
  /["'`](?:cookie|api_key)["'`]\s*[!=]==?\s*[\w.?]*authMethod\b/g,
];

function tsDateien(wurzel: string): string[] {
  const dateien: string[] = [];
  const lauf = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = path.join(d, n);
      if (statSync(p).isDirectory()) lauf(p);
      else if (/\.tsx?$/.test(n) && !/\.test\.tsx?$/.test(n)) dateien.push(p);
    }
  };
  lauf(wurzel);
  return dateien;
}

function treffer(text: string): string[] {
  return VERGLEICH.flatMap((rx) => [...text.matchAll(rx)].map((m) => m[0]));
}

const DATEIEN = [...tsDateien(API), ...VORLAEUFE.map((rel) => path.join(SRC, rel))];
const FUNDE = new Map(
  DATEIEN.map((d) => [path.relative(SRC, d).split(path.sep).join("/"), treffer(readFileSync(d, "utf8"))] as const).filter(
    ([, t]) => t.length > 0
  )
);

describe("Wächter: Nur-Mensch-Prüfungen über istMensch, nicht über authMethod", () => {
  it("kein direkter authMethod-Vergleich mit \"cookie\" oder \"api_key\" außer den geführten Ausnahmen", () => {
    const ungefuehrt = [...FUNDE.entries()]
      .filter(([datei]) => !(datei in AUSNAHMEN))
      .map(([datei, t]) => `${datei}: ${t.join(" | ")}`);
    expect(ungefuehrt, "Nimm istMensch(ctx) aus @/lib/ist-mensch oder führe die Stelle mit Grund in AUSNAHMEN").toEqual([]);
  });

  it("jede Ausnahme hat einen Grund und trifft noch etwas (sonst veraltet)", () => {
    for (const [datei, grund] of Object.entries(AUSNAHMEN)) {
      expect(grund.trim().length, datei).toBeGreaterThan(20);
      expect(FUNDE.get(datei)?.length ?? 0, `${datei} hat keinen Treffer mehr; Ausnahme streichen`).toBeGreaterThan(0);
    }
  });

  it("Wächter erkennt die Schreibweisen (sonst prüft er nichts)", () => {
    expect(treffer('if (ctx.authMethod !== "cookie") return x;')).toHaveLength(1);
    expect(treffer("if (ctx.authMethod === 'api_key') return x;")).toHaveLength(1);
    expect(treffer('if (v.ctx.authMethod != "api_key") y();')).toHaveLength(1);
    expect(treffer('const a = "cookie" === ctx?.authMethod;')).toHaveLength(1);
    expect(treffer("if (!istMensch(ctx)) return x;")).toHaveLength(0);
    expect(treffer("authMethod: ctx.authMethod,")).toHaveLength(0);
    // Die Vorläufe gibt es noch (sonst prüft die Liste ins Leere).
    for (const rel of VORLAEUFE) expect(readFileSync(path.join(SRC, rel), "utf8")).toMatch(/istMensch\(/);
    expect(DATEIEN.length).toBeGreaterThan(100);
  });
});
