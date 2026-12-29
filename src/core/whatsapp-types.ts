/**
 * Tipos del payload de webhook de Meta WhatsApp Business Cloud API (Graph API v21+).
 */

export interface MetaWebhookPayload {
  object?: string;
  entry?: Array<{
    id?: string;
    changes?: Array<{
      field?: string;
      value?: {
        messaging_product?: string;
        metadata?: {
          display_phone_number?: string;
          phone_number_id?: string;
        };
        contacts?: Array<{
          profile?: { name?: string };
          wa_id?: string;
        }>;
        messages?: MetaRawMessage[];
        statuses?: unknown[];
      };
    }>;
  }>;
}

export interface MetaRawMessage {
  id?: string;
  from?: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  interactive?: {
    type?: string;
    button_reply?: { id?: string; title?: string };
    list_reply?: { id?: string; title?: string; description?: string };
  };
  image?: {
    id?: string;
    mime_type?: string;
    sha256?: string;
    caption?: string;
  };
  document?: {
    id?: string;
    mime_type?: string;
    sha256?: string;
    filename?: string;
    caption?: string;
  };
  context?: {
    id?: string;
    from?: string;
  };
}

export type IncomingMessageKind =
  | 'text'
  | 'interactive_button'
  | 'image'
  | 'document'
  | 'unsupported';

export interface NormalizedIncomingMessage {
  wamid: string;
  from: string;
  contactName: string | null;
  phoneNumberId: string | null;
  timestampIso: string;
  kind: IncomingMessageKind;
  text: string | null;
  buttonId: string | null;
  buttonTitle: string | null;
  mediaId: string | null;
  mediaMimeType: string | null;
  mediaFilename: string | null;
  replyToWamid: string | null;
}

function parseMetaTimestamp(ts?: string): string {
  const seconds = ts ? Number(ts) : Number.NaN;
  if (Number.isFinite(seconds) && seconds > 0) {
    return new Date(seconds * 1000).toISOString();
  }
  return new Date().toISOString();
}

export function extractIncomingMessages(
  payload: unknown,
): NormalizedIncomingMessage[] {
  if (payload === null || typeof payload !== 'object') return [];
  const data = payload as MetaWebhookPayload;
  if (data.object !== 'whatsapp_business_account' || !Array.isArray(data.entry)) {
    return [];
  }

  const normalized: NormalizedIncomingMessage[] = [];

  for (const entry of data.entry) {
    if (!Array.isArray(entry.changes)) continue;
    for (const change of entry.changes) {
      if (change.field !== 'messages') continue;
      const value = change.value;
      if (!value || !Array.isArray(value.messages)) continue;

      const phoneNumberId = value.metadata?.phone_number_id ?? null;
      const contactByWaId = new Map<string, string>();
      for (const c of value.contacts ?? []) {
        if (c.wa_id && c.profile?.name) {
          contactByWaId.set(c.wa_id, c.profile.name);
        }
      }

      for (const raw of value.messages) {
        if (!raw.id || !raw.from) continue;

        const base = {
          wamid: raw.id,
          from: raw.from,
          contactName: contactByWaId.get(raw.from) ?? null,
          phoneNumberId,
          timestampIso: parseMetaTimestamp(raw.timestamp),
          replyToWamid: raw.context?.id ?? null,
        };

        if (raw.type === 'text' && typeof raw.text?.body === 'string') {
          normalized.push({
            ...base,
            kind: 'text',
            text: raw.text.body,
            buttonId: null,
            buttonTitle: null,
            mediaId: null,
            mediaMimeType: null,
            mediaFilename: null,
          });
          continue;
        }

        if (raw.type === 'interactive') {
          const reply = raw.interactive?.button_reply ?? raw.interactive?.list_reply;
          if (reply?.id) {
            normalized.push({
              ...base,
              kind: 'interactive_button',
              text: reply.title ?? null,
              buttonId: reply.id,
              buttonTitle: reply.title ?? null,
              mediaId: null,
              mediaMimeType: null,
              mediaFilename: null,
            });
            continue;
          }
        }

        if (raw.type === 'image' && raw.image?.id) {
          normalized.push({
            ...base,
            kind: 'image',
            text: raw.image.caption ?? null,
            buttonId: null,
            buttonTitle: null,
            mediaId: raw.image.id,
            mediaMimeType: raw.image.mime_type ?? 'image/jpeg',
            mediaFilename: null,
          });
          continue;
        }

        if (raw.type === 'document' && raw.document?.id) {
          normalized.push({
            ...base,
            kind: 'document',
            text: raw.document.caption ?? null,
            buttonId: null,
            buttonTitle: null,
            mediaId: raw.document.id,
            mediaMimeType: raw.document.mime_type ?? 'application/pdf',
            mediaFilename: raw.document.filename ?? null,
          });
          continue;
        }

        normalized.push({
          ...base,
          kind: 'unsupported',
          text: null,
          buttonId: null,
          buttonTitle: null,
          mediaId: null,
          mediaMimeType: null,
          mediaFilename: null,
        });
      }
    }
  }

  return normalized;
}
