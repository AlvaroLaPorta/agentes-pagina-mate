import { createHmac } from 'node:crypto';
import { createPedidosMinoristasAgent } from '../src/agents/pedidos-minoristas/index.ts';
import {
  ButtonIds,
  type PedidosMinoristasConfig,
} from '../src/agents/pedidos-minoristas/machine.ts';
import { createLlmProvider } from '../src/clients/llm.client.ts';
import { HttpMateApiClient } from '../src/clients/mate-api.client.ts';
import { InMemoryWhatsAppClient } from '../src/clients/whatsapp.client.ts';
import type { Orden } from '../src/contracts/mate-api.contract.ts';
import { createMateApiStubServer } from '../src/contracts/mate-api-stub.ts';
import { createStructuredLogger } from '../src/core/redaction.ts';
import { MessageRouter } from '../src/core/router.ts';
import { InMemoryStateStore } from '../src/core/state-store.ts';
import { handleWebhookPost } from '../src/handlers/whatsapp-webhook.ts';

const DEMO_SECRET = 'demo-meta-app-secret';
const DEMO_SERVICE_TOKEN = 'demo-service-token';
const ADMIN_PHONE = '5491100001111';

const DEMO_CONFIG: PedidosMinoristasConfig = {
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

function makeDemoOrder(overrides: Partial<Orden>): Orden {
  return {
    id: 1001,
    cliente_nombre: 'Lucía Demo',
    cliente_email: 'lucia@example.com',
    cliente_telefono: '+54 9 11 5555-1001',
    estado: 'registrado',
    canal: 'web',
    tipo_cliente: 'minorista',
    cliente_mayorista_id: null,
    usuario_id: null,
    vence_at: '2026-12-29T22:00:00.000Z',
    pagado_sin_registro: false,
    subtotal: 26500,
    descuento: 0,
    total: 26500,
    metodo_envio: 'Envío a domicilio',
    direccion_envio: 'Av. Santa Fe 1500, CABA',
    notas: null,
    items: [
      {
        id: 1,
        orden_id: 1001,
        producto_id: 7,
        variante_id: null,
        presentacion_id: 7,
        nombre_producto: 'Mate Imperial Calabaza + Bombilla',
        cantidad: 1,
        precio_unitario: 26500,
      },
    ],
    created_at: '2026-12-28T22:00:00.000Z',
    ...overrides,
  };
}

function buildWebhookBody(message: Record<string, unknown>, from: string, contactName: string): Buffer {
  return Buffer.from(
    JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'WABA_DEMO',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: { phone_number_id: '100200' },
                contacts: [{ wa_id: from, profile: { name: contactName } }],
                messages: [{ id: `wamid.${Math.random().toString(36).slice(2)}`, from, ...message }],
              },
            },
          ],
        },
      ],
    }),
  );
}

