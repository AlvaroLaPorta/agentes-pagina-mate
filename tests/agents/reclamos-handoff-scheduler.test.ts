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
import { runDueScheduledJobs } from '../../src/handlers/scheduler-worker.ts';

const SERVICE_TOKEN = 'synthetic-token-task7';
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
  paymentReminderHours: 6,
  deliveryCheckHours: 2,
};

function makeOrder(overrides: Partial<Orden> = {}): Orden {
  return {
    id: 601,
    cliente_nombre: 'Valeria Ruiz',
    cliente_email: 'valeria@example.com',
    cliente_telefono: '+54 9 11 6010-1000',
    estado: 'registrado',
    canal: 'web',
    tipo_cliente: 'minorista',
    cliente_mayorista_id: null,
    usuario_id: null,
    vence_at: '2026-12-29T22:00:00.000Z',
    pagado_sin_registro: false,
    subtotal: 19000,
    descuento: 0,
    total: 19000,
    metodo_envio: 'Envío a domicilio',
    direccion_envio: 'Av. Belgrano 1500, CABA',
    notas: null,
    items: [
      {
        id: 1,
        orden_id: 601,
        producto_id: 5,
        variante_id: null,
        presentacion_id: 5,
        nombre_producto: 'Mate Camionero Premium',
        cantidad: 1,
        precio_unitario: 19000,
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

describe('Reclamos, handoff humano y scheduler (<24 h y 2 h) (Task 7)', () => {
  let stub: MateApiStubHandle;
  let mateApi: HttpMateApiClient;

  before(async () => {
    stub = await createMateApiStubServer({
      serviceToken: SERVICE_TOKEN,
      sesionCajaMinoristaAbierta: true,
      initialOrders: [
        makeOrder({
          id: 601,
          cliente_telefono: '+54 9 11 6010-1000',
          estado: 'enviado',
        }),
        makeOrder({
          id: 602,
          cliente_telefono: '+54 9 11 6020-2000',
          estado: 'enviado',
        }),
        makeOrder({
          id: 603,
          cliente_telefono: '+54 9 11 6030-3000',
          estado: 'registrado',
          vence_at: '2026-12-29T22:00:00.000Z',
        }),
        makeOrder({
          id: 604,
          cliente_telefono: '+54 9 11 6040-4000',
          estado: 'registrado',
          vence_at: '2026-12-30T22:00:00.000Z',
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

  function buildHarness(baseDateIso = '2026-12-28T23:00:00.000Z') {
    let currentTime = new Date(baseDateIso);
    const whatsapp = new InMemoryWhatsAppClient();
    const stateStore = new InMemoryStateStore();
    const logger = createStructuredLogger(() => {});
    const agent = createPedidosMinoristasAgent({
      config: TEST_CONFIG,
      mateApi,
      whatsapp,
      llm: new MockLlmProvider(),
      now: () => currentTime,
    });
    const router = new MessageRouter({
      adminPhones: [ADMIN_PHONE],
      agents: [agent],
      stateStore,
      logger,
    });
    const setNow = (iso: string) => {
      currentTime = new Date(iso);
    };
    return { whatsapp, stateStore, logger, router, setNow, getNow: () => currentTime };
  }

  it('registra reclamo con foto, pausa el bot, alerta al admin con wa.me y reactiva solo al cerrar el caso (AC-9)', async () => {
    const { whatsapp, stateStore, router } = buildHarness();
    const clientPhone = '5491160101000';

    await stateStore.saveConversation({
      phoneKey: clientPhone,
      customerPhone: clientPhone,
      activeAgent: 'pedidos-minoristas',
      activeOrderId: 601,
      stage: 'awaiting_delivery_confirmation',
      handoffActive: false,
      handoffReason: null,
      lastCustomerMessageAt: '2026-12-28T22:30:00.000Z',
      reminderSentForOrderId: null,
      deliveryCheckSentForOrderId: 601,
      pendingReceipt: null,
      updatedAt: '2026-12-28T22:30:00.000Z',
    });

    // 1. Cliente toca "Tuve un problema"
    const r1 = await router.route(
      makeMsg({
        from: clientPhone,
        kind: 'interactive_button',
        buttonId: ButtonIds.deliveryIssue(601),
        buttonTitle: 'Tuve un problema',
      }),
    );
    assert.equal(r1.action, 'delivery_issue_prompted');

    // 2. Cliente envía detalle + foto del problema
    const r2 = await router.route(
      makeMsg({
        from: clientPhone,
        kind: 'image',
        mediaId: 'MEDIA_BROKEN_MATE_601',
        mediaMimeType: 'image/jpeg',
        text: 'El mate llegó rajado en el borde',
      }),
    );
    assert.equal(r2.action, 'handoff:reclamo_entrega');

    const claims = await stateStore.listClaimsByOrder(601);
    assert.equal(claims.length, 1);
    assert.equal(claims[0]?.status, 'open');
    assert.equal(claims[0]?.mediaId, 'MEDIA_BROKEN_MATE_601');
    assert.match(claims[0]?.description ?? '', /rajado/);

    const adminAlert = whatsapp.sent.filter((m) => m.to === ADMIN_PHONE).at(-1);
    assert.match(adminAlert?.body ?? '', /RECLAMO EN ENTREGA/);
    assert.match(adminAlert?.body ?? '', /https:\/\/wa\.me\/5491160101000/);
    assert.equal(adminAlert?.buttons?.[0]?.id, ButtonIds.closeHandoffByOrder(601));

    // 3. Mensajes posteriores del cliente quedan silenciados mientras handoff esté activo
    const silenced = await router.route(
      makeMsg({ from: clientPhone, text: '¿Pueden responderme?' }),
    );
    assert.equal(silenced.status, 'paused_handoff');

    // 4. Admin cierra el caso y reactiva el bot
    const closeOutcome = await router.route(
      makeMsg({
        from: ADMIN_PHONE,
        kind: 'interactive_button',
        buttonId: ButtonIds.closeHandoffByOrder(601),
        buttonTitle: 'Cerrar / Reactivar',
      }),
    );
    assert.equal(closeOutcome.action, 'admin_handoff_closed');
    assert.equal((await stateStore.getConversation(clientPhone))?.handoffActive, false);
    assert.equal((await stateStore.listClaimsByOrder(601))[0]?.status, 'resolved');

    // 5. Ahora el bot vuelve a responder al cliente
    const resumed = await router.route(
      makeMsg({ from: clientPhone, text: 'Gracias por el reemplazo!' }),
    );
    assert.equal(resumed.status, 'routed_client');
  });

  it('dispara timer de entrega a las 2 h una sola vez y no dispara si ya fue entregado (AC-8)', async () => {
    const { whatsapp, stateStore, logger } = buildHarness();
    const clientPhone = '5491160202000';

    await stateStore.saveConversation({
      phoneKey: clientPhone,
      customerPhone: clientPhone,
      activeAgent: 'pedidos-minoristas',
      activeOrderId: 602,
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
      id: 'delivery-check:602',
      type: 'delivery_check_2h',
      ordenId: 602,
      phoneKey: clientPhone,
      runAt: '2026-12-29T01:00:00.000Z',
      status: 'pending',
      createdAt: '2026-12-28T23:00:00.000Z',
    });

    // Antes de las 2 h → nada vence todavía
    const early = await runDueScheduledJobs(
      { config: TEST_CONFIG, mateApi, whatsapp, stateStore, logger },
      new Date('2026-12-29T00:30:00.000Z'),
    );
    assert.equal(early.checked, 0);

    // Cumplidas las 2 h → envía consulta interactiva
    const due = await runDueScheduledJobs(
      { config: TEST_CONFIG, mateApi, whatsapp, stateStore, logger },
      new Date('2026-12-29T01:05:00.000Z'),
    );
    assert.equal(due.deliveryChecksSent, 1);
    assert.equal(whatsapp.sent.length, 1);

    // Si se reagendara accidentalmente tras entregar, se cancela sin reenviar
    await mateApi.cambiarEstadoOrden(602, { estado: 'entregado' });
    await stateStore.scheduleJob({
      id: 'delivery-check:602:dup',
      type: 'delivery_check_2h',
      ordenId: 602,
      phoneKey: clientPhone,
      runAt: '2026-12-29T01:10:00.000Z',
      status: 'pending',
      createdAt: '2026-12-28T23:00:00.000Z',
    });
    const afterDelivered = await runDueScheduledJobs(
      { config: TEST_CONFIG, mateApi, whatsapp, stateStore, logger },
      new Date('2026-12-29T01:15:00.000Z'),
    );
    assert.equal(afterDelivered.deliveryChecksSent, 0);
    assert.equal(afterDelivered.cancelled, 1);
    assert.equal(whatsapp.sent.length, 1);
  });

  it('envía 1 solo recordatorio <24 h dentro de la ventana gratis de Meta y bloquea envíos fuera de 24 h (AC-10)', async () => {
    const { whatsapp, stateStore, logger, router } = buildHarness('2026-12-28T23:00:00.000Z');
    const client603 = '5491160303000';
    const client604 = '5491160404000';

    // Cliente 603 confirma a las 23:00 → agenda recordatorio a las +6 h (05:00 del día siguiente)
    await router.route(makeMsg({ from: client603, text: 'Pedido #603' }));
    await router.route(
      makeMsg({
        from: client603,
        kind: 'interactive_button',
        buttonId: ButtonIds.confirmOrder(603),
        buttonTitle: 'Confirmar pedido',
      }),
    );

    const sentBefore = whatsapp.sent.length;
    const runOk = await runDueScheduledJobs(
      { config: TEST_CONFIG, mateApi, whatsapp, stateStore, logger },
      new Date('2026-12-29T06:00:00.000Z'),
    );
    assert.equal(runOk.remindersSent, 1);
    assert.equal(whatsapp.sent.length, sentBefore + 1);
    assert.match(whatsapp.sent.at(-1)?.body ?? '', /Pedido #603/);

    // Cliente 604 confirma pero el scheduler recién corre a las +25 h (fuera de ventana gratuita Meta)
    await router.route(makeMsg({ from: client604, text: 'Pedido #604' }));
    await router.route(
      makeMsg({
        from: client604,
        kind: 'interactive_button',
        buttonId: ButtonIds.confirmOrder(604),
        buttonTitle: 'Confirmar pedido',
      }),
    );

    const sentBeforeExpired = whatsapp.sent.length;
    const runExpired = await runDueScheduledJobs(
      { config: TEST_CONFIG, mateApi, whatsapp, stateStore, logger },
      new Date('2026-12-30T00:10:00.000Z'), // > 24 h después de 2026-12-28T23:00:00Z
    );
    assert.equal(runExpired.remindersSent, 0);
    assert.equal(runExpired.cancelled, 1);
    assert.equal(whatsapp.sent.length, sentBeforeExpired);
  });
});
