#!/usr/bin/env bash
# Sixt zusammenführen (Lohn P1b): die sieben Ausgaben K-A-2026-0057 bis 0063 (890 €) werden
# EINE Ausgabe mit sieben Anteilen. Alte Zeilen bekommen je eine Gegenbuchung, nichts wird gelöscht.
#   Lesen (Standard, schreibt nichts):  bash sixt-zusammenfuehren.sh
#   Schreiben: den Befehl nehmen, den die Lesephase am Ende druckt (mit PLAN=…).
#   Optional:  ZAHLENDE_FIRMA=<firmaId>  WORKSPACE=<id>
# Holt die Produktions-Datenbank selbst aus Vercel (wie geld-start.sh) und löscht die
# Zwischendateien sofort wieder. Ohne Platzhalter, ohne Rückfragen. Hält bei jedem Fehler an.
# Die Datenbank-Adresse wird nie gedruckt und nie als Argument übergeben (nur als Umgebung).
# Geschrieben wird nur über die direkte (ungepoolte) Adresse; lesen geht auch gepoolt.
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

# Code aus dem Ordner, in dem dieses Skript liegt (apps/web/scripts → apps/web), nie aus einem
# anderen Arbeitsbaum: so läuft immer der Stand, aus dem der Inhaber das Skript aufruft.
WEB="$(cd "$(dirname "$0")/.." && pwd)"
if [ ! -f "$WEB/scripts/sixt-zusammenfuehren.ts" ] || [ ! -x "$WEB/node_modules/.bin/tsx" ]; then
  abbruch "Neben diesem Skript fehlt scripts/sixt-zusammenfuehren.ts oder node_modules ($WEB). Bitte Claude Bescheid sagen."
fi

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
HOST="$(printf '%s' "$HOST" | tr '[:upper:]' '[:lower:]')"
echo "Datenbank: $HOST (Production, $GEFUNDEN) · Skript: $WEB/scripts/sixt-zusammenfuehren.ts"

# Gepoolt ist eine Adresse, deren Host „-pooler“ trägt (PgBouncer bei Neon). Der Name des
# Schlüssels sagt darüber nichts: in Vercel liegt oft nur DATABASE_URL, und die kann direkt sein.
# Zeigt sie auf den Pooler, nimmt das Skript die direkte Adresse desselben Rechners: bei Neon
# ist das derselbe Host ohne „-pooler“. Ersetzt wird nur im Host, also hinter dem letzten „@“.
GEPOOLT=""
case "$HOST" in
  *-pooler.*)
    KOPF="${URL%@*}"
    ENDE="${URL##*@}"
    case "$ENDE" in
      *-pooler.*)
        URL="$KOPF@${ENDE/-pooler./.}"
        if NEUHOST="$(host_aus_url "$URL")" && [ -n "$NEUHOST" ]; then
          NEUHOST="$(printf '%s' "$NEUHOST" | tr '[:upper:]' '[:lower:]')"
          case "$NEUHOST" in
            *-pooler*) GEPOOLT="j" ;;
            *) echo "Hinweis: $GEFUNDEN zeigt auf den Pooler. Nehme die direkte Adresse: $NEUHOST"; HOST="$NEUHOST" ;;
          esac
        else
          GEPOOLT="j"
        fi
        ;;
      *) GEPOOLT="j" ;;
    esac
    ;;
  *-pooler*) GEPOOLT="j" ;;
esac
if [ -n "$GEPOOLT" ]; then echo "Hinweis: nur eine gepoolte Adresse gefunden ($GEFUNDEN)."; fi

# Schreibmodus wie im Skript: SCHREIBEN ohne Rand, Groß/klein egal, gleich „j“.
SCHREIBMODUS=""
SCHREIBEN_NORM="$(printf '%s' "${SCHREIBEN:-}" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
if [ "$SCHREIBEN_NORM" = "j" ]; then SCHREIBMODUS="j"; fi
if [ -n "$SCHREIBMODUS" ]; then echo "Modus: SCHREIBEN"; else echo "Modus: nur LESEN"; fi
if [ -n "$SCHREIBMODUS" ] && [ -n "$GEPOOLT" ]; then
  abbruch "Zum Schreiben braucht das Skript die direkte Datenbank-Adresse (nicht die gepoolte). Nichts geschrieben. Bitte Claude Bescheid sagen."
fi

cd "$WEB"
# Adresse nur als Umgebung des Kindprozesses (nicht als Argument, nicht über env).
DATABASE_URL="$URL" NODE_ENV=production \
  SCHREIBEN="${SCHREIBEN:-}" PLAN="${PLAN:-}" ZAHLENDE_FIRMA="${ZAHLENDE_FIRMA:-}" WORKSPACE="${WORKSPACE:-}" \
  SIXT_SKRIPT="$SELBST" \
  ./node_modules/.bin/tsx scripts/sixt-zusammenfuehren.ts
