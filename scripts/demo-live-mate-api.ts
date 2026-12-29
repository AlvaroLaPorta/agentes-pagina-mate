/**
 * Demo interactiva en vivo contra una instancia REAL de `Pagina-Web-Mate` (rama `main` sin modificar).
 *
 * Uso:
 *   1) Levantar `Pagina-Web-Mate/backend` en local (ej: `npm run dev:demo` en puerto 3000)
 *   2) Ejecutar:
 *        MATE_API_BASE_URL=http://127.0.0.1:3000 \
 *        MATE_API_ADMIN_EMAIL=admin@encontrarte.com \
 *        MATE_API_ADMIN_PASSWORD=<tu-password> \
 *        npm run demo:live
 *
 * Crea un pedido real vía `POST /api/ordenes` (usando el primer producto con stock del catálogo),
 * y ejecuta el flujo completo del agente minorista contra la base de datos real de `Pagina-Web-Mate`:
 *   registrado -> confirmación -> comprobante -> aprobación admin (cobro) -> para_enviar -> enviado -> entregado.
 */
import { createPedidosMinoristasAgent } from '../src/agents/pedidos-minoristas/index.ts';
import { ButtonIds } from '../src/agents/pedidos-minoristas/machine.ts';
import { MockLlmProvider } from '../src/clients/llm.client.ts';
import { HttpMateApiClient } from '../src/clients/mate-api.client.ts';
import { InMemoryWhatsAppClient } from '../src/clients/whatsapp.client.ts';
import { createStructuredLogger } from '../src/core/redaction.ts';
import { MessageRouter } from '../src/core/router.ts';
import { InMemoryStateStore } from '../src/core/state-store.ts';
import type { NormalizedIncomingMessage } from '../src/core/whatsapp-types.ts';

