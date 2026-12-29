export interface ReplyButtonOption {
  id: string;
  title: string;
}

export interface DownloadedMedia {
  buffer: Buffer;
  mimeType: string;
}

export interface SentWhatsAppMessageRecord {
  to: string;
  kind: 'text' | 'interactive_buttons';
  body: string;
  buttons?: ReplyButtonOption[];
  messageId: string;
  sentAt: string;
}

export interface WhatsAppClientInterface {
  sendText(to: string, body: string): Promise<{ messageId: string }>;
  sendInteractiveButtons(
    to: string,
    body: string,
    buttons: readonly ReplyButtonOption[],
  ): Promise<{ messageId: string }>;
  downloadMedia(mediaId: string): Promise<DownloadedMedia>;
}

export interface MetaWhatsAppClientOptions {
  phoneNumberId: string;
  accessToken: string;
  apiVersion?: string;
  graphBaseUrl?: string;
  allowedMediaHostSuffixes?: readonly string[];
  allowInsecureMediaHttp?: boolean;
  maxMediaBytes?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_ALLOWED_MEDIA_SUFFIXES = ['fbsbx.com', 'facebook.com'] as const;
const DEFAULT_MAX_MEDIA_BYTES = 10 * 1024 * 1024; // 10 MiB

function normalizeButtons(buttons: readonly ReplyButtonOption[]): ReplyButtonOption[] {
  if (buttons.length < 1 || buttons.length > 3) {
    throw new Error('WhatsApp Cloud API admite entre 1 y 3 botones interactivos por mensaje.');
  }
  return buttons.map((b) => {
    const id = b.id.trim();
    const title = b.title.trim().slice(0, 20);
    if (!id || !title) {
      throw new Error('Cada botón interactivo requiere id y title no vacíos.');
    }
    return { id, title };
  });
}

function assertSafeMediaUrl(
  rawUrl: string,
  allowedSuffixes: readonly string[],
  allowInsecureHttp: boolean,
): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' && !(allowInsecureHttp && parsed.protocol === 'http:')) {
    throw new Error(`Protocolo de descarga de media no permitido: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase();
  const allowed = allowedSuffixes.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`),
  );
  if (!allowed) {
    throw new Error(`Host de descarga de media fuera de allowlist: ${host}`);
  }
  return parsed;
}

/**
 * Cliente oficial para Meta WhatsApp Business Cloud API (Graph API v21.0 por defecto).
 */
