import { createServer } from 'node:http';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createPedidosMinoristasAgent } from '../../src/agents/pedidos-minoristas/index.ts';
import { ButtonIds } from '../../src/agents/pedidos-minoristas/machine.ts';
import { MockLlmProvider } from '../../src/clients/llm.client.ts';
import { HttpMateApiClient } from '../../src/clients/mate-api.client.ts';
import { InMemoryWhatsAppClient } from '../../src/clients/whatsapp.client.ts';
import { loadRuntimeConfig } from '../../src/config/env.ts';
import {
  buildCobroIdempotencyKey,
  phonesMatch,
  type Orden,
} from '../../src/contracts/mate-api.contract.ts';
import { createStructuredLogger } from '../../src/core/redaction.ts';
import { MessageRouter } from '../../src/core/router.ts';
import { InMemoryStateStore } from '../../src/core/state-store.ts';
import type { NormalizedIncomingMessage } from '../../src/core/whatsapp-types.ts';

function sampleConfig() {
  return {
    storeName: 'Encontrarte Infusiones',
    storeUrl: 'https://encontrarte.example.com',
    primaryAdminPhone: '5491100001111',
    bankDetails: {
      alias: 'ENCONTRARTE.MATES',
      cbu: '0000003100012345678901',
      titular: 'Encontrarte Infusiones',
    },
    pickupDetails: {
      direccion: 'Av. Demo 456',
      horarios: 'Lun a Vie 10-18h',
    },
  };
}

