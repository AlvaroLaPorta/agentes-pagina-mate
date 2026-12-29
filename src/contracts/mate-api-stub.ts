import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  ContractValidationError,
  IDEMPOTENCY_KEY_HEADER,
  SERVICE_TOKEN_HEADER,
  UUID_RE,
  canTransitionEstado,
  esRetiro,
  fromCents,
  parseCambiarEstadoInput,
  parseRegistrarCobroInput,
  parseUpdateOrdenContactoInput,
  phonesMatch,
  toCents,
  verifyServiceTokenConstantTime,
  type ApiErrorResponse,
  type ApiSuccessResponse,
  type MovimientoCobro,
  type Orden,
  type OrdenEstado,
  type RegistrarCobroInput,
} from './mate-api.contract.ts';

export interface MateApiStubOptions {
  serviceToken: string;
  initialOrders?: Orden[];
  sesionCajaMinoristaAbierta?: boolean;
  sesionCajaMinoristaId?: number;
}

interface StoredCobroEntry {
  movimiento: MovimientoCobro;
  payload: RegistrarCobroInput;
}

export interface MateApiStubHandle {
  server: Server;
  baseUrl: string;
  setSesionCajaAbierta(abierta: boolean): void;
  getOrder(id: number): Orden | undefined;
  getStockRestitutions(orderId: number): number;
  close(): Promise<void>;
}

function sendJson<T>(res: ServerResponse, statusCode: number, body: T): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function sendError(
  res: ServerResponse,
  statusCode: number,
  message: string,
  errors?: ApiErrorResponse['errors'],
): void {
  const body: ApiErrorResponse = {
    success: false,
    message,
    ...(errors && errors.length > 0 ? { errors } : {}),
  };
  sendJson(res, statusCode, body);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ContractValidationError('El cuerpo de la solicitud no es JSON válido.');
  }
}

