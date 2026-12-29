import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pseudonymizePhone, type StructuredLogger } from '../core/redaction.ts';
import type { MessageRouter, RouteOutcome } from '../core/router.ts';
import type { StateStore } from '../core/state-store.ts';
import { extractIncomingMessages } from '../core/whatsapp-types.ts';

export const META_SIGNATURE_HEADER = 'x-hub-signature-256';
export const DEFAULT_MAX_WEBHOOK_BYTES = 1024 * 1024; // 1 MiB

export interface WebhookVerifyResult {
  statusCode: number;
  contentType: string;
  body: string;
}

export interface WebhookPostResult {
  statusCode: number;
  body: {
    ok: boolean;
    error?: string;
    processed?: number;
    ignoredDuplicates?: number;
    outcomes?: RouteOutcome[];
  };
}

export interface WhatsAppWebhookDeps {
  verifyToken: string;
  appSecret: string;
  stateStore: StateStore;
  router: MessageRouter;
  logger: StructuredLogger;
  dedupTtlSeconds?: number;
  maxBodyBytes?: number;
}

function constantTimeEquals(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

/**
 * Valida la firma HMAC-SHA256 de Meta (`X-Hub-Signature-256: sha256=<hex>`)
 * sobre el payload crudo en bytes usando comparación en tiempo constante.
 */
export function verifyMetaSignature(
  rawBody: Buffer | string,
  signatureHeader: string | undefined,
  appSecret: string,
): boolean {
  if (!signatureHeader || !appSecret) return false;
  const trimmed = signatureHeader.trim();
  if (!trimmed.startsWith('sha256=')) return false;
  const providedHex = trimmed.slice('sha256='.length);
  if (!/^[0-9a-f]{64}$/i.test(providedHex)) return false;

  const expectedHex = createHmac('sha256', appSecret)
    .update(rawBody)
    .digest('hex');

  const providedBuf = Buffer.from(providedHex.toLowerCase(), 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (providedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(providedBuf, expectedBuf);
}

export function handleVerifyWebhook(
  searchParams: URLSearchParams,
  expectedVerifyToken: string,
  logger?: StructuredLogger,
): WebhookVerifyResult {
  const mode = searchParams.get('hub.mode');
  const token = searchParams.get('hub.verify_token');
  const challenge = searchParams.get('hub.challenge');

  if (
    mode === 'subscribe' &&
    token &&
    challenge &&
    expectedVerifyToken &&
    constantTimeEquals(token, expectedVerifyToken)
  ) {
    logger?.info('webhook.verify_succeeded');
    return {
      statusCode: 200,
      contentType: 'text/plain; charset=utf-8',
      body: challenge,
    };
  }

  logger?.warn('webhook.verify_failed', { mode: mode ?? 'missing' });
  return {
    statusCode: 403,
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify({ ok: false, error: 'Verificación de webhook rechazada.' }),
  };
}

export async function handleWebhookPost(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  deps: WhatsAppWebhookDeps,
): Promise<WebhookPostResult> {
  if (!verifyMetaSignature(rawBody, signatureHeader, deps.appSecret)) {
    deps.logger.warn('webhook.signature_invalid', {
      hasHeader: Boolean(signatureHeader),
      bodyBytes: rawBody.length,
    });
    return {
      statusCode: 401,
      body: { ok: false, error: 'Firma X-Hub-Signature-256 ausente o inválida.' },
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    deps.logger.warn('webhook.invalid_json', { bodyBytes: rawBody.length });
    return {
      statusCode: 400,
      body: { ok: false, error: 'El payload del webhook no es JSON válido.' },
    };
  }

  const messages = extractIncomingMessages(parsed);
  let processed = 0;
  let ignoredDuplicates = 0;
  const outcomes: RouteOutcome[] = [];

  for (const msg of messages) {
    const acquired = await deps.stateStore.tryAcquireMessageId(
      msg.wamid,
      deps.dedupTtlSeconds ?? 86_400,
    );
    if (!acquired) {
      ignoredDuplicates += 1;
      deps.logger.info('webhook.duplicate_ignored', {
        wamid: msg.wamid,
        senderRef: pseudonymizePhone(msg.from),
      });
      continue;
    }

    try {
      const outcome = await deps.router.route(msg);
      outcomes.push(outcome);
      processed += 1;
    } catch (err) {
      await deps.stateStore.releaseMessageId(msg.wamid);
      deps.logger.error('webhook.message_processing_failed', {
        wamid: msg.wamid,
        senderRef: pseudonymizePhone(msg.from),
        error: err instanceof Error ? err : new Error('Unknown error'),
      });
      return {
        statusCode: 500,
        body: {
          ok: false,
          error: 'Error transitorio al procesar el mensaje; reintento habilitado.',
          processed,
          ignoredDuplicates,
        },
      };
    }
  }

  return {
    statusCode: 200,
    body: {
      ok: true,
      processed,
      ignoredDuplicates,
      outcomes,
    },
  };
}

function readRawBodyLimited(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let exceeded = false;

    req.on('data', (chunk: Buffer | string) => {
      if (exceeded) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > maxBytes) {
        exceeded = true;
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.resume();
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (!exceeded) resolve(Buffer.concat(chunks));
    });

    req.on('error', (err) => reject(err));
  });
}

export function createWebhookHttpHandler(deps: WhatsAppWebhookDeps) {
  const maxBytes = deps.maxBodyBytes ?? DEFAULT_MAX_WEBHOOK_BYTES;

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = req.method ?? 'GET';

    if (url.pathname !== '/webhook/whatsapp') {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Ruta no encontrada.' }));
      return;
    }

    if (method === 'GET') {
      const result = handleVerifyWebhook(url.searchParams, deps.verifyToken, deps.logger);
      res.writeHead(result.statusCode, {
        'content-type': result.contentType,
        'cache-control': 'no-store',
      });
      res.end(result.body);
      return;
    }

    if (method === 'POST') {
      let rawBody: Buffer;
      try {
        rawBody = await readRawBodyLimited(req, maxBytes);
      } catch (err) {
        if (err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE') {
          res.writeHead(413, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Payload demasiado grande.' }));
          return;
        }
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Error al leer el cuerpo.' }));
        return;
      }

      const rawHeader = req.headers[META_SIGNATURE_HEADER];
      const signatureHeader = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
      try {
        const result = await handleWebhookPost(rawBody, signatureHeader, deps);
        res.writeHead(result.statusCode, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(JSON.stringify(result.body));
      } catch (err) {
        deps.logger.error('webhook.unhandled_error', {
          error: err instanceof Error ? err : new Error('Unknown error'),
        });
        if (!res.headersSent) {
          res.writeHead(500, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          });
          res.end(JSON.stringify({ ok: false, error: 'Error interno al procesar el webhook.' }));
        }
      }
      return;
    }

    res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Método no permitido.' }));
  };
}