export class MetaWhatsAppClient implements WhatsAppClientInterface {
  private readonly phoneNumberId: string;
  private readonly accessToken: string;
  private readonly graphBaseUrl: string;
  private readonly apiVersion: string;
  private readonly allowedMediaHostSuffixes: readonly string[];
  private readonly allowInsecureMediaHttp: boolean;
  private readonly maxMediaBytes: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: MetaWhatsAppClientOptions) {
    this.phoneNumberId = options.phoneNumberId;
    this.accessToken = options.accessToken;
    this.apiVersion = options.apiVersion ?? 'v21.0';
    this.graphBaseUrl = (options.graphBaseUrl ?? 'https://graph.facebook.com').replace(/\/+$/, '');
    this.allowedMediaHostSuffixes =
      options.allowedMediaHostSuffixes ?? DEFAULT_ALLOWED_MEDIA_SUFFIXES;
    this.allowInsecureMediaHttp = options.allowInsecureMediaHttp ?? false;
    this.maxMediaBytes = options.maxMediaBytes ?? DEFAULT_MAX_MEDIA_BYTES;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async sendText(to: string, body: string): Promise<{ messageId: string }> {
    return this.postMessage({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      text: {
        preview_url: false,
        body,
      },
    });
  }

  async sendInteractiveButtons(
    to: string,
    body: string,
    buttons: readonly ReplyButtonOption[],
  ): Promise<{ messageId: string }> {
    const safeButtons = normalizeButtons(buttons);
    return this.postMessage({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: body },
        action: {
          buttons: safeButtons.map((b) => ({
            type: 'reply',
            reply: { id: b.id, title: b.title },
          })),
        },
      },
    });
  }

  async downloadMedia(mediaId: string): Promise<DownloadedMedia> {
    const safeId = encodeURIComponent(mediaId.trim());
    const metaRes = await this.fetchImpl(
      `${this.graphBaseUrl}/${this.apiVersion}/${safeId}`,
      {
        method: 'GET',
        headers: {
          authorization: `Bearer ${this.accessToken}`,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      },
    );

    if (!metaRes.ok) {
      throw new Error(`Meta Graph API rechazó consulta de media (HTTP ${metaRes.status}).`);
    }

    const metaBody = (await metaRes.json()) as {
      url?: string;
      mime_type?: string;
      file_size?: number;
    };

    if (!metaBody.url) {
      throw new Error('Meta Graph API no devolvió URL temporal para el adjunto.');
    }
    if (
      typeof metaBody.file_size === 'number' &&
      metaBody.file_size > this.maxMediaBytes
    ) {
      throw new Error('El adjunto excede el tamaño máximo permitido.');
    }

    const mediaUrl = assertSafeMediaUrl(
      metaBody.url,
      this.allowedMediaHostSuffixes,
      this.allowInsecureMediaHttp,
    );

    const fileRes = await this.fetchImpl(mediaUrl.toString(), {
      method: 'GET',
      redirect: 'error',
      headers: {
        authorization: `Bearer ${this.accessToken}`,
      },
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!fileRes.ok) {
      throw new Error(`Error al descargar binario de media desde Meta (HTTP ${fileRes.status}).`);
    }

    const arrayBuffer = await fileRes.arrayBuffer();
    if (arrayBuffer.byteLength > this.maxMediaBytes) {
      throw new Error('El adjunto descargado excede el tamaño máximo permitido.');
    }

    return {
      buffer: Buffer.from(arrayBuffer),
      mimeType:
        metaBody.mime_type ??
        fileRes.headers.get('content-type') ??
        'application/octet-stream',
    };
  }

  private async postMessage(payload: Record<string, unknown>): Promise<{ messageId: string }> {
    const res = await this.fetchImpl(
      `${this.graphBaseUrl}/${this.apiVersion}/${encodeURIComponent(this.phoneNumberId)}/messages`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      },
    );

    if (!res.ok) {
      throw new Error(`Meta Cloud API rechazó el envío de mensaje (HTTP ${res.status}).`);
    }

    const body = (await res.json()) as { messages?: Array<{ id?: string }> };
    return { messageId: body.messages?.[0]?.id ?? 'wamid.unknown' };
  }
}

export class InMemoryWhatsAppClient implements WhatsAppClientInterface {
  readonly sent: SentWhatsAppMessageRecord[] = [];
  private readonly mediaFixtures = new Map<string, DownloadedMedia>();
  private seq = 1;

  registerMedia(mediaId: string, media: DownloadedMedia): void {
    this.mediaFixtures.set(mediaId, media);
  }

  async sendText(to: string, body: string): Promise<{ messageId: string }> {
    const messageId = `wamid.out.${this.seq++}`;
    this.sent.push({
      to,
      kind: 'text',
      body,
      messageId,
      sentAt: new Date().toISOString(),
    });
    return { messageId };
  }

  async sendInteractiveButtons(
    to: string,
    body: string,
    buttons: readonly ReplyButtonOption[],
  ): Promise<{ messageId: string }> {
    const safeButtons = normalizeButtons(buttons);
    const messageId = `wamid.out.${this.seq++}`;
    this.sent.push({
      to,
      kind: 'interactive_buttons',
      body,
      buttons: safeButtons,
      messageId,
      sentAt: new Date().toISOString(),
    });
    return { messageId };
  }

  async downloadMedia(mediaId: string): Promise<DownloadedMedia> {
    const found = this.mediaFixtures.get(mediaId);
    if (!found) {
      throw new Error(`Media fixture no encontrado: ${mediaId}`);
    }
    return found;
  }
}
