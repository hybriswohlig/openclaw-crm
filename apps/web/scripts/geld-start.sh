#!/usr/bin/env bash
# Livegang Lohn und Geld: Geldorte, Spritgeld je Firma und Übertrag der Altsalden im Mitarbeiterkonto.
#   Lesen (Standard, schreibt nichts):  bash geld-start.sh
#   Schreiben:                          SCHREIBEN=j bash geld-start.sh
#   Optional:  STICHTAG=JJJJ-MM-TT  OHNE_UEBERTRAG=j  WORKSPACE=<id>  FIRMA_KOTTKE=<id>  FIRMA_CEYLAN=<id>
# Holt die Produktions-Datenbank selbst aus Vercel (wie ausgaben-sixt.sh) und löscht die
# Zwischendatei sofort wieder. Ohne Platzhalter, ohne Rückfragen. Hält bei jedem Fehler an.
set -euo pipefail

CRM="$HOME/Projects/openclaw-crm"
abbruch() { echo "ABBRUCH: $*"; exit 1; }

# So hat der Inhaber das Skript aufgerufen (für den Hinweis am Ende der Lesephase).
SELBST="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"

# Skript aus dem Arbeitsbaum feat/lohn-geld-p1a; nach dem Merge aus dem Hauptordner.
WEB=""
for KANDIDAT in "$CRM/.worktrees/lohn-p1a/apps/web" "$CRM/apps/web"; do
  if [ -f "$KANDIDAT/scripts/geld-start.ts" ] && [ -x "$KANDIDAT/node_modules/.bin/tsx" ]; then WEB="$KANDIDAT"; break; fi
done
[ -n "$WEB" ] || abbruch "scripts/geld-start.ts (mit node_modules) nicht gefunden. Bitte Claude Bescheid sagen."

# Vercel-CLI: installiert oder per npx (Login aus ~/Library/Application Support/com.vercel.cli wird mitbenutzt).
if command -v vercel >/dev/null; then VERCEL=(vercel)
elif command -v npx >/dev/null; then VERCEL=(npx -y vercel@latest); echo "Vercel-CLI nicht installiert, nehme npx vercel (erster Lauf lädt kurz) …"
else abbruch "Weder Vercel-CLI noch npx gefunden."; fi

TMPENV="$(mktemp -t crm-env)"
trap 'rm -f "$TMPENV"' EXIT
PULL_LOG="$(mktemp -t crm-pull)"
(cd "$CRM/apps/web" && "${VERCEL[@]}" env pull "$TMPENV" --environment=production --yes >"$PULL_LOG" 2>&1) || { echo "vercel env pull meldete:"; tail -5 "$PULL_LOG" | grep -viE "postgres|://" || true; }
rm -f "$PULL_LOG"
URL=""
for KEY in DATABASE_URL_UNPOOLED POSTGRES_URL_NON_POOLING DATABASE_URL; do
  URL="$(grep -E "^$KEY=" "$TMPENV" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '"'"'"'' || true)"
  [ -n "$URL" ] && break
done
rm -f "$TMPENV"
[ -n "$URL" ] || abbruch "Keine CRM-Datenbank-Adresse aus Vercel (Production) bekommen. Ist 'vercel login' aktiv?"

HOST="$(printf '%s' "$URL" | sed -E 's#^[a-z]+://[^@]*@([^/:?]+).*#\1#')"
echo "Datenbank: $HOST (Production, $KEY) · Skript: $WEB/scripts/geld-start.ts"
if [ "${SCHREIBEN:-}" = "j" ]; then echo "Modus: SCHREIBEN"; else echo "Modus: nur LESEN"; fi

cd "$WEB"
env DATABASE_URL="$URL" NODE_ENV=production \
  SCHREIBEN="${SCHREIBEN:-}" STICHTAG="${STICHTAG:-}" OHNE_UEBERTRAG="${OHNE_UEBERTRAG:-}" \
  WORKSPACE="${WORKSPACE:-}" FIRMA_KOTTKE="${FIRMA_KOTTKE:-}" FIRMA_CEYLAN="${FIRMA_CEYLAN:-}" \
  GELD_START_AUFRUF="bash $SELBST" \
  ./node_modules/.bin/tsx scripts/geld-start.ts
