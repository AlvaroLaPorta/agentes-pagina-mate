import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createStructuredLogger } from '../../src/core/redaction.ts';
import { MessageRouter, type AgentModule } from '../../src/core/router.ts';
import { InMemoryStateStore } from '../../src/core/state-store.ts';
import {
  META_SIGNATURE_HEADER,
  createWebhookHttpHandler,
  handleVerifyWebhook,
  verifyMetaSignature,
} from '../../src/handlers/whatsapp-webhook.ts';

const TEST_APP_SECRET = 'synthetic-meta-app-secret-001';
const TEST_VERIFY_TOKEN = 'synthetic-verify-token-001';
const ADMIN_PHONE = '5491100001111';
const CLIENT_PHONE = '5491155551234';

function signMetaBody(rawBody: string, secret = TEST_APP_SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

function buildTextWebhookPayload(params: {
  wamid: string;
  from: string;
  text: string;
  contactName?: string;
}): string {
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'WABA_TEST',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: '100200300' },
              contacts: [
                {
                  wa_id: params.from,
                  profile: { name: params.contactName ?? 'Cliente Demo' },
                },
              ],
              messages: [
                {
                  id: params.wamid,
                  from: params.from,
                  timestamp: '1766970000',
                  type: 'text',
                  text: { body: params.text },
                },
              ],
            },
          },
        ],
      },
    ],
  });
}

function buildButtonWebhookPayload(params: {
  wamid: string;
  from: string;
  buttonId: string;
  buttonTitle: string;
}): string {
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'WABA_TEST',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: '100200300' },
              messages: [
                {
                  id: params.wamid,
                  from: params.from,
                  timestamp: '1766970010',
                  type: 'interactive',
                  interactive: {
                    type: 'button_reply',
                    button_reply: {
                      id: params.buttonId,
                      title: params.buttonTitle,
                    },
                  },
                },
              ],
            },
          },
        ],
      },
    ],
  });
}