const baseUrl = (process.env.MATE_API_BASE_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
const adminEmail = process.env.MATE_API_ADMIN_EMAIL?.trim() ?? '';
const adminPassword = process.env.MATE_API_ADMIN_PASSWORD ?? '';
const customerPhone = process.env.DEMO_CUSTOMER_PHONE?.trim() || '5491155551234';
const adminPhone = process.env.DEMO_ADMIN_PHONE?.trim() || '5491100001111';

if (!adminEmail || !adminPassword) {
  console.error(
    'Definí MATE_API_ADMIN_EMAIL y MATE_API_ADMIN_PASSWORD (y opcionalmente MATE_API_BASE_URL) para correr la demo contra Pagina-Web-Mate.',
  );
  process.exit(1);
}

interface ProductoPublico {
  id: number;
  nombre: string;
  precio: number | string;
  stock: number;
}

async function crearPedidoRealEnTienda(): Promise<{ id: number; total: number }> {
  const prodRes = await fetch(`${baseUrl}/api/productos?limit=20`);
  if (!prodRes.ok) {
    throw new Error(`No se pudo consultar ${baseUrl}/api/productos (HTTP ${prodRes.status}).`);
  }
  const prodJson = (await prodRes.json()) as {
    data?: { productos?: ProductoPublico[] };
  };
  const producto = prodJson.data?.productos?.find((p) => Number(p.stock) >= 1);
  if (!producto) {
    throw new Error('No se encontró ningún producto con stock >= 1 en Pagina-Web-Mate.');
  }

  const orderRes = await fetch(`${baseUrl}/api/ordenes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      cliente_nombre: 'Cliente Demo Agente',
      cliente_telefono: '+54 9 11 5555-1234',
      metodo_envio: 'Envío a domicilio',
      direccion_envio: 'Av. Corrientes 1234, CABA',
      notas: 'Pedido de prueba end-to-end del agente',
      items: [{ producto_id: producto.id, cantidad: 1 }],
    }),
  });
  const orderJson = (await orderRes.json()) as {
    success?: boolean;
    message?: string;
    data?: { orden?: { id: number; total: number | string } };
  };
  if (!orderRes.ok || !orderJson.data?.orden) {
    throw new Error(
      `No se pudo crear el pedido de prueba (HTTP ${orderRes.status}): ${orderJson.message ?? 'error'}`,
    );
  }
  return {
    id: orderJson.data.orden.id,
    total: Number(orderJson.data.orden.total),
  };
}

let seq = 0;
function makeMsg(
  from: string,
  overrides: Partial<NormalizedIncomingMessage>,
): NormalizedIncomingMessage {
  seq += 1;
  return {
    wamid: `wamid.live.${seq}`,
    from,
    contactName: from === adminPhone ? 'Admin' : 'Cliente Demo',
    phoneNumberId: '100200',
    timestampIso: new Date().toISOString(),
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

async function main() {
  console.log(`\n🔌 Conectando a Pagina-Web-Mate en ${baseUrl} (modo admin_login, sin modificar ese repo)...`);

  const creado = await crearPedidoRealEnTienda();
  console.log(`🛒 Pedido real creado en Pagina-Web-Mate: #${creado.id} (total $${creado.total})`);

  const mateApi = new HttpMateApiClient({
    baseUrl,
    auth: { mode: 'admin_login', email: adminEmail, password: adminPassword },
    autoOpenCaja: true,
  });
  const whatsapp = new InMemoryWhatsAppClient();
  const stateStore = new InMemoryStateStore();
  const router = new MessageRouter({
    adminPhones: [adminPhone],
    agents: [
      createPedidosMinoristasAgent({
        config: {
          storeName: 'Encontrarte Infusiones',
          storeUrl: baseUrl,
          primaryAdminPhone: adminPhone,
          bankDetails: {
            alias: 'ENCONTRARTE.MATES',
            cbu: '0000003100012345678901',
            titular: 'Encontrarte Infusiones',
            banco: 'Banco Demo',
          },
          pickupDetails: {
            direccion: 'Av. Ejemplo 123, CABA',
            horarios: 'Lunes a viernes 10 a 18 h',
          },
        },
        mateApi,
        whatsapp,
        llm: new MockLlmProvider(),
      }),
    ],
    stateStore,
    logger: createStructuredLogger(() => {}),
  });

  whatsapp.registerMedia('media-live-1', {
    buffer: Buffer.from(`COMPROBANTE TRANSFERENCIA MONTO=${creado.total} REF=TRF-LIVE-${creado.id}`),
    mimeType: 'image/jpeg',
  });

  const steps: Array<[string, NormalizedIncomingMessage]> = [
    [
      '1) Cliente llega por WhatsApp con su #pedido',
      makeMsg(customerPhone, { text: `Hola! Hice el pedido #${creado.id} en la web` }),
    ],
    [
      '2) Cliente confirma el pedido',
      makeMsg(customerPhone, {
        kind: 'interactive_button',
        buttonId: ButtonIds.confirmOrder(creado.id),
        buttonTitle: 'Confirmar pedido',
      }),
    ],
    [
      '3) Cliente envía foto del comprobante de transferencia',
      makeMsg(customerPhone, {
        kind: 'image',
        mediaId: 'media-live-1',
        mediaMimeType: 'image/jpeg',
      }),
    ],
    [
      '4) Admin aprueba el pago (registra cobro en Pagina-Web-Mate y pasa a para_enviar)',
      makeMsg(adminPhone, {
        kind: 'interactive_button',
        buttonId: ButtonIds.approvePayment(creado.id),
        buttonTitle: 'Aprobar pago',
      }),
    ],
    [
      '5) Admin despacha por Uber Flash con link de seguimiento',
      makeMsg(adminPhone, { text: `/despachado ${creado.id} https://t.uber.com/demo-${creado.id}` }),
    ],
    [
      '6) Admin avisa que el envío llegó',
      makeMsg(adminPhone, {
        kind: 'interactive_button',
        buttonId: ButtonIds.markArrived(creado.id),
        buttonTitle: 'Ya llegó',
      }),
    ],
    [
      '7) Cliente confirma recepción correcta',
      makeMsg(customerPhone, {
        kind: 'interactive_button',
        buttonId: ButtonIds.deliveryOk(creado.id),
        buttonTitle: 'Recibí todo bien',
      }),
    ],
  ];

  for (const [label, inbound] of steps) {
    const res = await router.route(inbound);
    console.log(`  ✓ ${label} -> ${res.action}`);
  }

  const finalOrder = await mateApi.obtenerOrden(creado.id);
  console.log(
    `\n✅ Estado final en BD real de Pagina-Web-Mate: Pedido #${finalOrder.id} = "${finalOrder.estado}" (cobrado: $${finalOrder.cobrado ?? finalOrder.total}, saldo: $${finalOrder.saldo ?? 0})\n`,
  );
}

main().catch((err) => {
  console.error('❌ Error en demo:live:', err instanceof Error ? err.message : err);
  process.exit(1);
});
