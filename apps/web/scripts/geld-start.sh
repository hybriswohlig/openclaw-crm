#!/usr/bin/env bash
# Livegang Lohn und Geld: Geldorte, Spritgeld je Firma und Übertrag der Altsalden im Mitarbeiterkonto.
#   Lesen (Standard, schreibt nichts):  bash geld-start.sh
#   Schreiben: den Befehl nehmen, den die Lesephase am Ende druckt (mit PLAN=… und STICHTAG=…).
#   Optional:  STICHTAG=JJJJ-MM-TT  OHNE_UEBERTRAG=j  ABWEICHUNG_OK=j  WORKSPACE=<id>  FIRMA_KOTTKE=<id>  FIRMA_CEYLAN=<id>
# Holt die Produktions-Datenbank selbst aus Vercel (wie ausgaben-sixt.sh) und löscht die
# Zwischendateien sofort wieder. Ohne Platzhalter, ohne Rückfragen. Hält bei jedem Fehler an.
# Die Datenbank-Adresse wird nie gedruckt und nie als Argument übergeben (nur als Umgebung).
set +x
set -euo pipefail

CRM="$HOME/Projects/openclaw-crm"
abbruch() { echo "ABBRUCH: $*"; exit 1; }

TMPENV=""
PULL_LOG=""
aufraeumen() {
  if [ -n "$TMPENV" ]; then rm -f "$TMPENV"; fi
  if [ -n "$PULL_LOG" ]; then rm -f "$PULL_LOG"; fi
}
trap aufraeumen EXIT
trap 'aufraeumen; exit 130' INT
trap 'aufraeumen; exit 143' TERM

# Host aus der Adresse, ohne je etwas anderes aus ihr auszugeben. Gibt bei allem,
# was nicht eindeutig passt, nichts aus und endet mit 1. Host = Teil nach dem
# LETZTEN „@“ vor Pfad, Abfrage und Port (ein „@“ im Passwort landet so nie im Host).
host_aus_url() {
  local u="$1" rest vorne hostteil host
  case "$u" in
    postgres://*|postgresql://*) ;;
    *) return 1 ;;
  esac
  rest="${u#*://}"
  vorne="${rest%%\?*}"
  vorne="${vorne%%#*}"
  # Ein „@“ erst hinter „?“ oder „#“: unklar, lieber nichts drucken.
  case "$rest" in *@*) case "$vorne" in *@*) ;; *) return 1 ;; esac ;; esac
  hostteil="${vorne##*@}"
  hostteil="${hostteil%%/*}"
  host="${hostteil%%:*}"
  case "$host" in
    ''|*[!A-Za-z0-9.-]*) return 1 ;;
  esac
  printf '%s' "$host"
}

# So hat der Inhaber das Skript aufgerufen (für die Befehle am Ende der Lesephase).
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
PULL_LOG="$(mktemp -t crm-pull)"
(cd "$CRM/apps/web" && "${VERCEL[@]}" env pull "$TMPENV" --environment=production --yes >"$PULL_LOG" 2>&1) || {
  echo "vercel env pull meldete:"
  tail -5 "$PULL_LOG" | grep -viE "postgres|://|password|passwort|secret|token" || true
}
rm -f "$PULL_LOG"; PULL_LOG=""

URL=""
GEFUNDEN=""
for KEY in DATABASE_URL_UNPOOLED POSTGRES_URL_NON_POOLING DATABASE_URL; do
  URL="$(grep -E "^$KEY=" "$TMPENV" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '"'"'"'' || true)"
  if [ -n "$URL" ]; then GEFUNDEN="$KEY"; break; fi
done
rm -f "$TMPENV"; TMPENV=""
[ -n "$URL" ] || abbruch "Keine CRM-Datenbank-Adresse aus Vercel (Production) bekommen. Ist 'vercel login' aktiv?"

HOST=""
if ! HOST="$(host_aus_url "$URL")"; then
  echo "Datenbank: (Adresse nicht lesbar)"
  abbruch "Die Datenbank-Adresse aus Vercel ($GEFUNDEN) hat eine unerwartete Form. Bitte Claude Bescheid sagen."
fi
echo "Datenbank: $HOST (Production, $GEFUNDEN) · Skript: $WEB/scripts/geld-start.ts"
if [ "$GEFUNDEN" = "DATABASE_URL" ]; then echo "Hinweis: nur die gepoolte Adresse gefunden ($GEFUNDEN)."; fi
if [ "${SCHREIBEN:-}" = "j" ]; then echo "Modus: SCHREIBEN"; else echo "Modus: nur LESEN"; fi

cd "$WEB"
# Adresse nur als Umgebung des Kindprozesses (nicht als Argument, nicht über env).
DATABASE_URL="$URL" NODE_ENV=production \
  SCHREIBEN="${SCHREIBEN:-}" PLAN="${PLAN:-}" STICHTAG="${STICHTAG:-}" OHNE_UEBERTRAG="${OHNE_UEBERTRAG:-}" \
  ABWEICHUNG_OK="${ABWEICHUNG_OK:-}" WORKSPACE="${WORKSPACE:-}" FIRMA_KOTTKE="${FIRMA_KOTTKE:-}" FIRMA_CEYLAN="${FIRMA_CEYLAN:-}" \
  GELD_START_SKRIPT="$SELBST" \
  ./node_modules/.bin/tsx scripts/geld-start.ts