describe('Seguridad de webhook, deduplicación, router multi-agente y redacción PII (Task 2)', () => {
  it('verifica GET /webhook/whatsapp con verify_token en tiempo constante (AC-2)', () => {
    const ok = handleVerifyWebhook(
      new URLSearchParams({
        'hub.mode': 'subscribe',
        'hub.verify_token': TEST_VERIFY_TOKEN,
        'hub.challenge': 'challenge-12345',
      }),
      TEST_VERIFY_TOKEN,
    );
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body, 'challenge-12345');

    const badToken = handleVerifyWebhook(
      new URLSearchParams({
        'hub.mode': 'subscribe',
        'hub.verify_token': 'wrong-token',
        'hub.challenge': 'challenge-12345',
      }),
      TEST_VERIFY_TOKEN,
    );
    assert.equal(badToken.statusCode, 403);
  });

  it('valida firma HMAC-SHA256 y rechaza firmas alteradas o malformadas (AC-2)', () => {
    const body = '{"hello":"world"}';
    const validSig = signMetaBody(body);
    assert.equal(verifyMetaSignature(body, validSig, TEST_APP_SECRET), true);
    assert.equal(verifyMetaSignature(`${body} `, validSig, TEST_APP_SECRET), false);
    assert.equal(verifyMetaSignature(body, 'sha256=not-hex', TEST_APP_SECRET), false);
    assert.equal(verifyMetaSignature(body, undefined, TEST_APP_SECRET), false);
  });

  it('rechaza POST sin firma o con firma inválida (401), deduplica wamid y enruta multi-agente (AC-1, AC-2)', async () => {
    const logs: string[] = [];
    const logger = createStructuredLogger((line) => logs.push(line));
    const stateStore = new InMemoryStateStore();
    const handledEvents: Array<{ agent: string; role: string; wamid: string }> = [];

    const mayoristaStubAgent: AgentModule = {
      name: 'pedidos-mayoristas',
      canHandleClient: ({ message }) => Boolean(message.text?.includes('MAYORISTA')),
      async handleClientMessage({ message }) {
        handledEvents.push({ agent: 'pedidos-mayoristas', role: 'client', wamid: message.wamid });
        return { handled: true, action: 'mayorista_stub' };
      },
    };

    const minoristaStubAgent: AgentModule = {
      name: 'pedidos-minoristas',
      canHandleClient: () => true,
      async handleClientMessage({ message }) {
        handledEvents.push({ agent: 'pedidos-minoristas', role: 'client', wamid: message.wamid });
        return { handled: true, action: 'minorista_stub' };
      },
      canHandleAdmin: (msg) => Boolean(msg.buttonId?.startsWith('pay:')),
      async handleAdminMessage({ message }) {
        handledEvents.push({ agent: 'pedidos-minoristas', role: 'admin', wamid: message.wamid });
        return { handled: true, action: 'admin_pay' };
      },
    };

    const router = new MessageRouter({
      adminPhones: [ADMIN_PHONE],
      agents: [mayoristaStubAgent, minoristaStubAgent],
      stateStore,
      logger,
    });

    const server = createServer(
      createWebhookHttpHandler({
        verifyToken: TEST_VERIFY_TOKEN,
        appSecret: TEST_APP_SECRET,
        stateStore,
        router,
        logger,
      }),
    );

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Sin puerto');
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const payload1 = buildTextWebhookPayload({
        wamid: 'wamid.TEST001',
        from: CLIENT_PHONE,
        text: 'Hola! Quiero confirmar mi pedido #101. Mi email es lucia@example.com y dirección Av. Corrientes 2500',
      });

      // 1. Firma inválida → 401
      const badSigRes = await fetch(`${baseUrl}/webhook/whatsapp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [META_SIGNATURE_HEADER]: signMetaBody(payload1, 'wrong-secret'),
        },
        body: payload1,
      });
      assert.equal(badSigRes.status, 401);
      assert.equal(handledEvents.length, 0);

      // 2. Firma válida → 200 y enrutado a pedidos-minoristas
      const okRes = await fetch(`${baseUrl}/webhook/whatsapp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [META_SIGNATURE_HEADER]: signMetaBody(payload1),
        },
        body: payload1,
      });
      assert.equal(okRes.status, 200);
      const okBody = (await okRes.json()) as {
        ok: boolean;
        processed: number;
        ignoredDuplicates: number;
      };
      assert.equal(okBody.processed, 1);
      assert.equal(okBody.ignoredDuplicates, 0);
      assert.equal(handledEvents.length, 1);
      assert.equal(handledEvents[0]?.agent, 'pedidos-minoristas');

      // 3. Retry duplicado con mismo wamid → ignorado sin re-ejecutar
      const dupRes = await fetch(`${baseUrl}/webhook/whatsapp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [META_SIGNATURE_HEADER]: signMetaBody(payload1),
        },
        body: payload1,
      });
      assert.equal(dupRes.status, 200);
      const dupBody = (await dupRes.json()) as {
        processed: number;
        ignoredDuplicates: number;
      };
      assert.equal(dupBody.processed, 0);
      assert.equal(dupBody.ignoredDuplicates, 1);
      assert.equal(handledEvents.length, 1);

      // 4. Multi-agente: mensaje MAYORISTA va al segundo módulo registrado
      const mayoristaPayload = buildTextWebhookPayload({
        wamid: 'wamid.TEST002',
        from: CLIENT_PHONE,
        text: 'Quiero confirmar mi *Pedido MAYORISTA #55*',
      });
      const mayRes = await fetch(`${baseUrl}/webhook/whatsapp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [META_SIGNATURE_HEADER]: signMetaBody(mayoristaPayload),
        },
        body: mayoristaPayload,
      });
      assert.equal(mayRes.status, 200);
      assert.equal(handledEvents.length, 2);
      assert.equal(handledEvents[1]?.agent, 'pedidos-mayoristas');

      // 5. Seguridad allowlist: cliente no-admin intentando disparar botón pay:approve:101 → rechazado
      const spoofedAdminBtn = buildButtonWebhookPayload({
        wamid: 'wamid.TEST003',
        from: CLIENT_PHONE,
        buttonId: 'pay:approve:101',
        buttonTitle: 'Aprobar pago',
      });
      const spoofRes = await fetch(`${baseUrl}/webhook/whatsapp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [META_SIGNATURE_HEADER]: signMetaBody(spoofedAdminBtn),
        },
        body: spoofedAdminBtn,
      });
      assert.equal(spoofRes.status, 200);
      const spoofBody = (await spoofRes.json()) as {
        outcomes: Array<{ status: string }>;
      };
      assert.equal(spoofBody.outcomes[0]?.status, 'rejected_unauthorized_admin_action');
      assert.equal(handledEvents.length, 2);

      // 6. Admin autorizado en allowlist sí ejecuta botón pay:approve:101
      const validAdminBtn = buildButtonWebhookPayload({
        wamid: 'wamid.TEST004',
        from: ADMIN_PHONE,
        buttonId: 'pay:approve:101',
        buttonTitle: 'Aprobar pago',
      });
      const adminRes = await fetch(`${baseUrl}/webhook/whatsapp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [META_SIGNATURE_HEADER]: signMetaBody(validAdminBtn),
        },
        body: validAdminBtn,
      });
      assert.equal(adminRes.status, 200);
      const adminBody = (await adminRes.json()) as {
        outcomes: Array<{ status: string; agentName: string }>;
      };
      assert.equal(adminBody.outcomes[0]?.status, 'routed_admin');
      assert.equal(adminBody.outcomes[0]?.agentName, 'pedidos-minoristas');
      assert.equal(handledEvents.length, 3);

      // 7. Handoff activo silencia mensajes automáticos del cliente
      await stateStore.saveConversation({
        phoneKey: CLIENT_PHONE,
        customerPhone: CLIENT_PHONE,
        activeAgent: 'pedidos-minoristas',
        activeOrderId: 101,
        stage: 'handoff',
        handoffActive: true,
        handoffReason: 'reclamo_cliente',
        lastCustomerMessageAt: new Date().toISOString(),
        reminderSentForOrderId: null,
        deliveryCheckSentForOrderId: null,
        pendingReceipt: null,
        updatedAt: new Date().toISOString(),
      });
      const handoffMsg = buildTextWebhookPayload({
        wamid: 'wamid.TEST005',
        from: CLIENT_PHONE,
        text: '¿Hola, siguen ahí?',
      });
      const handoffRes = await fetch(`${baseUrl}/webhook/whatsapp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [META_SIGNATURE_HEADER]: signMetaBody(handoffMsg),
        },
        body: handoffMsg,
      });
      assert.equal(handoffRes.status, 200);
      const handoffBody = (await handoffRes.json()) as {
        outcomes: Array<{ status: string }>;
      };
      assert.equal(handoffBody.outcomes[0]?.status, 'paused_handoff');
      assert.equal(handledEvents.length, 3);

      // 8. Privacidad en logs (AC-11): cero PII ni secretos
      logger.info('privacy.probe', {
        telefono: CLIENT_PHONE,
        direccion_envio: 'Av. Corrientes 2500',
        email: 'lucia@example.com',
        appSecret: TEST_APP_SECRET,
        freeText: 'Contacto lucia@example.com tel +54 9 11 5555-1234',
      });
      const joinedLogs = logs.join('\n');
      assert.equal(joinedLogs.includes(CLIENT_PHONE), false);
      assert.equal(joinedLogs.includes(ADMIN_PHONE), false);
      assert.equal(joinedLogs.includes('Av. Corrientes 2500'), false);
      assert.equal(joinedLogs.includes('lucia@example.com'), false);
      assert.equal(joinedLogs.includes(TEST_APP_SECRET), false);
      assert.equal(joinedLogs.includes(TEST_VERIFY_TOKEN), false);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});
