"use client";

import { useState, useEffect } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Loader2, Plus, Trash2, Copy, Check, AlertTriangle } from "lucide-react";
import {
  API_KEY_FULL_SCOPES,
  API_KEY_GELD_SCOPE,
  API_KEY_READ_SCOPES,
  hasApiKeyScope,
  isReadOnlyApiKeyScopes,
} from "@/lib/api-key-scopes";

interface ApiKey {
  id: string;
  keyPrefix: string;
  name: string;
  scopes: string[];
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export default function ApiKeysPage() {
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // Create dialog
  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState("");
  const [access, setAccess] = useState<"full" | "read">("full");
  const [geld, setGeld] = useState(false);
  const [creating, setCreating] = useState(false);

  // Key reveal dialog
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // Revoke dialog
  const [revokeTarget, setRevokeTarget] = useState<ApiKey | null>(null);
  const [revoking, setRevoking] = useState(false);

  // Haken „Lohn und Geld“ an einem bestehenden Schlüssel
  const [geldTarget, setGeldTarget] = useState<{ key: ApiKey; geld: boolean } | null>(null);
  const [geldSaving, setGeldSaving] = useState(false);

  async function fetchKeys() {
    setLoading(true);
    try {
      const res = await fetch("/api/v1/api-keys");
      if (res.ok) {
        const data = await res.json();
        setKeys(data.data?.api_keys ?? []);
      }
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    fetchKeys();
  }, []);

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!newName.trim()) return;
    setCreating(true);
    setError("");
    try {
      const res = await fetch("/api/v1/api-keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: newName.trim(),
          scopes: [
            ...(access === "read" ? API_KEY_READ_SCOPES : API_KEY_FULL_SCOPES),
            ...(geld ? [API_KEY_GELD_SCOPE] : []),
          ],
        }),
      });
      if (res.ok) {
        const data = await res.json();
        setRevealedKey(data.data.key);
        setNewName("");
        setAccess("full");
        setGeld(false);
        setShowCreate(false);
        fetchKeys();
      } else {
        const data = await res.json();
        setError(data.error?.message ?? "API-Schlüssel konnte nicht erstellt werden");
      }
    } finally {
      setCreating(false);
    }
  }

  async function handleRevoke() {
    if (!revokeTarget) return;
    setRevoking(true);
    try {
      const res = await fetch(`/api/v1/api-keys/${revokeTarget.id}`, {
        method: "DELETE",
      });
      if (res.ok) {
        setKeys((prev) => prev.filter((k) => k.id !== revokeTarget.id));
        setRevokeTarget(null);
      } else {
        const data = await res.json();
        setError(data.error?.message ?? "API-Schlüssel konnte nicht widerrufen werden");
      }
    } finally {
      setRevoking(false);
    }
  }

  async function handleGeld() {
    if (!geldTarget) return;
    setGeldSaving(true);
    setError("");
    try {
      const res = await fetch(`/api/v1/api-keys/${geldTarget.key.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ geld: geldTarget.geld }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.data) {
        setKeys((prev) => prev.map((k) => (k.id === geldTarget.key.id ? { ...k, scopes: data.data.scopes } : k)));
        setGeldTarget(null);
      } else {
        setError(data?.error?.message ?? "Der Haken „Lohn und Geld“ konnte nicht geändert werden.");
        setGeldTarget(null);
      }
    } finally {
      setGeldSaving(false);
    }
  }

  function handleCopy() {
    if (revealedKey) {
      navigator.clipboard.writeText(revealedKey);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  }

  return (
    <div className="max-w-3xl">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-xl font-semibold">API-Schlüssel</h1>
          <p className="text-sm text-muted-foreground mt-1">
            API-Schlüssel für den programmatischen Zugriff verwalten. Die Schlüssel nutzen Bearer-Token-Authentifizierung.
          </p>
        </div>
        <Button
          onClick={() => {
            setAccess("full");
            setShowCreate(true);
          }}
        >
          <Plus className="mr-1 h-4 w-4" />
          Schlüssel erstellen
        </Button>
      </div>

      {error && (
        <div className="mb-4 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
          <button
            onClick={() => setError("")}
            className="ml-2 underline hover:no-underline"
          >
            schließen
          </button>
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center py-12">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      ) : (
        <div className="border rounded-lg overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b bg-muted/50">
                <th className="px-4 py-3 text-left font-medium">Name</th>
                <th className="px-4 py-3 text-left font-medium">Schlüssel</th>
                <th className="px-4 py-3 text-left font-medium">Erstellt</th>
                <th className="px-4 py-3 text-left font-medium">Zuletzt verwendet</th>
                <th className="px-4 py-3 text-left font-medium">Lohn und Geld</th>
                <th className="px-4 py-3 text-right font-medium">Aktionen</th>
              </tr>
            </thead>
            <tbody>
              {keys.map((key) => (
                <tr key={key.id} className="border-b last:border-0">
                  <td className="px-4 py-3">
                    <span className="font-medium">{key.name}</span>
                    <Badge
                      variant="outline"
                      className="ml-2 text-xs"
                      title={JSON.stringify(key.scopes)}
                    >
                      {isReadOnlyApiKeyScopes(key.scopes) ? "Nur lesen" : "Voller Zugriff"}
                    </Badge>
                    {hasApiKeyScope(key.scopes, API_KEY_GELD_SCOPE) && (
                      <Badge variant="outline" className="ml-2 text-xs">
                        Lohn und Geld
                      </Badge>
                    )}
                    {key.expiresAt && (
                      <Badge variant="outline" className="ml-2 text-xs">
                        Läuft ab am {new Date(key.expiresAt).toLocaleDateString("de-DE")}
                      </Badge>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    <code className="rounded bg-muted px-2 py-1 text-xs">
                      {key.keyPrefix}
                    </code>
                  </td>
                  <td className="px-4 py-3 text-muted-foreground">
                    {new Date(key.createdAt).toLocaleDateString("de-DE")}
                  </td>
                  <td className="px-4 py-3 text-muted-foreground">
                    {key.lastUsedAt
                      ? new Date(key.lastUsedAt).toLocaleDateString("de-DE")
                      : "Nie"}
                  </td>
                  <td className="px-4 py-3">
                    <label className="flex cursor-pointer items-center gap-2">
                      <input
                        type="checkbox"
                        checked={hasApiKeyScope(key.scopes, API_KEY_GELD_SCOPE)}
                        onChange={(e) => setGeldTarget({ key, geld: e.target.checked })}
                        aria-label={`Lohn und Geld für ${key.name}`}
                      />
                      <span className="text-muted-foreground">
                        {hasApiKeyScope(key.scopes, API_KEY_GELD_SCOPE) ? "an" : "aus"}
                      </span>
                    </label>
                  </td>
                  <td className="px-4 py-3 text-right">
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => setRevokeTarget(key)}
                      aria-label={`${key.name} widerrufen`}
                      className="h-8 w-8 text-muted-foreground hover:text-destructive"
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {keys.length === 0 && (
            <div className="px-4 py-8 text-center text-sm text-muted-foreground">
              Noch keine API-Schlüssel. Erstelle einen, um loszulegen.
            </div>
          )}
        </div>
      )}

      {/* Create dialog */}
      <Dialog open={showCreate} onOpenChange={setShowCreate}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>API-Schlüssel erstellen</DialogTitle>
            <DialogDescription>
              Erstelle einen neuen API-Schlüssel für den programmatischen Zugriff auf das CRM.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreate}>
            <div className="space-y-4 py-4">
              <div className="space-y-2">
                <Label htmlFor="key-name">Name</Label>
                <Input
                  id="key-name"
                  placeholder="z. B. Claude Agent, CI-Pipeline"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  autoFocus
                />
              </div>
              <fieldset className="space-y-2">
                <legend className="text-sm font-medium">Zugriff</legend>
                <label className="flex cursor-pointer items-start gap-3 rounded-md border p-3">
                  <input
                    type="radio"
                    name="key-access"
                    value="full"
                    checked={access === "full"}
                    onChange={() => setAccess("full")}
                    className="mt-1"
                  />
                  <span>
                    <span className="block text-sm font-medium">Voller Zugriff</span>
                    <span className="block text-xs text-muted-foreground">
                      Lesen und Schreiben. Standard für den MCP-Connector, OpenClaw und die WhatsApp-Brücke.
                    </span>
                  </span>
                </label>
                <label className="flex cursor-pointer items-start gap-3 rounded-md border p-3">
                  <input
                    type="radio"
                    name="key-access"
                    value="read"
                    checked={access === "read"}
                    onChange={() => setAccess("read")}
                    className="mt-1"
                  />
                  <span>
                    <span className="block text-sm font-medium">Nur lesen</span>
                    <span className="block text-xs text-muted-foreground">
                      Nur GET, HEAD und OPTIONS. Für Dashboards wie Hangar. Keine Änderungen an Daten.
                    </span>
                  </span>
                </label>
              </fieldset>
              <label className="flex cursor-pointer items-start gap-3 rounded-md border p-3">
                <input
                  type="checkbox"
                  name="key-geld"
                  checked={geld}
                  onChange={(e) => setGeld(e.target.checked)}
                  className="mt-1"
                />
                <span>
                  <span className="block text-sm font-medium">Lohn und Geld</span>
                  <span className="block text-xs text-muted-foreground">
                    Mitarbeiterkonten, Löhne, Geldorte, Bewegungen, Ausgaben und Privates. Mit vollem Zugriff darf
                    der Schlüssel auch buchen (Auszahlung, Lohn, Ausgabe, Umbuchung), mit „Nur lesen“ nur lesen. Ohne
                    diesen Haken bucht ein Schlüssel keine Ausgaben und sieht keine Löhne. Nur für Agenten, die
                    buchen sollen; nicht für die WhatsApp-Brücke. Lässt sich später in der Liste ändern.
                  </span>
                </span>
              </label>
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setShowCreate(false)}
              >
                Abbrechen
              </Button>
              <Button type="submit" disabled={creating || !newName.trim()}>
                {creating && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
                Erstellen
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Key reveal dialog */}
      <Dialog
        open={!!revealedKey}
        onOpenChange={() => {
          setRevealedKey(null);
          setCopied(false);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>API-Schlüssel erstellt</DialogTitle>
            <DialogDescription>
              Kopiere diesen Schlüssel jetzt. Er wird danach nicht mehr angezeigt.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="flex items-center gap-2 rounded-md border bg-muted p-3">
              <code className="flex-1 break-all text-sm">{revealedKey}</code>
              <Button
                variant="ghost"
                size="icon"
                onClick={handleCopy}
                className="h-8 w-8 shrink-0"
              >
                {copied ? (
                  <Check className="h-4 w-4 text-green-500" />
                ) : (
                  <Copy className="h-4 w-4" />
                )}
              </Button>
            </div>
            <div className="flex items-start gap-2 rounded-md border border-yellow-500/30 bg-yellow-500/10 p-3 text-sm">
              <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0 text-yellow-600" />
              <span>
                Bewahre diesen Schlüssel sicher auf. Er wird nicht erneut angezeigt. Verwendung
                als Bearer-Token: <code className="text-xs">Authorization: Bearer {"<key>"}</code>
              </span>
            </div>
          </div>
          <DialogFooter>
            <Button
              onClick={() => {
                setRevealedKey(null);
                setCopied(false);
              }}
            >
              Fertig
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Haken „Lohn und Geld“ bestätigen */}
      <Dialog open={!!geldTarget} onOpenChange={() => setGeldTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {geldTarget?.geld ? "Lohn und Geld einschalten" : "Lohn und Geld ausschalten"}
            </DialogTitle>
            <DialogDescription>
              {geldTarget?.geld
                ? isReadOnlyApiKeyScopes(geldTarget.key.scopes)
                  ? `„${geldTarget.key.name}“ darf dann Löhne, Mitarbeiterkonten, Geldorte und Privates lesen. Buchen kann er nicht, er ist nur zum Lesen.`
                  : `„${geldTarget?.key.name}“ darf dann Löhne, Mitarbeiterkonten, Geldorte und Privates sehen und Ausgaben, Auszahlungen und Buchungen anlegen.`
                : `„${geldTarget?.key.name}“ kann dann keine Ausgaben und Buchungen mehr anlegen und keine Löhne, Mitarbeiterkonten und Privates mehr sehen.`}{" "}
              Der Schlüssel selbst bleibt gleich, nichts muss neu eingetragen werden.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setGeldTarget(null)}>
              Abbrechen
            </Button>
            <Button onClick={handleGeld} disabled={geldSaving}>
              {geldSaving && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              {geldTarget?.geld ? "Einschalten" : "Ausschalten"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Revoke confirmation dialog */}
      <Dialog open={!!revokeTarget} onOpenChange={() => setRevokeTarget(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>API-Schlüssel widerrufen</DialogTitle>
            <DialogDescription>
              Soll &quot;{revokeTarget?.name}&quot; wirklich widerrufen werden? Anwendungen,
              die diesen Schlüssel verwenden, verlieren sofort den Zugriff.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRevokeTarget(null)}>
              Abbrechen
            </Button>
            <Button
              variant="destructive"
              onClick={handleRevoke}
              disabled={revoking}
            >
              {revoking && <Loader2 className="mr-1 h-4 w-4 animate-spin" />}
              Schlüssel widerrufen
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