async function runDemo() {
  const stub = await createMateApiStubServer({
    serviceToken: DEMO_SERVICE_TOKEN,
    sesionCajaMinoristaAbierta: false, // demuestra cobro nocturno con caja cerrada
    initialOrders: [
      makeDemoOrder({ id: 1001, cliente_telefono: '+54 9 11 5555-1001' }),
      makeDemoOrder({
        id: 1002,
        cliente_nombre: 'Martín Demo',
        cliente_telefono: '+54 9 11 5555-1002',
        estado: 'enviado',
      }),
      makeDemoOrder({
        id: 1003,
        cliente_nombre: 'Sofía Demo',
        cliente_telefono: '+54 9 11 5555-1003',
        metodo_envio: 'Retiro en local',
        direccion_envio: null,
      }),
    ],
  });

  const mateApi = new HttpMateApiClient({
    baseUrl: stub.baseUrl,
    serviceToken: DEMO_SERVICE_TOKEN,
  });
  const whatsapp = new InMemoryWhatsAppClient();
  const stateStore = new InMemoryStateStore();
  const logger = createStructuredLogger(() => {});
  const llm = createLlmProvider({ provider: 'mock' });
  const agent = createPedidosMinoristasAgent({
    config: DEMO_CONFIG,
    mateApi,
    whatsapp,
    llm,
  });
  const router = new MessageRouter({
    adminPhones: [ADMIN_PHONE],
    agents: [agent],
    stateStore,
    logger,
  });

  const webhookDeps = {
    verifyToken: 'demo-verify',
    appSecret: DEMO_SECRET,
    stateStore,
    router,
    logger,
  };

  let printedCount = 0;
  const sendSigned = async (
    label: string,
    from: string,
    contactName: string,
    message: Record<string, unknown>,
  ) => {
    const raw = buildWebhookBody(message, from, contactName);
    const sig = `sha256=${createHmac('sha256', DEMO_SECRET).update(raw).digest('hex')}`;
    console.log(`\n▶ ${label}`);
    await handleWebhookPost(raw, sig, webhookDeps);
    for (const msg of whatsapp.sent.slice(printedCount)) {
      const dest = msg.to === ADMIN_PHONE ? 'ADMIN' : 'CLIENTE';
      const btns = msg.buttons ? ` [Botones: ${msg.buttons.map((b) => b.title).join(' | ')}]` : '';
      console.log(`  ← [${dest}] ${msg.body.replace(/\n/g, '\n     ')}${btns}`);
    }
    printedCount = whatsapp.sent.length;
  };

  try {
    console.log('=== DEMO LOCAL OFFLINE (LLM_PROVIDER=mock) — Encontrarte Infusiones ===');

    // Escenario 1: Envío a domicilio por Uber Flash (caja cerrada)
    const c1 = '5491155551001';
    await sendSigned('Cliente inicia desde checkout web (#1001)', c1, 'Lucía Demo', {
      type: 'text',
      text: { body: 'Hola! Vengo de la tienda online. Quiero confirmar mi pedido #1001.' },
    });
    await sendSigned('Cliente corrige dirección antes de pagar', c1, 'Lucía Demo', {
      type: 'text',
      text: { body: 'Dirección: Av. Santa Fe 1550, Piso 5B' },
    });
    await sendSigned('Cliente confirma pedido', c1, 'Lucía Demo', {
      type: 'interactive',
      interactive: {
        type: 'button_reply',
        button_reply: { id: ButtonIds.confirmOrder(1001), title: 'Confirmar pedido' },
      },
    });
    whatsapp.registerMedia('MEDIA_DEMO_1001', {
      mimeType: 'image/jpeg',
      buffer: Buffer.from(
        JSON.stringify({ amount: 26500, date: '2026-12-28', reference: 'TRF-1001', confidence: 'high' }),
      ),
    });
    await sendSigned('Cliente envía comprobante de transferencia', c1, 'Lucía Demo', {
      type: 'image',
      image: { id: 'MEDIA_DEMO_1001', mime_type: 'image/jpeg' },
    });
    await sendSigned('Admin aprueba pago (caja presencial cerrada)', ADMIN_PHONE, 'Admin', {
      type: 'interactive',
      interactive: {
        type: 'button_reply',
        button_reply: { id: ButtonIds.approvePayment(1001), title: 'Aprobar pago' },
      },
    });
    await sendSigned('Admin despacha por Uber Flash con link', ADMIN_PHONE, 'Admin', {
      type: 'text',
      text: { body: '/despachado 1001 https://m.uber.com/demo-1001' },
    });
    await sendSigned('Admin marca "Ya llegó"', ADMIN_PHONE, 'Admin', {
      type: 'interactive',
      interactive: {
        type: 'button_reply',
        button_reply: { id: ButtonIds.markArrived(1001), title: 'Ya llegó' },
      },
    });
    await sendSigned('Cliente confirma recepción', c1, 'Lucía Demo', {
      type: 'interactive',
      interactive: {
        type: 'button_reply',
        button_reply: { id: ButtonIds.deliveryOk(1001), title: 'Recibí todo bien' },
      },
    });

    // Escenario 2: Reclamo + handoff + reactivación
    const c2 = '5491155551002';
    await sendSigned('Cliente #1002 reporta problema en entrega', c2, 'Martín Demo', {
      type: 'interactive',
      interactive: {
        type: 'button_reply',
        button_reply: { id: ButtonIds.deliveryIssue(1002), title: 'Tuve un problema' },
      },
    });
    await sendSigned('Cliente #1002 envía detalle + foto del problema', c2, 'Martín Demo', {
      type: 'image',
      image: {
        id: 'MEDIA_ISSUE_1002',
        mime_type: 'image/jpeg',
        caption: 'Llegó la bombilla doblada',
      },
    });
    await sendSigned('Admin cierra caso y reactiva el bot (#1002)', ADMIN_PHONE, 'Admin', {
      type: 'interactive',
      interactive: {
        type: 'button_reply',
        button_reply: { id: ButtonIds.closeHandoffByOrder(1002), title: 'Cerrar / Reactivar' },
      },
    });

    // Escenario 3: Retiro en local (#1003)
    const c3 = '5491155551003';
    await sendSigned('Cliente #1003 inicia pedido Retiro en local', c3, 'Sofía Demo', {
      type: 'text',
      text: { body: 'Hola! Quiero confirmar mi pedido #1003.' },
    });
    await sendSigned('Cliente #1003 confirma y manda comprobante', c3, 'Sofía Demo', {
      type: 'interactive',
      interactive: {
        type: 'button_reply',
        button_reply: { id: ButtonIds.confirmOrder(1003), title: 'Confirmar pedido' },
      },
    });
    whatsapp.registerMedia('MEDIA_DEMO_1003', {
      mimeType: 'application/pdf',
      buffer: Buffer.from(
        JSON.stringify({ amount: 26500, date: '2026-12-28', reference: 'TRF-1003', confidence: 'high' }),
      ),
    });
    await sendSigned('Cliente #1003 envía PDF de comprobante', c3, 'Sofía Demo', {
      type: 'document',
      document: { id: 'MEDIA_DEMO_1003', mime_type: 'application/pdf', filename: 'comp.pdf' },
    });
    await sendSigned('Admin aprueba pago Retiro en local (#1003)', ADMIN_PHONE, 'Admin', {
      type: 'interactive',
      interactive: {
        type: 'button_reply',
        button_reply: { id: ButtonIds.approvePayment(1003), title: 'Aprobar pago' },
      },
    });
    await sendSigned('Admin confirma retiro en local (#1003)', ADMIN_PHONE, 'Admin', {
      type: 'interactive',
      interactive: {
        type: 'button_reply',
        button_reply: { id: ButtonIds.markPickedUp(1003), title: 'Confirmar retiro' },
      },
    });

    console.log('\n=== RESUMEN DE ESTADOS EN PAGINA-WEB-MATE (STUB) ===');
    console.log(`Pedido #1001 (Envío Uber):   estado=${stub.getOrder(1001)?.estado}, cobros=${stub.getOrder(1001)?.cobros?.length}`);
    console.log(`Pedido #1002 (Reclamo):      estado=${stub.getOrder(1002)?.estado}, reclamos=${(await stateStore.listClaimsByOrder(1002)).length} (status=${(await stateStore.listClaimsByOrder(1002))[0]?.status})`);
    console.log(`Pedido #1003 (Retiro local): estado=${stub.getOrder(1003)?.estado}, cobros=${stub.getOrder(1003)?.cobros?.length}`);
  } finally {
    await stub.close();
  }
}

runDemo().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
