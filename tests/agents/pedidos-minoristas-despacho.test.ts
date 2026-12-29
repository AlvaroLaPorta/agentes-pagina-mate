import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createPedidosMinoristasAgent } from '../../src/agents/pedidos-minoristas/index.ts';
import { ButtonIds, type PedidosMinoristasConfig } from '../../src/agents/pedidos-minoristas/machine.ts';
import { MockLlmProvider } from '../../src/clients/llm.client.ts';
import { HttpMateApiClient } from '../../src/clients/mate-api.client.ts';
import { InMemoryWhatsAppClient } from '../../src/clients/whatsapp.client.ts';
import type { Orden } from '../../src/contracts/mate-api.contract.ts';
import {
  createMateApiStubServer,
  type MateApiStubHandle,
} from '../../src/contracts/mate-api-stub.ts';
import { createStructuredLogger } from '../../src/core/redaction.ts';
import { MessageRouter } from '../../src/core/router.ts';
import { InMemoryStateStore } from '../../src/core/state-store.ts';
import type { NormalizedIncomingMessage } from '../../src/core/whatsapp-types.ts';

const SERVICE_TOKEN = 'synthetic-token-task6';
const ADMIN_PHONE = '5491100001111';

const TEST_CONFIG: PedidosMinoristasConfig = {
  storeName: 'Encontrarte Infusiones',
  storeUrl: 'https://encontrarte.example.com',
  primaryAdminPhone: ADMIN_PHONE,
  bankDetails: {
    alias: 'ENCONTRARTE.MATES',
    cbu: '0000003100012345678901',
    titular: 'Encontrarte Infusiones',
  },
  pickupDetails: {
    direccion: 'Av. Demo 456, CABA',
    horarios: 'Lunes a viernes de 10 a 18 h',
  },
  deliveryCheckHours: 2,
};

function makeOrder(overrides: Partial<Orden> = {}): Orden {
  return {
    id: 501,
    cliente_nombre: 'Carla Díaz',
    cliente_email: 'carla@example.com',
    cliente_telefono: '+54 9 11 5010-1000',
    estado: 'registrado',
    canal: 'web',
    tipo_cliente: 'minorista',
    cliente_mayorista_id: null,
    usuario_id: null,
    vence_at: '2026-12-29T22:00:00.000Z',
    pagado_sin_registro: false,
    subtotal: 21000,
    descuento: 0,
    total: 21000,
    metodo_envio: 'Envío a domicilio',
    direccion_envio: 'Av. Callao 900, CABA',
    notas: null,
    items: [
      {
        id: 1,
        orden_id: 501,
        producto_id: 8,
        variante_id: null,
        presentacion_id: 8,
        nombre_producto: 'Mate Torpedo Cuero',
        cantidad: 1,
        precio_unitario: 21000,
      },
    ],
    created_at: '2026-12-28T22:00:00.000Z',
    ...overrides,
  };
}

function makeMsg(
  overrides: Partial<NormalizedIncomingMessage> & { from: string },
): NormalizedIncomingMessage {
  return {
    wamid: `wamid.${Math.random().toString(36).slice(2)}`,
    contactName: 'Cliente Demo',
    phoneNumberId: '100200',
    timestampIso: '2026-12-28T23:10:00.000Z',
    kind: 'text',
    text: null,
    buttonId: null,
    buttonTitle: null,
    mediaId: null,
    mediaMimeType: null,
    mediaFilename: null,
    replyToWamid: null,
    ...overrides,
  };
}

