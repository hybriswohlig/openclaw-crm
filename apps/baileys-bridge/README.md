# Baileys bridge

In-house WhatsApp Web bridge for the CRM. One process, one socket per
in-house channel account. Deployment steps are in [DEPLOY.md](./DEPLOY.md).

## Control plane

Every `/accounts/*` route requires the header `X-Bridge-Secret` matching
`BRIDGE_SECRET`. `/healthz` does not. None of these routes send a WhatsApp
message except `POST /accounts/:id/send`.

| Method | Path | What it does |
|---|---|---|
| GET | `/healthz` | Process and socket status. |
| POST | `/accounts/:id/start` | Open the socket (QR if there is no session). |
| POST | `/accounts/:id/stop` | Close the socket. |
| POST | `/accounts/:id/reset` | Drop the session and start a fresh pair. Sets the history catch-up flag. |
| POST | `/accounts/:id/send` | Send a text or media message. |
| POST | `/accounts/:id/history-sync` | Pull older messages for one chat. Does not send. |

### `POST /accounts/:id/history-sync`

Asks the linked phone for up to 50 messages older than an anchor the CRM
already stored (`fetchMessageHistory`). The result is ingested on the same
history path as a pairing sync: window filter, dedupe on
`(conversation, externalMessageId)`, LID to phone mapping, and a bounded
media download (concurrency 2, 8 MB cap).

```bash
curl -sS -X POST "http://127.0.0.1:8787/accounts/$ACCOUNT_ID/history-sync" \
  -H "X-Bridge-Secret: $BRIDGE_SECRET" \
  -H "Content-Type: application/json" \
  -d '{
    "peerJid": "491511112233@s.whatsapp.net",
    "anchor": {
      "remoteJid": "491511112233@s.whatsapp.net",
      "id": "OLDEST_STORED_MESSAGE_ID",
      "fromMe": false,
      "timestampMs": 1700000000000
    }
  }'
```

WhatsApp often returns nothing. That is HTTP 200 with
`"empty": true` and `"reason": "whatsapp_returned_nothing"`, not a 500.
Messages outside the import window come back as `"reason": "outside_window"`.
A group JID is `400`. A socket that is not connected is `409`.

The CRM exposes the same action as **Verlauf nachladen** on an in-house
WhatsApp conversation. It calls this endpoint. It does not send a chat
message.
