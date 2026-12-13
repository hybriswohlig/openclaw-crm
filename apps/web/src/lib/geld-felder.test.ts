import { describe, expect, it } from "vitest";
import {
  darfLohnJePersonSehen,
  firmenDetailsOhneLohnJePerson,
  gewinnOhneLohnJePerson,
  mitarbeiterOhneLohnfelder,
  uebersichtOhneLohnJePerson,
} from "./geld-felder";

/** Fixwelle W2 und W3: Lohn und Konto je Person und Privates fehlen für Schlüssel ohne „Lohn und Geld“, Summen bleiben. */
describe("darfLohnJePersonSehen", () => {
  it("Cookie immer, Schlüssel nur mit Scope", () => {
    expect(darfLohnJePersonSehen({ authMethod: "cookie" })).toBe(true);
    expect(darfLohnJePersonSehen({ authMethod: undefined })).toBe(true);
    expect(darfLohnJePersonSehen({ authMethod: "api_key", apiKeyGeld: true })).toBe(true);
    expect(darfLohnJePersonSehen({ authMethod: "api_key", apiKeyGeld: false })).toBe(false);
    expect(darfLohnJePersonSehen({ authMethod: "api_key" })).toBe(false);
  });
});

describe("Felder weglassen", () => {
  it("Übersicht: ohne employeeBalances und privateTransactions, Summen und Firmen bleiben", () => {
    const o = {
      summary: { totalEmployeeCosts: 300, totalPrivateEinlagen: 50 },
      expensesByCategory: { fuel: 10 },
      employeeBalances: [{ name: "Ada", total: 300 }],
      deals: [{ dealRecordId: "d1", costs: 310 }],
      companyBreakdown: [{ companyId: "c1", employeeCosts: 300, privateEinlagen: 50 }],
      privateTransactions: [{ id: "p1", amount: 50, fromPartner: "Dario" }],
      series: [1],
    };
    expect(uebersichtOhneLohnJePerson(o)).toEqual({
      summary: o.summary,
      expensesByCategory: o.expensesByCategory,
      deals: o.deals,
      companyBreakdown: o.companyBreakdown,
      series: o.series,
    });
  });

  it("Firmendetails: ohne Person je Zeile und Privates, Quersubvention nur Ausgaben", () => {
    const d = {
      summary: { employeeCosts: 300, privateEinlagen: 50, crossSubsidyIn: 80 },
      incomeByDeal: [],
      expensesByCategory: [],
      expenseEntries: [{ id: "e1" }],
      employeeCostsByPerson: [{ employeeName: "Ada", total: 300 }],
      employeeEntries: [{ id: "l1", employeeName: "Ada" }],
      privateEntries: [{ id: "p1" }],
      crossSubsidyInEntries: [
        { id: "x1", kind: "expense" as const, label: "Diesel" },
        { id: "x2", kind: "employee" as const, label: "Ada (Lohn)" },
      ],
    };
    expect(firmenDetailsOhneLohnJePerson(d)).toEqual({
      summary: d.summary,
      incomeByDeal: [],
      expensesByCategory: [],
      expenseEntries: [{ id: "e1" }],
      crossSubsidyInEntries: [{ id: "x1", kind: "expense", label: "Diesel" }],
    });
  });

  it("Gewinn: Personalkosten als Summe, ohne byPerson", () => {
    const g = {
      revenue: 1000,
      costs: { expenses: { total: 100, byCategory: {} }, employees: { total: 300, byPerson: [{ name: "Ada", total: 300 }] }, total: 400 },
      profit: 600,
      margin: 60,
    };
    expect(gewinnOhneLohnJePerson(g)).toEqual({
      revenue: 1000,
      costs: { expenses: { total: 100, byCategory: {} }, employees: { total: 300 }, total: 400 },
      profit: 600,
      margin: 60,
    });
  });

  it("Mitarbeiter: ohne Sätze, Lohnart, Pauschale und Saldo, Rest bleibt", () => {
    expect(
      mitarbeiterOhneLohnfelder({
        id: "m1",
        name: "Ada",
        hourlyRate: "20.00",
        rateWorkCents: 2000,
        rateDriveCents: 1500,
        lohnart: "stunden",
        pauschaleCents: null,
        saldoTotal: 30,
        active: true,
      })
    ).toEqual({ id: "m1", name: "Ada", active: true });
  });
});

describe("Nachtrag: Sitzung über MCP", () => {
  it("Cookie mit MCP-Kopf sieht Lohn je Person nicht", () => {
    expect(darfLohnJePersonSehen({ authMethod: "cookie", ueberMcp: true })).toBe(false);
    expect(darfLohnJePersonSehen({ authMethod: "cookie", ueberMcp: false })).toBe(true);
  });
});