describe('Despacho Uber Flash, Retiro en local y confirmación de entrega (Task 6)', () => {
  let stub: MateApiStubHandle;
  let mateApi: HttpMateApiClient;

  before(async () => {
    stub = await createMateApiStubServer({
      serviceToken: SERVICE_TOKEN,
      sesionCajaMinoristaAbierta: true,
      initialOrders: [
        makeOrder({
          id: 501,
          cliente_telefono: '+54 9 11 5010-1000',
          metodo_envio: 'Envío a domicilio',
          direccion_envio: 'Av. Callao 900, CABA',
        }),
        makeOrder({
          id: 502,
          cliente_nombre: 'Juan López',
          cliente_telefono: '+54 9 11 5020-2000',
          metodo_envio: 'Retiro en local',
          direccion_envio: null,
        }),
      ],
    });
    mateApi = new HttpMateApiClient({
      baseUrl: stub.baseUrl,
      serviceToken: SERVICE_TOKEN,
    });
  });

  after(async () => {
    await stub.close();
  });

  function buildHarness() {
    const whatsapp = new InMemoryWhatsAppClient();
    const stateStore = new InMemoryStateStore();
    const logger = createStructuredLogger(() => {});
    const agent = createPedidosMinoristasAgent({
      config: TEST_CONFIG,
      mateApi,
      whatsapp,
      llm: new MockLlmProvider(),
      now: () => new Date('2026-12-28T23:15:00.000Z'),
    });
    const router = new MessageRouter({
      adminPhones: [ADMIN_PHONE],
      agents: [agent],
      stateStore,
      logger,
    });
    return { whatsapp, stateStore, router };
  }

  it('recorre E2E completo de Envío a domicilio por Uber Flash hasta entregado (AC-7, AC-8)', async () => {
    const { whatsapp, stateStore, router } = buildHarness();
    const clientPhone = '5491150101000';

    // 1. Cliente confirma y manda comprobante
    await router.route(makeMsg({ from: clientPhone, text: 'Pedido #501' }));
    await router.route(
      makeMsg({
        from: clientPhone,
        kind: 'interactive_button',
        buttonId: ButtonIds.confirmOrder(501),
        buttonTitle: 'Confirmar pedido',
      }),
    );
    whatsapp.registerMedia('MEDIA_501', {
      mimeType: 'image/jpeg',
      buffer: Buffer.from(
        JSON.stringify({ amount: 21000, reference: 'TRF-501', confidence: 'high' }),
      ),
    });
    await router.route(
      makeMsg({
        from: clientPhone,
        kind: 'image',
        mediaId: 'MEDIA_501',
        mediaMimeType: 'image/jpeg',
      }),
    );

    // 2. Admin aprueba pago → pagado → para_enviar
    await router.route(
      makeMsg({
        from: ADMIN_PHONE,
        kind: 'interactive_button',
        buttonId: ButtonIds.approvePayment(501),
        buttonTitle: 'Aprobar pago',
      }),
    );
    assert.equal(stub.getOrder(501)?.estado, 'para_enviar');

    // Intento inválido de marcar pickup:done en envío a domicilio → bloqueado
    const invalidPickup = await router.route(
      makeMsg({
        from: ADMIN_PHONE,
        kind: 'interactive_button',
        buttonId: ButtonIds.markPickedUp(501),
        buttonTitle: 'Confirmar retiro',
      }),
    );
    assert.equal(invalidPickup.action, 'admin_pickup_rejected_delivery');
    assert.equal(stub.getOrder(501)?.estado, 'para_enviar');

    // 3. Admin despacha Uber con comando + link seguimiento → enviado + agenda timer 2h
    const shipOutcome = await router.route(
      makeMsg({
        from: ADMIN_PHONE,
        text: '/despachado 501 https://m.uber.com/track-501',
      }),
    );
    assert.equal(shipOutcome.action, 'admin_marked_shipped');
    assert.equal(stub.getOrder(501)?.estado, 'enviado');

    const shippedMsgToClient = whatsapp.sent
      .filter((m) => m.to === clientPhone)
      .at(-1);
    assert.match(shippedMsgToClient?.body ?? '', /track-501/);

    const dueAfter2h = await stateStore.listDueJobs('2026-12-29T01:20:00.000Z');
    assert.equal(dueAfter2h.some((j) => j.type === 'delivery_check_2h' && j.ordenId === 501), true);

    // 4. Admin toca "Ya llegó" → cancela timer 2h y pregunta al cliente
    const arrivedOutcome = await router.route(
      makeMsg({
        from: ADMIN_PHONE,
        kind: 'interactive_button',
        buttonId: ButtonIds.markArrived(501),
        buttonTitle: 'Ya llegó',
      }),
    );
    assert.equal(arrivedOutcome.action, 'admin_delivery_check_sent');
    const dueAfterArrived = await stateStore.listDueJobs('2026-12-29T01:20:00.000Z');
    assert.equal(dueAfterArrived.length, 0);

    const checkPrompt = whatsapp.sent.filter((m) => m.to === clientPhone).at(-1);
    assert.deepEqual(
      checkPrompt?.buttons?.map((b) => b.id),
      [ButtonIds.deliveryOk(501), ButtonIds.deliveryIssue(501)],
    );

    // 5. Cliente confirma "Recibí todo bien" → entregado
    const okOutcome = await router.route(
      makeMsg({
        from: clientPhone,
        kind: 'interactive_button',
        buttonId: ButtonIds.deliveryOk(501),
        buttonTitle: 'Recibí todo bien',
      }),
    );
    assert.equal(okOutcome.action, 'delivery_confirmed_by_client');

    const finalOrder = stub.getOrder(501);
    assert.equal(finalOrder?.estado, 'entregado');
    assert.deepEqual(
      finalOrder?.historial_estados?.map((h) => h.estado_nuevo),
      ['pagado', 'para_enviar', 'enviado', 'entregado'],
    );
  });

  it('recorre E2E completo de Retiro en local saltando directo de para_enviar a entregado (AC-7)', async () => {
    const { whatsapp, router } = buildHarness();
    const clientPhone = '5491150202000';

    await router.route(makeMsg({ from: clientPhone, text: 'Pedido #502' }));
    await router.route(
      makeMsg({
        from: clientPhone,
        kind: 'interactive_button',
        buttonId: ButtonIds.confirmOrder(502),
        buttonTitle: 'Confirmar pedido',
      }),
    );
    whatsapp.registerMedia('MEDIA_502', {
      mimeType: 'image/png',
      buffer: Buffer.from(
        JSON.stringify({ amount: 21000, reference: 'TRF-502', confidence: 'high' }),
      ),
    });
    await router.route(
      makeMsg({
        from: clientPhone,
        kind: 'image',
        mediaId: 'MEDIA_502',
        mediaMimeType: 'image/png',
      }),
    );

    // Admin aprueba pago → cliente recibe dirección y horarios del local
    await router.route(
      makeMsg({
        from: ADMIN_PHONE,
        kind: 'interactive_button',
        buttonId: ButtonIds.approvePayment(502),
        buttonTitle: 'Aprobar pago',
      }),
    );
    assert.equal(stub.getOrder(502)?.estado, 'para_enviar');
    const pickupInfoMsg = whatsapp.sent.filter((m) => m.to === clientPhone).at(-1);
    assert.match(pickupInfoMsg?.body ?? '', /Av\. Demo 456/);
    assert.match(pickupInfoMsg?.body ?? '', /Lunes a viernes/);

    // Admin confirma retiro → entregado directo
    const pickupOutcome = await router.route(
      makeMsg({
        from: ADMIN_PHONE,
        kind: 'interactive_button',
        buttonId: ButtonIds.markPickedUp(502),
        buttonTitle: 'Confirmar retiro',
      }),
    );
    assert.equal(pickupOutcome.action, 'admin_marked_picked_up');

    const finalOrder = stub.getOrder(502);
    assert.equal(finalOrder?.estado, 'entregado');
    assert.deepEqual(
      finalOrder?.historial_estados?.map((h) => h.estado_nuevo),
      ['pagado', 'para_enviar', 'entregado'],
    );
  });
});
