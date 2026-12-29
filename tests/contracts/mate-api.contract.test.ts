import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  IDEMPOTENCY_KEY_HEADER,
  SERVICE_TOKEN_HEADER,
  UUID_RE,
  buildCobroIdempotencyKey,
  canTransitionEstado,
  parseUpdateOrdenContactoInput,
  phonesMatch,
  verifyServiceTokenConstantTime,
  type Orden,
} from '../../src/contracts/mate-api.contract.ts';
import {
  createMateApiStubServer,
  type MateApiStubHandle,
} from '../../src/contracts/mate-api-stub.ts';

const TEST_SERVICE_TOKEN = 'test-service-token-synthetic-only';

function makeOrder(overrides: Partial<Orden> = {}): Orden {
  return {
    id: 101,
    cliente_nombre: 'Lucía Fernández',
    cliente_email: 'lucia@example.com',
    cliente_telefono: '+54 9 11 5555-1234',
    estado: 'registrado',
    canal: 'web',
    tipo_cliente: 'minorista',
    cliente_mayorista_id: null,
    usuario_id: null,
    vence_at: '2026-12-29T22:00:00.000Z',
    pagado_sin_registro: false,
    subtotal: 18500,
    descuento: 0,
    total: 18500,
    metodo_envio: 'Envío a domicilio',
    direccion_envio: 'Av. Santa Fe 1200, CABA',
    notas: null,
    items: [
      {
        id: 1,
        orden_id: 101,
        producto_id: 7,
        variante_id: null,
        presentacion_id: 7,
        nombre_producto: 'Mate Imperial Calabaza',
        cantidad: 1,
        precio_unitario: 18500,
      },
    ],
    created_at: '2026-12-28T22:00:00.000Z',
    ...overrides,
  };
}

