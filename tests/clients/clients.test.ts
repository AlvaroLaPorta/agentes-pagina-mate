import { createServer } from 'node:http';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  GeminiLlmProvider,
  MockLlmProvider,
  createLlmProvider,
  parseReceiptJsonResponse,
} from '../../src/clients/llm.client.ts';
import { HttpMateApiClient } from '../../src/clients/mate-api.client.ts';
import {
  InMemoryWhatsAppClient,
  MetaWhatsAppClient,
} from '../../src/clients/whatsapp.client.ts';
import {
  MateApiError,
  buildCobroIdempotencyKey,
  type Orden,
} from '../../src/contracts/mate-api.contract.ts';
import {
  createMateApiStubServer,
  type MateApiStubHandle,
} from '../../src/contracts/mate-api-stub.ts';

const SERVICE_TOKEN = 'synthetic-token-task3';

function sampleOrder(overrides: Partial<Orden> = {}): Orden {
  return {
    id: 201,
    cliente_nombre: 'Martín Gómez',
    cliente_email: 'martin@example.com',
    cliente_telefono: '+54 9 11 3333-2222',
    estado: 'registrado',
    canal: 'web',
    tipo_cliente: 'minorista',
    cliente_mayorista_id: null,
    usuario_id: null,
    vence_at: '2026-12-29T22:00:00.000Z',
    pagado_sin_registro: false,
    subtotal: 24000,
    descuento: 0,
    total: 24000,
    metodo_envio: 'Envío a domicilio',
    direccion_envio: 'Av. Rivadavia 5000',
    notas: null,
    items: [
      {
        id: 1,
        orden_id: 201,
        producto_id: 3,
        variante_id: null,
        presentacion_id: 3,
        nombre_producto: 'Yerba Mate Propia 1kg',
        cantidad: 2,
        precio_unitario: 12000,
      },
    ],
    created_at: '2026-12-28T22:00:00.000Z',
    ...overrides,
  };
}

