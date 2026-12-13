import { db } from "@/db";
import { apiKeys } from "@/db/schema";
import { eq, and, isNull } from "drizzle-orm";
import { createHash, randomBytes } from "crypto";
import { readApiKeyScopes, scopesMitGeld } from "@/lib/api-key-scopes";

function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function generateApiKey(): string {
  const bytes = randomBytes(24);
  return `oc_sk_${bytes.toString("hex")}`;
}

export async function createApiKey(
  workspaceId: string,
  userId: string,
  options: { name: string; scopes?: string[]; expiresAt?: Date }
) {
  const fullKey = generateApiKey();
  const keyHash = hashKey(fullKey);
  const keyPrefix = fullKey.slice(0, 14) + "...";

  const [created] = await db
    .insert(apiKeys)
    .values({
      keyPrefix,
      keyHash,
      name: options.name,
      workspaceId,
      userId,
      // Array, not JSON.stringify. The jsonb encoder serializes once.
      // Stringifying first stored a jsonb string ("[\"*\"]") and left new
      // read-only keys dependent on the reader unwrapping that string.
      // Omitted scopes stay full access (`["*"]`). `[]` is stored as-is
      // and is also full access. Existing rows are not rewritten.
      scopes: options.scopes ?? ["*"],
      expiresAt: options.expiresAt ?? null,
    })
    .returning();

  return {
    id: created.id,
    key: fullKey,
    keyPrefix,
    name: created.name,
    scopes: readApiKeyScopes(created.scopes),
    expiresAt: created.expiresAt,
    createdAt: created.createdAt,
  };
}

export async function listApiKeys(workspaceId: string) {
  const keys = await db
    .select({
      id: apiKeys.id,
      keyPrefix: apiKeys.keyPrefix,
      name: apiKeys.name,
      scopes: apiKeys.scopes,
      expiresAt: apiKeys.expiresAt,
      lastUsedAt: apiKeys.lastUsedAt,
      createdAt: apiKeys.createdAt,
    })
    .from(apiKeys)
    .where(and(eq(apiKeys.workspaceId, workspaceId), isNull(apiKeys.revokedAt)))
    .orderBy(apiKeys.createdAt);

  return keys.map((k) => ({
    ...k,
    scopes: readApiKeyScopes(k.scopes),
  }));
}

export async function revokeApiKey(keyId: string, workspaceId: string) {
  const result = await db
    .update(apiKeys)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(apiKeys.id, keyId),
        eq(apiKeys.workspaceId, workspaceId),
        isNull(apiKeys.revokedAt)
      )
    )
    .returning({ id: apiKeys.id });

  return result.length > 0;
}

/**
 * Haken „Lohn und Geld“ an einem bestehenden Schlüssel setzen oder entfernen
 * (Sperre W2). Schlüsselwert, Hash und Typ (voll oder nur lesen) bleiben, nur
 * der Scope „geld“ kommt dazu oder fällt weg. Nur lebende Schlüssel dieses
 * Workspace; sonst `null`. Wer das darf, prüft die Route (nur Menschen, Admin).
 */
export async function setzeApiKeyGeld(keyId: string, workspaceId: string, geld: boolean) {
  return db.transaction(async (tx) => {
    const [alt] = await tx
      .select({ scopes: apiKeys.scopes })
      .from(apiKeys)
      .where(and(eq(apiKeys.id, keyId), eq(apiKeys.workspaceId, workspaceId), isNull(apiKeys.revokedAt)))
      .for("update")
      .limit(1);
    if (!alt) return null;
    const [neu] = await tx
      .update(apiKeys)
      // Array, nicht JSON.stringify: der jsonb-Encoder serialisiert einmal.
      .set({ scopes: scopesMitGeld(alt.scopes, geld) })
      .where(and(eq(apiKeys.id, keyId), eq(apiKeys.workspaceId, workspaceId), isNull(apiKeys.revokedAt)))
      .returning({
        id: apiKeys.id,
        keyPrefix: apiKeys.keyPrefix,
        name: apiKeys.name,
        scopes: apiKeys.scopes,
        expiresAt: apiKeys.expiresAt,
        lastUsedAt: apiKeys.lastUsedAt,
        createdAt: apiKeys.createdAt,
      });
    return neu ? { ...neu, scopes: readApiKeyScopes(neu.scopes) } : null;
  });
}