describe('Conexión directa a Pagina-Web-Mate sin modificar (admin_login / bearer)', () => {
  let serverUrl = '';
  let closeServer: () => Promise<void>;
  let loginCalls = 0;
  let cajaAbierta = false;
  let forceExpireNextToken = false;
  let activeToken = 'jwt-token-v1';
  const cobrosByKey = new Map<string, { id: number; monto: number; sesion_caja_id: number }>();

  const ordenes: Array<Record<string, unknown>> = [
    {
      id: 501,
      cliente_nombre: 'Lucía Córdoba',
      cliente_email: null,
      cliente_telefono: '0351 15 456-7890',
      estado: 'registrado',
      canal: 'web',
      tipo_cliente: 'minorista',
      cliente_mayorista_id: null,
      usuario_id: null,
      vence_at: '2026-12-30T12:00:00.000Z',
      pagado_sin_registro: false,
      subtotal: '18500.00', // Simula DECIMAL string de PostgreSQL
      descuento: '0.00',
      total: '18500.00',
      metodo_envio: 'Envío a domicilio',
      direccion_envio: 'Bv. San Juan 500, Córdoba',
      notas: null,
      items: [
        {
          id: 1,
          orden_id: 501,
          producto_id: 10,
          variante_id: null,
          presentacion_id: 10,
          nombre_producto: 'Mate Imperial',
          cantidad: 1,
          precio_unitario: '18500.00',
        },
      ],
      created_at: '2026-12-29T12:00:00.000Z',
    },
  ];

  before(async () => {
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');

      const json = (status: number, payload: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(payload));
      };

      if (req.method === 'POST' && url.pathname === '/api/auth/login') {
        loginCalls += 1;
        if (body.email !== 'admin@demo.local' || body.password !== 'secret-demo') {
          return json(401, { success: false, message: 'Credenciales incorrectas.' });
        }
        activeToken = `jwt-token-v${loginCalls}`;
        return json(200, {
          success: true,
          message: 'Sesión iniciada.',
          data: { accessToken: activeToken },
        });
      }

      if (req.headers.authorization !== `Bearer ${activeToken}` || forceExpireNextToken) {
        forceExpireNextToken = false;
        return json(401, { success: false, message: 'Token expirado.' });
      }

      if (req.method === 'GET' && url.pathname === '/api/ordenes') {
        // Pagina-Web-Mate main no acepta ?telefono=, devuelve órdenes minoristas recientes
        return json(200, {
          success: true,
          message: 'Órdenes obtenidas.',
          data: { ordenes },
          meta: { total: ordenes.length, page: 1, limit: 50 },
        });
      }

      if (req.method === 'GET' && url.pathname === '/api/ordenes/501') {
        return json(200, {
          success: true,
          message: 'Orden obtenida.',
          data: { orden: ordenes[0] },
        });
      }

      if (req.method === 'PATCH' && url.pathname === '/api/ordenes/501/contacto') {
        // Pagina-Web-Mate main sin modificar no tiene esta ruta -> 404
        return json(404, { success: false, message: 'Ruta no encontrada.' });
      }

      if (req.method === 'POST' && url.pathname === '/api/caja/abrir') {
        cajaAbierta = true;
        return json(201, {
          success: true,
          message: 'Caja abierta.',
          data: { sesion: { id: 7, estado: 'abierta', tipo_cliente: 'minorista' } },
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/movimientos/cobros') {
        // En Pagina-Web-Mate main la caja cerrada responde 409 y no incluye `replay` en data
        if (!cajaAbierta) {
          return json(409, { success: false, message: 'No hay una sesión de caja abierta.' });
        }
        const key = String(req.headers['idempotency-key'] ?? '');
        const existing = cobrosByKey.get(key);
        const orden = ordenes[0]!;
        if (existing) {
          return json(200, {
            success: true,
            message: 'Cobro ya registrado (idempotente).',
            data: {
              movimiento: {
                id: existing.id,
                orden_id: 501,
                sesion_caja_id: existing.sesion_caja_id,
                monto: '18500.00',
                medio: 'transferencia',
                estado: 'registrado',
                referencia: 'TRF-501',
                notas: null,
                admin_id: 1,
                responsable: 'Admin Demo',
                created_at: '2026-12-29T12:10:00.000Z',
              },
              orden,
              resumen: { total: 18500, cobrado: 18500, saldo: 0, diferencia: 0 },
            },
          });
        }
        orden.estado = 'pagado';
        const mov = { id: 99, monto: 18500, sesion_caja_id: 7 };
        cobrosByKey.set(key, mov);
        return json(201, {
          success: true,
          message: 'Cobro registrado.',
          data: {
            movimiento: {
              id: mov.id,
              orden_id: 501,
              sesion_caja_id: mov.sesion_caja_id,
              monto: '18500.00',
              medio: 'transferencia',
              estado: 'registrado',
              referencia: 'TRF-501',
              notas: null,
              admin_id: 1,
              responsable: 'Admin Demo',
              created_at: '2026-12-29T12:10:00.000Z',
            },
            orden,
            resumen: { total: 18500, cobrado: 18500, saldo: 0, diferencia: 0 },
          },
        });
      }

      if (req.method === 'PATCH' && url.pathname === '/api/ordenes/501/estado') {
        const orden = ordenes[0]!;
        orden.estado = body.estado;
        return json(200, {
          success: true,
          message: 'Estado actualizado.',
          data: { orden },
        });
      }

      return json(404, { success: false, message: 'Ruta no encontrada.' });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    serverUrl = `http://127.0.0.1:${addr.port}`;
    closeServer = () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  });

  after(async () => {
    await closeServer();
  });

  it('phonesMatch normaliza teléfonos argentinos del interior con prefijo 15', () => {
    assert.equal(phonesMatch('0351 15 456-7890', '5493514567890'), true);
    assert.equal(phonesMatch('02994 15-123456', '5492994123456'), true);
    assert.equal(phonesMatch('54 0351 15 456-7890', '5493514567890'), true);
    assert.equal(phonesMatch('0351 15 456-7899', '5493514567890'), false);
  });

  it('admin_login autentica, renueva token ante 401, filtra por teléfono en cliente, normaliza decimales y abre caja en modo autoOpenCaja', async () => {
    loginCalls = 0;
    cajaAbierta = false;

    const client = new HttpMateApiClient({
      baseUrl: serverUrl,
      auth: { mode: 'admin_login', email: 'admin@demo.local', password: 'secret-demo' },
      autoOpenCaja: true,
    });

    const found = await client.buscarOrdenesMinoristas({ telefono: '5493514567890' });
    assert.equal(loginCalls, 1);
    assert.equal(found.ordenes.length, 1);
    assert.equal(found.ordenes[0]?.total, 18500);
    assert.equal(typeof found.ordenes[0]?.total, 'number');

    // Simular expiración del accessToken JWT -> re-login automático transparente
    forceExpireNextToken = true;
    const orden: Orden = await client.obtenerOrden(501);
    assert.equal(loginCalls, 2);
    assert.equal(orden.id, 501);

    // Cobro con caja cerrada + autoOpenCaja=true abre la caja y registra el cobro
    const idemKey = buildCobroIdempotencyKey(501, 'TRF-501');
    const cobro1 = await client.registrarCobro(
      { orden_id: 501, monto: 18500, medio: 'transferencia', referencia: 'TRF-501' },
      idemKey,
    );
    assert.equal(cobro1.replay, false);
    assert.equal(cobro1.orden.estado, 'pagado');
    assert.equal(cobro1.movimiento.sesion_caja_id, 7);

    // Replay sin campo `replay` explícito se infiere desde HTTP 200
    const cobro2 = await client.registrarCobro(
      { orden_id: 501, monto: 18500, medio: 'transferencia', referencia: 'TRF-501' },
      idemKey,
    );
    assert.equal(cobro2.replay, true);
  });

  it('el agente deriva a admin si /contacto devuelve 404 y avisa si la caja está cerrada sin autoOpenCaja', async () => {
    ordenes[0]!.estado = 'registrado';
    cajaAbierta = false;
    cobrosByKey.clear();

    const mateApi = new HttpMateApiClient({
      baseUrl: serverUrl,
      auth: { mode: 'admin_login', email: 'admin@demo.local', password: 'secret-demo' },
      autoOpenCaja: false,
    });
    const whatsapp = new InMemoryWhatsAppClient();
    const stateStore = new InMemoryStateStore();
    const router = new MessageRouter({
      adminPhones: ['5491100001111'],
      agents: [
        createPedidosMinoristasAgent({
          config: sampleConfig(),
          mateApi,
          whatsapp,
          llm: new MockLlmProvider(),
        }),
      ],
      stateStore,
      logger: createStructuredLogger(() => {}),
    });

    const msg = (from: string, text: string, id: string): NormalizedIncomingMessage => ({
      wamid: id,
      from,
      contactName: 'Demo',
      phoneNumberId: '100200',
      timestampIso: '2026-12-29T12:15:00.000Z',
      kind: 'text',
      text,
      buttonId: null,
      buttonTitle: null,
      mediaId: null,
      mediaMimeType: null,
      mediaFilename: null,
      replyToWamid: null,
    });

    // 1) Cliente inicia con su #501 -> recibe resumen y entra en awaiting_confirmation
    const r0 = await router.route(msg('5493514567890', 'Hola, hice el pedido #501', 'w-dir-0'));
    assert.equal(r0.action, 'order_summary_sent');

    // 2) Cliente pide cambiar dirección contra API sin /contacto -> handoff limpio en lugar de 500
    const r1 = await router.route(msg('5493514567890', 'Cambiar direccion: Av. Colón 999', 'w-dir-1'));
    assert.equal(r1.action, 'handoff:contact_edit_manual');
    assert.ok(whatsapp.sent.some((m) => m.to === '5491100001111' && m.body.includes('Av. Colón 999')));

    // 3) Admin intenta aprobar pago con caja cerrada -> aviso accionable sin crashear
    const r2 = await router.route({
      ...msg('5491100001111', '', 'w-adm-1'),
      kind: 'interactive_button',
      text: null,
      buttonId: ButtonIds.approvePayment(501),
      buttonTitle: 'Aprobar pago',
    });
    assert.equal(r2.action, 'admin_pay_blocked_closed_caja');
    assert.ok(whatsapp.sent.some((m) => m.to === '5491100001111' && m.body.includes('caja minorista está cerrada')));
  });

  it('loadRuntimeConfig acepta MATE_API_AUTH_MODE=admin_login y bearer sin exigir MATE_API_SERVICE_TOKEN', () => {
    const base = {
      LLM_PROVIDER: 'mock',
      WHATSAPP_VERIFY_TOKEN: 'verify',
      WHATSAPP_APP_SECRET: 'secret',
      WHATSAPP_PHONE_NUMBER_ID: '123',
      WHATSAPP_ACCESS_TOKEN: 'token',
      MATE_API_BASE_URL: 'http://127.0.0.1:3000',
      ADMIN_PHONES: '5491100001111',
      BANK_ALIAS: 'ALIAS',
      BANK_CBU: '0000000000000000000000',
      BANK_TITULAR: 'Titular',
      PICKUP_ADDRESS: 'Calle 123',
      PICKUP_HOURS: '10-18h',
    };

    const cfgLogin = loadRuntimeConfig({
      ...base,
      MATE_API_AUTH_MODE: 'admin_login',
      MATE_API_ADMIN_EMAIL: 'admin@demo.local',
      MATE_API_ADMIN_PASSWORD: 'secret',
      MATE_API_AUTO_OPEN_CAJA: 'true',
    });
    assert.equal(cfgLogin.mateApiAuth.mode, 'admin_login');
    assert.equal(cfgLogin.mateApiAutoOpenCaja, true);

    const cfgBearer = loadRuntimeConfig({
      ...base,
      MATE_API_AUTH_MODE: 'bearer',
      MATE_API_BEARER_TOKEN: 'jwt-synthetic',
    });
    assert.equal(cfgBearer.mateApiAuth.mode, 'bearer');
  });
});
