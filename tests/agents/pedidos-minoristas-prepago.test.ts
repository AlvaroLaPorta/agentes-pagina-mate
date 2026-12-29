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

const SERVICE_TOKEN = 'synthetic-token-task4';
const ADMIN_PHONE = '5491100001111';

const TEST_CONFIG: PedidosMinoristasConfig = {
  storeName: 'Encontrarte Infusiones',
  storeUrl: 'https://encontrarte.example.com',
  primaryAdminPhone: ADMIN_PHONE,
  bankDetails: {
    alias: 'ENCONTRARTE.MATES',
    cbu: '0000003100012345678901',
    titular: 'Encontrarte Infusiones',
    banco: 'Banco Demo',
  },
  pickupDetails: {
    direccion: 'Av. Demo 456, CABA',
    horarios: 'Lunes a viernes de 10 a 18 h',
  },
};

function makeOrder(overrides: Partial<Orden> = {}): Orden {
  return {
    id: 301,
    cliente_nombre: 'Sofía Pérez',
    cliente_email: 'sofia@example.com',
    cliente_telefono: '11 6666-1111',
    estado: 'registrado',
    canal: 'web',
    tipo_cliente: 'minorista',
    cliente_mayorista_id: null,
    usuario_id: null,
    vence_at: '2026-12-29T22:00:00.000Z',
    pagado_sin_registro: false,
    subtotal: 15000,
    descuento: 0,
    total: 15000,
    metodo_envio: 'Envío a domicilio',
    direccion_envio: 'Calle Vieja 100',
    notas: null,
    items: [
      {
        id: 1,
        orden_id: 301,
        producto_id: 10,
        variante_id: null,
        presentacion_id: 10,
        nombre_producto: 'Bombilla Pico de Loro Acero',
        cantidad: 1,
        precio_unitario: 15000,
      },
    ],
    created_at: '2026-12-28T22:00:00.000Z',
    ...overrides,
  };
}

