"use client";

import { createContext } from "react";

/**
 * Gesetzt, wenn die Kasse als Reiter „Kundengeld“ in der Seite Geld steht:
 * Firma kommt aus dem Kopf der Seite Geld, die Kasse zeigt dann keinen eigenen
 * Kopf. Ohne Kontext (Kasse allein) bleibt alles wie bisher.
 */
export const GeldKontext = createContext<{ firma: string } | null>(null);