export async function createMateApiStubServer(
  options: MateApiStubOptions,
): Promise<MateApiStubHandle> {
  const orders = new Map<number, Orden>();
  for (const order of options.initialOrders ?? []) {
    orders.set(order.id, structuredClone(order));
  }

  let sesionCajaAbierta = options.sesionCajaMinoristaAbierta ?? true;
  const sesionCajaId = options.sesionCajaMinoristaId ?? 1;
  let nextMovimientoId = 1;
  let nextHistorialId = 1;

  const cobrosByOrder = new Map<number, MovimientoCobro[]>();
  const cobrosByIdemKey = new Map<string, StoredCobroEntry>();
  const stockRestitutions = new Map<number, number>();

  const enrichOrder = (order: Orden): Orden => {
    const cobros = cobrosByOrder.get(order.id) ?? [];
    const totalCents = toCents(order.total);
    const cobradoCents = cobros
      .filter((c) => c.estado === 'registrado')
      .reduce((acc, c) => acc + toCents(c.monto), 0);
    const diferenciaCents = totalCents - cobradoCents;
    return {
      ...structuredClone(order),
      cobros: structuredClone(cobros),
      cobrado: fromCents(cobradoCents),
      saldo: fromCents(Math.max(0, diferenciaCents)),
      diferencia: fromCents(diferenciaCents),
    };
  };

  const server = createServer(async (req, res) => {
    try {
      const providedToken = Array.isArray(req.headers[SERVICE_TOKEN_HEADER])
        ? req.headers[SERVICE_TOKEN_HEADER][0]
        : req.headers[SERVICE_TOKEN_HEADER];

      if (!verifyServiceTokenConstantTime(providedToken, options.serviceToken)) {
        return sendError(res, 401, 'Token de servicio requerido o inválido.');
      }

      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const method = req.method ?? 'GET';

      // GET /api/ordenes
      if (method === 'GET' && url.pathname === '/api/ordenes') {
        const telefono = url.searchParams.get('telefono');
        const estado = url.searchParams.get('estado') as OrdenEstado | null;
        const page = Math.max(1, Number(url.searchParams.get('page') ?? 1));
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit') ?? 20)));

        // El token de servicio minorista siempre acota a tipo_cliente === 'minorista'.
        let list = Array.from(orders.values()).filter(
          (o) => o.tipo_cliente === 'minorista',
        );
        if (telefono) {
          list = list.filter((o) => phonesMatch(o.cliente_telefono, telefono));
        }
        if (estado) {
          list = list.filter((o) => o.estado === estado);
        }
        list.sort((a, b) => b.created_at.localeCompare(a.created_at));
        const start = (page - 1) * limit;
        const sliced = list.slice(start, start + limit).map(enrichOrder);

        const body: ApiSuccessResponse<
          { ordenes: Orden[] },
          { total: number; page: number; limit: number }
        > = {
          success: true,
          message: 'Órdenes obtenidas.',
          data: { ordenes: sliced },
          meta: { total: list.length, page, limit },
        };
        return sendJson(res, 200, body);
      }

      // GET /api/ordenes/:id
      const getOrderMatch = url.pathname.match(/^\/api\/ordenes\/(\d+)$/);
      if (method === 'GET' && getOrderMatch) {
        const id = Number(getOrderMatch[1]);
        const order = orders.get(id);
        if (!order) return sendError(res, 404, 'Orden no encontrada.');
        return sendJson<ApiSuccessResponse<{ orden: Orden }>>(res, 200, {
          success: true,
          message: 'Orden obtenida.',
          data: { orden: enrichOrder(order) },
        });
      }

      // PATCH /api/ordenes/:id/contacto
      const patchContactoMatch = url.pathname.match(/^\/api\/ordenes\/(\d+)\/contacto$/);
      if (method === 'PATCH' && patchContactoMatch) {
        const id = Number(patchContactoMatch[1]);
        const order = orders.get(id);
        if (!order) return sendError(res, 404, 'Orden no encontrada.');
        if (order.tipo_cliente !== 'minorista') {
          return sendError(res, 403, 'El token de servicio solo opera órdenes minoristas.');
        }
        if (order.estado !== 'registrado') {
          return sendError(
            res,
            409,
            `No se puede editar contacto en estado '${order.estado}'.`,
          );
        }

        const input = parseUpdateOrdenContactoInput(await readJsonBody(req));
        if (
          input.direccion_envio !== undefined &&
          input.direccion_envio !== null &&
          esRetiro(order.metodo_envio)
        ) {
          return sendError(
            res,
            400,
            'Un pedido con retiro en local no admite dirección de envío.',
          );
        }

        if ('direccion_envio' in input) {
          order.direccion_envio = input.direccion_envio ?? null;
        }
        if ('notas' in input) {
          order.notas = input.notas ?? null;
        }
        order.updated_at = new Date().toISOString();

        return sendJson<ApiSuccessResponse<{ orden: Orden }>>(res, 200, {
          success: true,
          message: 'Contacto de la orden actualizado.',
          data: { orden: enrichOrder(order) },
        });
      }

      // PATCH /api/ordenes/:id/estado
      const patchEstadoMatch = url.pathname.match(/^\/api\/ordenes\/(\d+)\/estado$/);
      if (method === 'PATCH' && patchEstadoMatch) {
        const id = Number(patchEstadoMatch[1]);
        const order = orders.get(id);
        if (!order) return sendError(res, 404, 'Orden no encontrada.');

        const input = parseCambiarEstadoInput(await readJsonBody(req));
        if (
          !canTransitionEstado(order.estado, input.estado, {
            origen: 'manual',
            metodo_envio: order.metodo_envio,
          })
        ) {
          const msg =
            order.estado === 'cancelado'
              ? 'Un pedido cancelado no se puede reabrir.'
              : `Transición de estado no permitida: de '${order.estado}' a '${input.estado}'.`;
          return sendError(res, 409, msg);
        }

        const anterior = order.estado;
        order.estado = input.estado;
        order.updated_at = new Date().toISOString();
        order.historial_estados = [
          ...(order.historial_estados ?? []),
          {
            id: nextHistorialId++,
            orden_id: order.id,
            estado_anterior: anterior,
            estado_nuevo: input.estado,
            origen: 'agente_whatsapp',
            motivo: input.motivo ?? null,
            created_at: new Date().toISOString(),
          },
        ];

        if (input.estado === 'cancelado') {
          stockRestitutions.set(order.id, (stockRestitutions.get(order.id) ?? 0) + 1);
        }

        return sendJson<ApiSuccessResponse<{ orden: Orden }>>(res, 200, {
          success: true,
          message: 'Estado actualizado.',
          data: { orden: enrichOrder(order) },
        });
      }

      // POST /api/movimientos/cobros
      if (method === 'POST' && url.pathname === '/api/movimientos/cobros') {
        const rawKey = Array.isArray(req.headers[IDEMPOTENCY_KEY_HEADER])
          ? req.headers[IDEMPOTENCY_KEY_HEADER][0]
          : req.headers[IDEMPOTENCY_KEY_HEADER];
        const idemKey = typeof rawKey === 'string' ? rawKey.trim() : '';
        if (!idemKey || !UUID_RE.test(idemKey)) {
          return sendError(res, 400, 'El header Idempotency-Key (UUID) es obligatorio.');
        }

        const input = parseRegistrarCobroInput(await readJsonBody(req));
        const existing = cobrosByIdemKey.get(idemKey);
        if (existing) {
          const same =
            existing.payload.orden_id === input.orden_id &&
            toCents(existing.payload.monto) === toCents(input.monto) &&
            existing.payload.medio === input.medio &&
            (existing.payload.referencia ?? null) === (input.referencia ?? null) &&
            (existing.payload.notas ?? null) === (input.notas ?? null);
          if (!same) {
            return sendError(
              res,
              409,
              'La clave Idempotency-Key ya se usó con un payload distinto.',
            );
          }
          const order = orders.get(input.orden_id)!;
          const enriched = enrichOrder(order);
          return sendJson(res, 200, {
            success: true,
            message: 'Cobro ya registrado.',
            data: {
              movimiento: existing.movimiento,
              orden: enriched,
              resumen: {
                total: enriched.total,
                cobrado: enriched.cobrado ?? 0,
                saldo: enriched.saldo ?? 0,
                diferencia: enriched.diferencia ?? 0,
              },
              replay: true,
            },
          });
        }

        const order = orders.get(input.orden_id);
        if (!order) return sendError(res, 404, 'Orden no encontrada.');
        if (order.tipo_cliente !== 'minorista') {
          return sendError(res, 403, 'El token de servicio solo registra cobros minoristas.');
        }
        if (order.estado !== 'registrado' && order.estado !== 'no_resuelto') {
          return sendError(
            res,
            409,
            `No se pueden registrar cobros para una orden en estado '${order.estado}'.`,
          );
        }

        const allowWithoutOpenCash =
          input.origen === 'agente_whatsapp' &&
          input.medio === 'transferencia' &&
          input.permitir_sin_caja_abierta === true;

        if (!sesionCajaAbierta && !allowWithoutOpenCash) {
          return sendError(
            res,
            409,
            'No hay una sesión de caja minorista abierta para registrar el cobro.',
          );
        }

        const existingCobros = cobrosByOrder.get(order.id) ?? [];
        const cobradoPrevCents = existingCobros
          .filter((c) => c.estado === 'registrado')
          .reduce((acc, c) => acc + toCents(c.monto), 0);
        const totalCents = toCents(order.total);
        const montoCents = toCents(input.monto);
        if (cobradoPrevCents + montoCents > totalCents) {
          return sendError(res, 409, 'El monto excede el saldo pendiente de la orden.');
        }

        const movimiento: MovimientoCobro = {
          id: nextMovimientoId++,
          orden_id: order.id,
          sesion_caja_id: sesionCajaAbierta ? sesionCajaId : null,
          pendiente_imputacion_caja: !sesionCajaAbierta,
          monto: fromCents(montoCents),
          medio: input.medio,
          estado: 'registrado',
          referencia: input.referencia ?? null,
          notas: input.notas ?? null,
          admin_id: null,
          responsable: 'agente-pedidos-minoristas',
          created_at: new Date().toISOString(),
        };

        existingCobros.push(movimiento);
        cobrosByOrder.set(order.id, existingCobros);
        cobrosByIdemKey.set(idemKey, { movimiento, payload: input });

        const nuevoCobradoCents = cobradoPrevCents + montoCents;
        if (nuevoCobradoCents === totalCents) {
          const anterior = order.estado;
          order.estado = 'pagado';
          order.updated_at = new Date().toISOString();
          order.historial_estados = [
            ...(order.historial_estados ?? []),
            {
              id: nextHistorialId++,
              orden_id: order.id,
              estado_anterior: anterior,
              estado_nuevo: 'pagado',
              origen: 'cobro',
              motivo: null,
              created_at: new Date().toISOString(),
            },
          ];
        }

        const enriched = enrichOrder(order);
        return sendJson(res, 201, {
          success: true,
          message: 'Cobro registrado correctamente.',
          data: {
            movimiento,
            orden: enriched,
            resumen: {
              total: enriched.total,
              cobrado: enriched.cobrado ?? 0,
              saldo: enriched.saldo ?? 0,
              diferencia: enriched.diferencia ?? 0,
            },
            replay: false,
          },
        });
      }

      return sendError(res, 404, 'Ruta no encontrada.');
    } catch (err) {
      if (err instanceof ContractValidationError) {
        return sendError(res, err.statusCode, err.message, err.errors);
      }
      return sendError(res, 500, 'Error interno del stub de contrato.');
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('No se pudo obtener el puerto del stub HTTP.');
  }

  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
    setSesionCajaAbierta(abierta: boolean) {
      sesionCajaAbierta = abierta;
    },
    getOrder(id: number) {
      const order = orders.get(id);
      return order ? enrichOrder(order) : undefined;
    },
    getStockRestitutions(orderId: number) {
      return stockRestitutions.get(orderId) ?? 0;
    },
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
