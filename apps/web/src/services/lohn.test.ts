import { describe, expect, it, vi } from "vitest";

// Nur die reine Funktion; die Datenbank wird nie angefasst.
vi.mock("@/db", () => ({ db: {} }));

import { stempelMinuten } from "./lohn";

const t = (hhmm: string) => new Date(`2026-12-01T${hhmm}:00Z`);

describe("stempelMinuten", () => {
  it("summiert abgeschlossene Einträge abzüglich Pause", () => {
    expect(
      stempelMinuten([
        { startAt: t("08:00"), endAt: t("12:00"), breakMinutes: 30 },
        { startAt: t("13:00"), endAt: t("15:10"), breakMinutes: 0 },
      ])
    ).toBe(340);
  });

  it("offener Eintrag zählt nicht", () => {
    expect(
      stempelMinuten([
        { startAt: t("08:00"), endAt: t("09:00"), breakMinutes: 0 },
        { startAt: t("10:00"), endAt: null, breakMinutes: 0 },
      ])
    ).toBe(60);
  });

  it("nur offene Einträge → null", () => {
    expect(stempelMinuten([{ startAt: t("08:00"), endAt: null, breakMinutes: 0 }])).toBeNull();
    expect(stempelMinuten([])).toBeNull();
  });

  it("Pause länger als Dauer → 0 für diesen Eintrag", () => {
    expect(stempelMinuten([{ startAt: t("08:00"), endAt: t("08:20"), breakMinutes: 45 }])).toBe(0);
    expect(
      stempelMinuten([
        { startAt: t("08:00"), endAt: t("08:20"), breakMinutes: 45 },
        { startAt: t("09:00"), endAt: t("10:00"), breakMinutes: 0 },
      ])
    ).toBe(60);
  });

  it("rundet auf ganze Minuten", () => {
    expect(stempelMinuten([{ startAt: new Date("2026-12-01T08:00:00Z"), endAt: new Date("2026-12-01T08:10:40Z"), breakMinutes: 0 }])).toBe(11);
  });
});
