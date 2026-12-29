import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createPedidosMinoristasAgent } from '../../src/agents/pedidos-minoristas/index.ts';
import {
  ButtonIds,
  type PedidosMinoristasConfig,
} from '../../src/agents/pedidos-minoristas/machine.ts';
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
import { runDueScheduledJobs } from '../../src/handlers/scheduler-worker.ts';
import { handleWebhookPost } from '../../src/handlers/whatsapp-webhook.ts';
import { createHmac } from 'node:crypto';

const SERVICE_TOKEN = 'synthetic-token-regressions';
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
};

function makeOrder(overrides: Partial<Orden> = {}): Orden {
  return {
    id: 701,
    cliente_nombre: 'Víctima Demo',
    cliente_email: 'victima@example.com',
    cliente_telefono: '+54 9 11 7010-1000',
    estado: 'registrado',
    canal: 'web',
    tipo_cliente: 'minorista',
    cliente_mayorista_id: null,
    usuario_id: null,
    vence_at: '2026-12-29T22:00:00.000Z',
    pagado_sin_registro: false,
    subtotal: 20000,
    descuento: 0,
    total: 20000,
    metodo_envio: 'Envío a domicilio',
    direccion_envio: 'Dirección Privada 999',
    notas: null,
    items: [
      {
        id: 1,
        orden_id: 701,
        producto_id: 1,
        variante_id: null,
        presentacion_id: 1,
        nombre_producto: 'Mate Secreto',
        cantidad: 1,
        precio_unitario: 20000,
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
    contactName: 'Usuario Demo',
    phoneNumberId: '100200',
    timestampIso: '2026-12-28T23:00:00.000Z',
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

describe('Pruebas de regresión de hallazgos devils-advocate (B-1 a B-5)', () => {
  let stub: MateApiStubHandle;
  let mateApi: HttpMateApiClient;

  before(async () => {
    stub = await createMateApiStubServer({
      serviceToken: SERVICE_TOKEN,
      sesionCajaMinoristaAbierta: true,
      initialOrders: [
        makeOrder({ id: 701, cliente_telefono: '+54 9 11 7010-1000' }),
        makeOrder({ id: 702, cliente_telefono: null }),
        makeOrder({ id: 703, cliente_telefono: '+54 9 11 7030-3000', estado: 'para_enviar' }),
        makeOrder({ id: 704, cliente_telefono: '+54 9 11 7040-4000', estado: 'enviado' }),
        makeOrder({ id: 705, cliente_telefono: '+54 9 11 7050-5000', estado: 'no_resuelto' }),
        makeOrder({
          id: 706,
          cliente_telefono: '+54 9 11 7060-6000',
          metodo_envio: 'Retiro en local',
          direccion_envio: null,
          estado: 'para_enviar',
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

  function buildHarness(nowIso = '2026-12-28T23:00:00.000Z') {
    let now = new Date(nowIso);
    const whatsapp = new InMemoryWhatsAppClient();
    const stateStore = new InMemoryStateStore();
    const logger = createStructuredLogger(() => {});
    const agent = createPedidosMinoristasAgent({
      config: TEST_CONFIG,
      mateApi,
      whatsapp,
      llm: new MockLlmProvider(),
      now: () => now,
    });
    const router = new MessageRouter({
      adminPhones: [ADMIN_PHONE],
      agents: [agent],
      stateStore,
      logger,
    });
    return {
      whatsapp,
      stateStore,
      logger,
      router,
      setNow: (iso: string) => {
        now = new Date(iso);
      },
    };
  }

  it('B-1: atacante no secuestra activeOrderId tras phone_mismatch ni accede a órdenes con cliente_telefono=null', async () => {
    const { whatsapp, stateStore, router } = buildHarness();
    const attacker = '5491199998888';

    // 1. Atacante intenta leer orden #701 ajena
    const r1 = await router.route(makeMsg({ from: attacker, text: 'Pedido #701' }));
    assert.equal(r1.action, 'handoff:telefono_no_coincide');
    assert.equal((await stateStore.getConversation(attacker))?.activeOrderId, null);
    assert.equal(await stateStore.findConversationByOrderId(701), null);

    // 2. Admin cierra el handoff del atacante por teléfono
    const closeBtn = whatsapp.sent.filter((m) => m.to === ADMIN_PHONE).at(-1)?.buttons?.[0]?.id;
    assert.equal(closeBtn, ButtonIds.closeHandoffByPhone(attacker));
    await router.route(
      makeMsg({
        from: ADMIN_PHONE,
        kind: 'interactive_button',
        buttonId: closeBtn!,
        buttonTitle: 'Cerrar / Reactivar',
      }),
    );

    // 3. Atacante vuelve a escribir "Hola" → NO recibe datos de #701
    const r2 = await router.route(makeMsg({ from: attacker, text: 'Hola' }));
    assert.equal(r2.action, 'handoff:sin_pedido_activo');
    const attackerMsgs = whatsapp.sent
      .filter((m) => m.to === attacker)
      .map((m) => m.body)
      .join('\n');
    assert.equal(attackerMsgs.includes('Dirección Privada 999'), false);
    assert.equal(attackerMsgs.includes('Mate Secreto'), false);

    // 4. Orden #702 con cliente_telefono=null → fail-closed (phone_mismatch)
    const attacker2 = '5491199997777';
    const rNull = await router.route(makeMsg({ from: attacker2, text: 'Pedido #702' }));
    assert.equal(rNull.action, 'handoff:telefono_no_coincide');
  });

  it('B-3: libera wamid ante fallo transitorio de webhook y aísla errores por job en el scheduler', async () => {
    const stateStore = new InMemoryStateStore();
    const logger = createStructuredLogger(() => {});
    let attempts = 0;
    const flakyRouter = {
      async route() {
        attempts += 1;
        if (attempts === 1) throw new Error('Transient 503');
        return { status: 'routed_client' as const };
      },
    } as unknown as MessageRouter;

    const raw = Buffer.from(
      JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [
          {
            changes: [
              {
                field: 'messages',
                value: {
                  messages: [
                    { id: 'wamid.RETRY01', from: '5491112345678', type: 'text', text: { body: 'hola' } },
                  ],
                },
              },
            ],
          },
        ],
      }),
    );
    const sig = `sha256=${createHmac('sha256', 'sec').update(raw).digest('hex')}`;

    const first = await handleWebhookPost(raw, sig, {
      verifyToken: 'v',
      appSecret: 'sec',
      stateStore,
      router: flakyRouter,
      logger,
    });
    assert.equal(first.statusCode, 500);

    // El retry con el mismo wamid SÍ debe procesarse (no descartado como duplicado)
    const retry = await handleWebhookPost(raw, sig, {
      verifyToken: 'v',
      appSecret: 'sec',
      stateStore,
      router: flakyRouter,
      logger,
    });
    assert.equal(retry.statusCode, 200);
    assert.equal(retry.body.processed, 1);
    assert.equal(retry.body.ignoredDuplicates, 0);

    // Scheduler poison-pill: job #1 con orden inexistente 999999 (404) se cancela y NO frena job #2
    const whatsapp = new InMemoryWhatsAppClient();
    await stateStore.saveConversation({
      phoneKey: '5491170404000',
      customerPhone: '5491170404000',
      activeAgent: 'pedidos-minoristas',
      activeOrderId: 704,
      stage: 'shipped',
      handoffActive: false,
      handoffReason: null,
      lastCustomerMessageAt: '2026-12-28T22:00:00.000Z',
      reminderSentForOrderId: null,
      deliveryCheckSentForOrderId: null,
      pendingReceipt: null,
      updatedAt: '2026-12-28T22:00:00.000Z',
    });
    await stateStore.saveConversation({
      phoneKey: '5491100009999',
      customerPhone: '5491100009999',
      activeAgent: 'pedidos-minoristas',
      activeOrderId: 999999,
      stage: 'shipped',
      handoffActive: false,
      handoffReason: null,
      lastCustomerMessageAt: '2026-12-28T22:00:00.000Z',
      reminderSentForOrderId: null,
      deliveryCheckSentForOrderId: null,
      pendingReceipt: null,
      updatedAt: '2026-12-28T22:00:00.000Z',
    });
    await stateStore.scheduleJob({
      id: 'job-missing-order',
      type: 'delivery_check_2h',
      ordenId: 999999,
      phoneKey: '5491100009999',
      runAt: '2026-12-28T23:00:00.000Z',
      status: 'pending',
      createdAt: '2026-12-28T22:00:00.000Z',
    });
    await stateStore.scheduleJob({
      id: 'job-valid-order',
      type: 'delivery_check_2h',
      ordenId: 704,
      phoneKey: '5491170404000',
      runAt: '2026-12-28T23:00:00.000Z',
      status: 'pending',
      createdAt: '2026-12-28T22:00:00.000Z',
    });

    const summary = await runDueScheduledJobs(
      { config: TEST_CONFIG, mateApi, whatsapp, stateStore, logger },
      new Date('2026-12-29T00:00:00.000Z'),
    );
    assert.equal(summary.cancelled, 1);
    assert.equal(summary.deliveryChecksSent, 1);
    assert.equal(summary.failed, 0);
  });

  it('B-4: no envía delivery_check si conv es null y pickup:done tras >24 h cierra en backend y avisa al admin sin fallar', async () => {
    const { whatsapp, stateStore, logger, router, setNow } = buildHarness('2026-12-28T23:00:00.000Z');

    // Scheduler sin conversación previa → cancelado fail-closed
    await stateStore.scheduleJob({
      id: 'job-no-conv',
      type: 'delivery_check_2h',
      ordenId: 704,
      phoneKey: '5491170404000',
      runAt: '2026-12-28T23:00:00.000Z',
      status: 'pending',
      createdAt: '2026-12-28T22:00:00.000Z',
    });
    const sched = await runDueScheduledJobs(
      { config: TEST_CONFIG, mateApi, whatsapp, stateStore, logger },
      new Date('2026-12-28T23:10:00.000Z'),
    );
    assert.equal(sched.deliveryChecksSent, 0);
    assert.equal(sched.cancelled, 1);

    // Retiro en local 48 h después del último mensaje del cliente → marca entregado y avisa al admin con link wa.me
    await stateStore.saveConversation({
      phoneKey: '5491170606000',
      customerPhone: '5491170606000',
      activeAgent: 'pedidos-minoristas',
      activeOrderId: 706,
      stage: 'ready_to_ship',
      handoffActive: false,
      handoffReason: null,
      lastCustomerMessageAt: '2026-12-28T10:00:00.000Z',
      reminderSentForOrderId: null,
      deliveryCheckSentForOrderId: null,
      pendingReceipt: null,
      updatedAt: '2026-12-28T10:00:00.000Z',
    });
    setNow('2026-12-30T15:00:00.000Z'); // +53 horas

    const pickupRes = await router.route(
      makeMsg({
        from: ADMIN_PHONE,
        kind: 'interactive_button',
        buttonId: ButtonIds.markPickedUp(706),
        buttonTitle: 'Confirmar retiro',
      }),
    );
    assert.equal(pickupRes.action, 'admin_marked_picked_up');
    assert.equal(stub.getOrder(706)?.estado, 'entregado');
    // No se envió mensaje al cliente fuera de la ventana gratis de 24 h
    assert.equal(whatsapp.sent.some((m) => m.to === '5491170606000'), false);
    // El admin sí recibió confirmación + advertencia con link wa.me
    const adminMsg = whatsapp.sent.filter((m) => m.to === ADMIN_PHONE).at(-1);
    assert.match(adminMsg?.body ?? '', /entregado/);
    assert.match(adminMsg?.body ?? '', /wa\.me\/5491170606000/);
  });

  it('B-5: pay:reject no corrompe orden en para_enviar, busca órdenes en enviado sin #id y evita 409 en no_resuelto', async () => {
    const { whatsapp, stateStore, router } = buildHarness();

    // 1. pay:reject sobre orden #703 ya en para_enviar → bloqueado
    await stateStore.saveConversation({
      phoneKey: '5491170303000',
      customerPhone: '5491170303000',
      activeAgent: 'pedidos-minoristas',
      activeOrderId: 703,
      stage: 'ready_to_ship',
      handoffActive: false,
      handoffReason: null,
      lastCustomerMessageAt: '2026-12-28T22:50:00.000Z',
      reminderSentForOrderId: null,
      deliveryCheckSentForOrderId: null,
      pendingReceipt: null,
      updatedAt: '2026-12-28T22:50:00.000Z',
    });
    const rej = await router.route(
      makeMsg({
        from: ADMIN_PHONE,
        kind: 'interactive_button',
        buttonId: ButtonIds.rejectPayment(703),
        buttonTitle: 'Rechazar comprobante',
      }),
    );
    assert.equal(rej.action, 'admin_pay_reject_invalid_state');
    assert.equal((await stateStore.getConversation('5491170303000'))?.stage, 'ready_to_ship');
    assert.equal(whatsapp.sent.some((m) => m.to === '5491170303000'), false);

    // 2. Cliente con orden #704 en 'enviado' escribe sin #id y sin conversación previa → lo encuentra
    const foundShipped = await router.route(
      makeMsg({ from: '5491170404000', text: 'Hola, cómo viene mi envío?' }),
    );
    assert.equal(foundShipped.action, 'order_shipped_prompt');

    // 3. Cliente intenta editar dirección en orden #705 en estado 'no_resuelto' → respuesta controlada sin 409
    await router.route(makeMsg({ from: '5491170505000', text: 'Pedido #705' }));
    const editNoResuelto = await router.route(
      makeMsg({ from: '5491170505000', text: 'Dirección: Nueva Calle 123' }),
    );
    assert.equal(editNoResuelto.action, 'edit_address_rejected_state');
  });
});