describe('Contrato HTTP con Pagina-Web-Mate (Task 1)', () => {
  let stub: MateApiStubHandle;

  before(async () => {
    stub = await createMateApiStubServer({
      serviceToken: TEST_SERVICE_TOKEN,
      sesionCajaMinoristaAbierta: false,
      initialOrders: [
        makeOrder({ id: 101, cliente_telefono: '11 5555-1234' }),
        makeOrder({
          id: 102,
          cliente_telefono: '+54 9 11 4444-9999',
          metodo_envio: 'Retiro en local',
          direccion_envio: null,
        }),
        makeOrder({
          id: 103,
          cliente_telefono: '+54 9 11 5555-1234',
          tipo_cliente: 'mayorista',
          cliente_mayorista_id: 9,
        }),
        makeOrder({
          id: 104,
          cliente_telefono: '+54 9 11 7777-8888',
        }),
      ],
    });
  });

  after(async () => {
    await stub.close();
  });

  describe('Helpers de contrato y seguridad', () => {
    it('valida tokens en tiempo constante y rechaza vacíos o distintos', () => {
      assert.equal(verifyServiceTokenConstantTime(TEST_SERVICE_TOKEN, TEST_SERVICE_TOKEN), true);
      assert.equal(verifyServiceTokenConstantTime('wrong-token', TEST_SERVICE_TOKEN), false);
      assert.equal(verifyServiceTokenConstantTime(undefined, TEST_SERVICE_TOKEN), false);
      assert.equal(verifyServiceTokenConstantTime('', TEST_SERVICE_TOKEN), false);
    });

    it('normaliza teléfonos argentinos entre formulario web y Meta Cloud API', () => {
      assert.equal(phonesMatch('11 5555-1234', '5491155551234'), true);
      assert.equal(phonesMatch('+54 9 11 5555-1234', '541155551234'), true);
      assert.equal(phonesMatch('011-5555-1234', '5491155551234'), true);
      assert.equal(phonesMatch('011 15 5555-1234', '5491155551234'), true);
      assert.equal(phonesMatch('11 5555-1234', '5491199990000'), false);
    });

    it('genera Idempotency-Key UUID v5 determinista válido para Pagina-Web-Mate', () => {
      const k1 = buildCobroIdempotencyKey(101, 'TRF-001');
      const k2 = buildCobroIdempotencyKey(101, 'TRF-001');
      const k3 = buildCobroIdempotencyKey(101, 'TRF-002');
      assert.match(k1, UUID_RE);
      assert.equal(k1, k2);
      assert.notEqual(k1, k3);
    });

    it('respeta las reglas de transición de orden-estado.js', () => {
      assert.equal(canTransitionEstado('registrado', 'pagado', { origen: 'manual' }), false);
      assert.equal(canTransitionEstado('registrado', 'pagado', { origen: 'auto' }), true);
      assert.equal(
        canTransitionEstado('para_enviar', 'entregado', {
          origen: 'manual',
          metodo_envio: 'Retiro en local',
        }),
        true,
      );
      assert.equal(
        canTransitionEstado('para_enviar', 'entregado', {
          origen: 'manual',
          metodo_envio: 'Envío a domicilio',
        }),
        false,
      );
    });

    it('rechaza campos administrados por el servidor en parseUpdateOrdenContactoInput', () => {
      assert.throws(() =>
        parseUpdateOrdenContactoInput({
          direccion_envio: 'Calle Falsa 123',
          total: 1,
        }),
      );
    });
  });

  describe('Autenticación de servicio (AC-6)', () => {
    it('rechaza con 401 si falta el header X-Service-Token o es inválido', async () => {
      const resMissing = await fetch(`${stub.baseUrl}/api/ordenes/101`);
      assert.equal(resMissing.status, 401);

      const resWrong = await fetch(`${stub.baseUrl}/api/ordenes/101`, {
        headers: { [SERVICE_TOKEN_HEADER]: 'token-invalido' },
      });
      assert.equal(resWrong.status, 401);
      const bodyText = await resWrong.text();
      assert.equal(bodyText.includes(TEST_SERVICE_TOKEN), false);
    });
  });

  describe('Búsqueda por teléfono y acotamiento minorista (AC-3)', () => {
    it('devuelve solo órdenes minoristas coincidentes y excluye mayoristas del mismo teléfono', async () => {
      const res = await fetch(
        `${stub.baseUrl}/api/ordenes?tipo_cliente=minorista&telefono=5491155551234&estado=registrado`,
        { headers: { [SERVICE_TOKEN_HEADER]: TEST_SERVICE_TOKEN } },
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        success: boolean;
        data: { ordenes: Orden[] };
      };
      assert.equal(body.success, true);
      assert.equal(body.data.ordenes.length, 1);
      assert.equal(body.data.ordenes[0]?.id, 101);
      assert.equal(body.data.ordenes[0]?.tipo_cliente, 'minorista');
    });
  });

  describe('Edición acotada de contacto antes del pago (AC-4)', () => {
    it('permite editar direccion_envio y notas en registrado preservando total y estado', async () => {
      const res = await fetch(`${stub.baseUrl}/api/ordenes/101/contacto`, {
        method: 'PATCH',
        headers: {
          [SERVICE_TOKEN_HEADER]: TEST_SERVICE_TOKEN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          direccion_envio: 'Av. Corrientes 2500, Piso 4',
          notas: 'Dejar en portería',
        }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { data: { orden: Orden } };
      assert.equal(body.data.orden.direccion_envio, 'Av. Corrientes 2500, Piso 4');
      assert.equal(body.data.orden.notas, 'Dejar en portería');
      assert.equal(body.data.orden.total, 18500);
      assert.equal(body.data.orden.estado, 'registrado');
    });

    it('rechaza con 400 intentos de modificar campos administrados por el servidor (regresión de seguridad)', async () => {
      const res = await fetch(`${stub.baseUrl}/api/ordenes/101/contacto`, {
        method: 'PATCH',
        headers: {
          [SERVICE_TOKEN_HEADER]: TEST_SERVICE_TOKEN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          notas: 'ok',
          total: 100,
          estado: 'pagado',
        }),
      });
      assert.equal(res.status, 400);
      const persisted = stub.getOrder(101);
      assert.equal(persisted?.total, 18500);
      assert.equal(persisted?.estado, 'registrado');
    });

    it('rechaza direccion_envio cuando la orden es Retiro en local', async () => {
      const res = await fetch(`${stub.baseUrl}/api/ordenes/102/contacto`, {
        method: 'PATCH',
        headers: {
          [SERVICE_TOKEN_HEADER]: TEST_SERVICE_TOKEN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ direccion_envio: 'Calle 123' }),
      });
      assert.equal(res.status, 400);
    });
  });

  describe('Cobro idempotente con caja cerrada y flujo de estados (AC-6)', () => {
    it('rechaza cobro sin Idempotency-Key UUID y rechaza pasar manualmente a pagado', async () => {
      const noKey = await fetch(`${stub.baseUrl}/api/movimientos/cobros`, {
        method: 'POST',
        headers: {
          [SERVICE_TOKEN_HEADER]: TEST_SERVICE_TOKEN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          orden_id: 101,
          monto: 18500,
          medio: 'transferencia',
          origen: 'agente_whatsapp',
          permitir_sin_caja_abierta: true,
        }),
      });
      assert.equal(noKey.status, 400);

      const manualPaid = await fetch(`${stub.baseUrl}/api/ordenes/101/estado`, {
        method: 'PATCH',
        headers: {
          [SERVICE_TOKEN_HEADER]: TEST_SERVICE_TOKEN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ estado: 'pagado' }),
      });
      assert.equal(manualPaid.status, 400);
    });

    it('registra cobro por transferencia con caja cerrada, respeta replay idempotente y bloquea edición posterior', async () => {
      const idemKey = buildCobroIdempotencyKey(101, 'COMP-2026-0001');
      const payload = {
        orden_id: 101,
        monto: 18500,
        medio: 'transferencia',
        referencia: 'COMP-2026-0001',
        notas: 'Aprobado por admin vía WhatsApp',
        origen: 'agente_whatsapp',
        permitir_sin_caja_abierta: true,
      };

      const first = await fetch(`${stub.baseUrl}/api/movimientos/cobros`, {
        method: 'POST',
        headers: {
          [SERVICE_TOKEN_HEADER]: TEST_SERVICE_TOKEN,
          [IDEMPOTENCY_KEY_HEADER]: idemKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      assert.equal(first.status, 201);
      const firstBody = (await first.json()) as {
        data: {
          movimiento: { sesion_caja_id: number | null; pendiente_imputacion_caja: boolean };
          orden: Orden;
          replay: boolean;
        };
      };
      assert.equal(firstBody.data.replay, false);
      assert.equal(firstBody.data.movimiento.sesion_caja_id, null);
      assert.equal(firstBody.data.movimiento.pendiente_imputacion_caja, true);
      assert.equal(firstBody.data.orden.estado, 'pagado');

      // Replay idéntico → 200 con replay=true sin duplicar cobro
      const replay = await fetch(`${stub.baseUrl}/api/movimientos/cobros`, {
        method: 'POST',
        headers: {
          [SERVICE_TOKEN_HEADER]: TEST_SERVICE_TOKEN,
          [IDEMPOTENCY_KEY_HEADER]: idemKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      assert.equal(replay.status, 200);
      const replayBody = (await replay.json()) as { data: { replay: boolean; orden: Orden } };
      assert.equal(replayBody.data.replay, true);
      assert.equal(replayBody.data.orden.cobros?.length, 1);

      // Misma clave con distinto monto → 409 Conflict
      const conflict = await fetch(`${stub.baseUrl}/api/movimientos/cobros`, {
        method: 'POST',
        headers: {
          [SERVICE_TOKEN_HEADER]: TEST_SERVICE_TOKEN,
          [IDEMPOTENCY_KEY_HEADER]: idemKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ ...payload, monto: 10000 }),
      });
      assert.equal(conflict.status, 409);

      // Una vez pagado, no se puede editar dirección/notas
      const editAfterPay = await fetch(`${stub.baseUrl}/api/ordenes/101/contacto`, {
        method: 'PATCH',
        headers: {
          [SERVICE_TOKEN_HEADER]: TEST_SERVICE_TOKEN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ notas: 'cambio tardío' }),
      });
      assert.equal(editAfterPay.status, 409);
    });

    it('cumple transiciones de envío (pagado → para_enviar → enviado → entregado) y retiro (para_enviar → entregado)', async () => {
      const headers = {
        [SERVICE_TOKEN_HEADER]: TEST_SERVICE_TOKEN,
        'content-type': 'application/json',
      };

      // Orden 101 (Envío a domicilio, ya pagada)
      const toReady = await fetch(`${stub.baseUrl}/api/ordenes/101/estado`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ estado: 'para_enviar' }),
      });
      assert.equal(toReady.status, 200);

      // En envío a domicilio no puede saltar directo a entregado
      const invalidSkip = await fetch(`${stub.baseUrl}/api/ordenes/101/estado`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ estado: 'entregado' }),
      });
      assert.equal(invalidSkip.status, 409);

      const toSent = await fetch(`${stub.baseUrl}/api/ordenes/101/estado`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ estado: 'enviado' }),
      });
      assert.equal(toSent.status, 200);

      const toDelivered = await fetch(`${stub.baseUrl}/api/ordenes/101/estado`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ estado: 'entregado' }),
      });
      assert.equal(toDelivered.status, 200);

      // Orden 102 (Retiro en local): pagar con caja abierta y saltar para_enviar → entregado
      stub.setSesionCajaAbierta(true);
      const pay102 = await fetch(`${stub.baseUrl}/api/movimientos/cobros`, {
        method: 'POST',
        headers: {
          ...headers,
          [IDEMPOTENCY_KEY_HEADER]: buildCobroIdempotencyKey(102, 'COMP-102'),
        },
        body: JSON.stringify({
          orden_id: 102,
          monto: 18500,
          medio: 'transferencia',
          referencia: 'COMP-102',
          origen: 'agente_whatsapp',
          permitir_sin_caja_abierta: true,
        }),
      });
      assert.equal(pay102.status, 201);
      const pay102Body = (await pay102.json()) as {
        data: { movimiento: { sesion_caja_id: number | null; pendiente_imputacion_caja: boolean } };
      };
      assert.equal(pay102Body.data.movimiento.sesion_caja_id, 1);
      assert.equal(pay102Body.data.movimiento.pendiente_imputacion_caja, false);

      assert.equal(
        (
          await fetch(`${stub.baseUrl}/api/ordenes/102/estado`, {
            method: 'PATCH',
            headers,
            body: JSON.stringify({ estado: 'para_enviar' }),
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await fetch(`${stub.baseUrl}/api/ordenes/102/estado`, {
            method: 'PATCH',
            headers,
            body: JSON.stringify({ estado: 'entregado' }),
          })
        ).status,
        200,
      );
    });

    it('cancela orden 104 exigiendo motivo, restituye stock una vez e impide reabrir', async () => {
      const headers = {
        [SERVICE_TOKEN_HEADER]: TEST_SERVICE_TOKEN,
        'content-type': 'application/json',
      };

      const withoutReason = await fetch(`${stub.baseUrl}/api/ordenes/104/estado`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ estado: 'cancelado' }),
      });
      assert.equal(withoutReason.status, 400);

      const cancelled = await fetch(`${stub.baseUrl}/api/ordenes/104/estado`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          estado: 'cancelado',
          motivo: 'Cancelado por el cliente vía WhatsApp',
        }),
      });
      assert.equal(cancelled.status, 200);
      assert.equal(stub.getStockRestitutions(104), 1);

      const reopen = await fetch(`${stub.baseUrl}/api/ordenes/104/estado`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ estado: 'para_enviar' }),
      });
      assert.equal(reopen.status, 409);
      assert.equal(stub.getStockRestitutions(104), 1);
    });
  });
});