function makeIncoming(
  overrides: Partial<NormalizedIncomingMessage> & { from: string },
): NormalizedIncomingMessage {
  return {
    wamid: `wamid.${Math.random().toString(36).slice(2)}`,
    contactName: 'Cliente Demo',
    phoneNumberId: '100200',
    timestampIso: '2026-12-28T22:10:00.000Z',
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

describe('Resolución de pedido minorista, tráfico mixto y pre-pago (Task 4)', () => {
  let stub: MateApiStubHandle;
  let mateApi: HttpMateApiClient;

  before(async () => {
    stub = await createMateApiStubServer({
      serviceToken: SERVICE_TOKEN,
      initialOrders: [
        makeOrder({ id: 301, cliente_telefono: '11 6666-1111' }),
        makeOrder({ id: 302, cliente_telefono: '+54 9 11 7777-2222' }),
        makeOrder({ id: 303, cliente_telefono: '+54 9 11 8888-3333' }),
        makeOrder({
          id: 304,
          cliente_telefono: '+54 9 11 9999-4444',
          tipo_cliente: 'mayorista',
          cliente_mayorista_id: 5,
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
      now: () => new Date('2026-12-28T22:15:00.000Z'),
    });
    const router = new MessageRouter({
      adminPhones: [ADMIN_PHONE],
      agents: [agent],
      stateStore,
      logger,
    });
    return { whatsapp, stateStore, router };
  }

  it('resuelve por #id, edita dirección, guía ante cambio de ítems y pasa a espera de pago al confirmar (AC-3, AC-4)', async () => {
    const { whatsapp, stateStore, router } = buildHarness();
    const clientPhone = '5491166661111';

    // 1. Mensaje prearmado de la web con #301
    const r1 = await router.route(
      makeIncoming({
        from: clientPhone,
        text: 'Hola! Vengo de la tienda online. Quiero confirmar mi pedido #301.',
      }),
    );
    assert.equal(r1.status, 'routed_client');
    assert.equal(r1.action, 'order_summary_sent');
    assert.match(whatsapp.sent[0]?.body ?? '', /Pedido #301/);

    // 2. Corrige dirección antes de confirmar
    const r2 = await router.route(
      makeIncoming({
        from: clientPhone,
        text: 'Dirección: Av. Cabildo 2200, Piso 2',
      }),
    );
    assert.equal(r2.action, 'address_updated');
    assert.equal(stub.getOrder(301)?.direccion_envio, 'Av. Cabildo 2200, Piso 2');

    // 3. Pide cambiar productos/cantidades → guiado a web o admin, sin tocar ítems
    const r3 = await router.route(
      makeIncoming({
        from: clientPhone,
        text: '¿Me podés agregar una yerba de 1kg?',
      }),
    );
    assert.equal(r3.action, 'edit_items_guided');
    assert.equal(stub.getOrder(301)?.items.length, 1);

    // 4. Confirma por botón → envía alias/CBU y programa recordatorio <24h
    const r4 = await router.route(
      makeIncoming({
        from: clientPhone,
        kind: 'interactive_button',
        buttonId: ButtonIds.confirmOrder(301),
        buttonTitle: 'Confirmar pedido',
      }),
    );
    assert.equal(r4.action, 'order_confirmed_awaiting_payment');
    const paymentMsg = whatsapp.sent.at(-1)?.body ?? '';
    assert.match(paymentMsg, /ENCONTRARTE\.MATES/);
    assert.match(paymentMsg, /Uber se coordina\/abona aparte/);

    const conv = await stateStore.getConversation(clientPhone);
    assert.equal(conv?.stage, 'awaiting_payment');
  });

  it('busca orden minorista por teléfono cuando no viene #id y permite cancelar restituyendo stock (AC-3, AC-4)', async () => {
    const { whatsapp, router } = buildHarness();
    const clientPhone = '5491177772222';

    const r1 = await router.route(
      makeIncoming({
        from: clientPhone,
        text: 'Hola! Acabo de hacer un pedido en la página',
      }),
    );
    assert.equal(r1.action, 'order_summary_sent');
    assert.match(whatsapp.sent[0]?.body ?? '', /Pedido #302/);

    const r2 = await router.route(
      makeIncoming({
        from: clientPhone,
        text: 'Al final quiero cancelarlo porque me confundí',
      }),
    );
    assert.equal(r2.action, 'order_cancelled');
    assert.equal(stub.getOrder(302)?.estado, 'cancelado');
    assert.equal(stub.getStockRestitutions(302), 1);
  });

  it('deriva al admin y pausa el bot ante Pedido MAYORISTA o consulta sin pedido activo (AC-3)', async () => {
    const { whatsapp, stateStore, router } = buildHarness();

    // Caso A: Pedido MAYORISTA en texto
    const mayoristaPhone = '5491199994444';
    const rMay = await router.route(
      makeIncoming({
        from: mayoristaPhone,
        text: 'Hola! Quiero confirmar mi *Pedido MAYORISTA #304*.',
      }),
    );
    assert.equal(rMay.action, 'handoff:pedido_mayorista');
    const adminAlertMay = whatsapp.sent.find((m) => m.to === ADMIN_PHONE);
    assert.match(adminAlertMay?.body ?? '', /MAYORISTA #304/);
    assert.match(adminAlertMay?.body ?? '', /https:\/\/wa\.me\/5491199994444/);
    assert.equal((await stateStore.getConversation(mayoristaPhone))?.handoffActive, true);

    // Segundo mensaje del mayorista queda silenciado por handoff
    const rMay2 = await router.route(
      makeIncoming({ from: mayoristaPhone, text: '¿Hola?' }),
    );
    assert.equal(rMay2.status, 'paused_handoff');

    // Caso B: Consulta sin pedido minorista activo
    const unknownPhone = '5491122220000';
    const rUnk = await router.route(
      makeIncoming({ from: unknownPhone, text: 'Hola, qué yerbas tienen?' }),
    );
    assert.equal(rUnk.action, 'handoff:sin_pedido_activo');
    assert.equal((await stateStore.getConversation(unknownPhone))?.handoffActive, true);
  });

  it('bloquea acceso a una orden ajena por #id (prevención IDOR) sin filtrar dirección ni ítems (AC-11)', async () => {
    const { whatsapp, router } = buildHarness();
    const attackerPhone = '5491100009999';

    const r = await router.route(
      makeIncoming({
        from: attackerPhone,
        text: 'Hola! Quiero confirmar mi pedido #303',
      }),
    );
    assert.equal(r.action, 'handoff:telefono_no_coincide');
    const replyToAttacker = whatsapp.sent.find((m) => m.to === attackerPhone)?.body ?? '';
    assert.equal(replyToAttacker.includes('Calle Vieja'), false);
    assert.equal(replyToAttacker.includes('Bombilla'), false);
    assert.equal(stub.getOrder(303)?.estado, 'registrado');
  });
});