describe('Clientes HTTP (Mate API, Meta WhatsApp Cloud API y LLM gratuito) (Task 3)', () => {
  describe('HttpMateApiClient contra stub de Pagina-Web-Mate', () => {
    let stub: MateApiStubHandle;
    let client: HttpMateApiClient;

    before(async () => {
      stub = await createMateApiStubServer({
        serviceToken: SERVICE_TOKEN,
        sesionCajaMinoristaAbierta: false,
        initialOrders: [sampleOrder()],
      });
      client = new HttpMateApiClient({
        baseUrl: stub.baseUrl,
        serviceToken: SERVICE_TOKEN,
      });
    });

    after(async () => {
      await stub.close();
    });

    it('consulta orden, busca por teléfono, edita contacto, registra cobro idempotente y cambia estado', async () => {
      const orden = await client.obtenerOrden(201);
      assert.equal(orden.id, 201);

      const search = await client.buscarOrdenesMinoristas({
        telefono: '5491133332222',
        estado: 'registrado',
      });
      assert.equal(search.ordenes.length, 1);

      const updated = await client.actualizarContactoOrden(201, {
        direccion_envio: 'Av. Rivadavia 5100, Timbre 2',
      });
      assert.equal(updated.direccion_envio, 'Av. Rivadavia 5100, Timbre 2');

      const idemKey = buildCobroIdempotencyKey(201, 'TRF-201');
      const cobro = await client.registrarCobro(
        {
          orden_id: 201,
          monto: 24000,
          medio: 'transferencia',
          referencia: 'TRF-201',
          origen: 'agente_whatsapp',
          permitir_sin_caja_abierta: true,
        },
        idemKey,
      );
      assert.equal(cobro.replay, false);
      assert.equal(cobro.orden.estado, 'pagado');

      const ready = await client.cambiarEstadoOrden(201, { estado: 'para_enviar' });
      assert.equal(ready.estado, 'para_enviar');
    });

    it('devuelve MateApiError 401 con token incorrecto y valida inputs antes de llamar por red', async () => {
      const badClient = new HttpMateApiClient({
        baseUrl: stub.baseUrl,
        serviceToken: 'wrong',
      });
      await assert.rejects(
        () => badClient.obtenerOrden(201),
        (err: unknown) => err instanceof MateApiError && err.isUnauthorized,
      );

      await assert.rejects(() =>
        client.registrarCobro(
          { orden_id: 201, monto: 24000, medio: 'transferencia' },
          'not-a-uuid',
        ),
      );
    });
  });

  describe('MetaWhatsAppClient e InMemoryWhatsAppClient', () => {
    it('envía botones interactivos con payload v21.0, descarga media en 2 pasos y bloquea SSRF fuera de allowlist', async () => {
      const capturedBodies: Array<Record<string, unknown>> = [];
      let receivedAuthOnBinary = '';

      const fakeMetaServer = createServer(async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (req.method === 'POST' && url.pathname === '/v21.0/999888/messages') {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(Buffer.from(c));
          capturedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ messages: [{ id: 'wamid.sent.1' }] }));
          return;
        }
        if (req.method === 'GET' && url.pathname === '/v21.0/MEDIA_OK') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              url: `http://127.0.0.1:${(fakeMetaServer.address() as { port: number }).port}/download/ok`,
              mime_type: 'image/jpeg',
              file_size: 11,
            }),
          );
          return;
        }
        if (req.method === 'GET' && url.pathname === '/v21.0/MEDIA_SSRF') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              url: 'https://evil.example.net/steal-token',
              mime_type: 'image/jpeg',
              file_size: 10,
            }),
          );
          return;
        }
        if (req.method === 'GET' && url.pathname === '/download/ok') {
          receivedAuthOnBinary = String(req.headers.authorization ?? '');
          res.writeHead(200, { 'content-type': 'image/jpeg' });
          res.end(Buffer.from('JPEG_BINARY'));
          return;
        }
        res.writeHead(404).end();
      });

      await new Promise<void>((resolve) =>
        fakeMetaServer.listen(0, '127.0.0.1', () => resolve()),
      );
      const port = (fakeMetaServer.address() as { port: number }).port;

      try {
        const wa = new MetaWhatsAppClient({
          phoneNumberId: '999888',
          accessToken: 'synthetic-meta-token',
          graphBaseUrl: `http://127.0.0.1:${port}`,
          allowedMediaHostSuffixes: ['127.0.0.1'],
          allowInsecureMediaHttp: true,
        });

        const sent = await wa.sendInteractiveButtons('5491100001111', '¿Aprobás el pago?', [
          { id: 'pay:approve:201', title: 'Aprobar pago' },
          { id: 'pay:reject:201', title: 'Rechazar comprobante largo' },
        ]);
        assert.equal(sent.messageId, 'wamid.sent.1');
        assert.equal(capturedBodies[0]?.type, 'interactive');
        const interactive = capturedBodies[0]?.interactive as {
          action: { buttons: Array<{ reply: { title: string } }> };
        };
        assert.equal(interactive.action.buttons[1]?.reply.title.length, 20);

        const media = await wa.downloadMedia('MEDIA_OK');
        assert.equal(media.mimeType, 'image/jpeg');
        assert.equal(media.buffer.toString('utf8'), 'JPEG_BINARY');
        assert.equal(receivedAuthOnBinary, 'Bearer synthetic-meta-token');

        // Protección SSRF: jamás reenvía el Bearer token a un host fuera de allowlist
        await assert.rejects(() => wa.downloadMedia('MEDIA_SSRF'), /allowlist/);
      } finally {
        await new Promise<void>((resolve, reject) =>
          fakeMetaServer.close((err) => (err ? reject(err) : resolve())),
        );
      }

      const mem = new InMemoryWhatsAppClient();
      await mem.sendText('5491111111111', 'Hola');
      assert.equal(mem.sent.length, 1);
    });
  });

  describe('Adaptador LLM (Gemini tier gratuito + Mock offline)', () => {
    it('GeminiLlmProvider envía clave solo por header x-goog-api-key y calcula amountMismatch deterministamente', async () => {
      let capturedUrl = '';
      let capturedApiKeyHeader = '';
      let capturedBody: Record<string, unknown> = {};

      const mockFetch: typeof fetch = async (input, init) => {
        capturedUrl = String(input);
        const headers = new Headers(init?.headers);
        capturedApiKeyHeader = headers.get('x-goog-api-key') ?? '';
        capturedBody = JSON.parse(String(init?.body ?? '{}'));
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        amount: '18.000,00',
                        date: '2026-12-28',
                        reference: 'OP-7788',
                        senderName: 'Lucía F.',
                        confidence: 'high',
                        notes: null,
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      };

      const gemini = new GeminiLlmProvider({
        apiKey: 'synthetic-gemini-free-key',
        fetchImpl: mockFetch,
      });

      const receipt = await gemini.extractReceipt({
        mediaBuffer: Buffer.from('PDF_BYTES'),
        mimeType: 'application/pdf',
        expectedTotal: 18500,
      });

      assert.equal(capturedUrl.includes('synthetic-gemini-free-key'), false);
      assert.equal(capturedApiKeyHeader, 'synthetic-gemini-free-key');
      assert.equal(
        (capturedBody.generationConfig as { responseMimeType: string }).responseMimeType,
        'application/json',
      );
      assert.equal(receipt.amount, 18000);
      assert.equal(receipt.reference, 'OP-7788');
      assert.equal(receipt.amountMismatch, true);
    });

    it('parseReceiptJsonResponse degrada a confianza baja ante JSON malformado', () => {
      const broken = parseReceiptJsonResponse('not json', 15000);
      assert.equal(broken.amount, null);
      assert.equal(broken.confidence, 'low');
      assert.equal(broken.amountMismatch, true);
    });

    it('MockLlmProvider funciona offline sin API key para intención y comprobantes sintéticos', async () => {
      const mock = createLlmProvider({ provider: 'mock' });
      assert.equal(mock instanceof MockLlmProvider, true);

      const confirm = await mock.classifyClientIntent({
        stage: 'awaiting_confirmation',
        text: 'Sí, confirmo el pedido!',
        metodoEnvio: 'Envío a domicilio',
      });
      assert.equal(confirm.intent, 'confirm_order');

      const receipt = await mock.extractReceipt({
        mediaBuffer: Buffer.from(
          JSON.stringify({
            amount: 24000,
            date: '2026-12-28',
            reference: 'TRF-201',
            senderName: 'Martín G.',
            confidence: 'high',
          }),
        ),
        mimeType: 'application/pdf',
        expectedTotal: 24000,
      });
      assert.equal(receipt.amount, 24000);
      assert.equal(receipt.amountMismatch, false);
      assert.equal(receipt.confidence, 'high');
    });
  });
});
