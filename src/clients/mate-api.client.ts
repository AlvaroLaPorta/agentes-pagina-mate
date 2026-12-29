import { randomUUID } from 'node:crypto';
import {
  ContractValidationError,
  DEFAULT_SERVICE_CLIENT,
  IDEMPOTENCY_KEY_HEADER,
  MateApiError,
  SERVICE_CLIENT_HEADER,
  SERVICE_TOKEN_HEADER,
  UUID_RE,
  parseCambiarEstadoInput,
  parseRegistrarCobroInput,
  parseUpdateOrdenContactoInput,
  phonesMatch,
  type ApiErrorResponse,
  type ApiSuccessResponse,
  type BuscarOrdenesMinoristasQuery,
  type CambiarEstadoInput,
  type ListaOrdenesMeta,
  type MateApiClientInterface,
  type MovimientoCobro,
  type Orden,
  type RegistrarCobroInput,
  type RegistrarCobroResult,
  type UpdateOrdenContactoInput,
} from '../contracts/mate-api.contract.ts';

export type MateApiAuthConfig =
  | {
      mode: 'service_token';
      serviceToken: string;
      serviceClientName?: string;
    }
  | {
      mode: 'bearer';
      bearerToken: string;
    }
  | {
      mode: 'admin_login';
      email: string;
      password: string;
    };

export interface HttpMateApiClientOptions {
  baseUrl: string;
  /** Atajo retrocompatible equivalente a auth: { mode: 'service_token', serviceToken }. */
  serviceToken?: string;
  serviceClientName?: string;
  /** Configuración explícita de autenticación (permite conectar a Pagina-Web-Mate sin modificarlo). */
  auth?: MateApiAuthConfig;
  /**
   * Opcional para demos locales contra Pagina-Web-Mate sin modificar: si la caja minorista
   * está cerrada al registrar un cobro (409), abre una sesión de caja minorista y reintenta una vez.
   */
  autoOpenCaja?: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function toFiniteNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function normalizeOrden(raw: Orden): Orden {
  const normalizedItems = Array.isArray(raw.items)
    ? raw.items.map((item) => ({
        ...item,
        cantidad: toFiniteNumber(item.cantidad, 0),
        precio_unitario: toFiniteNumber(item.precio_unitario, 0),
      }))
    : undefined;

  return {
    ...raw,
    subtotal: toFiniteNumber(raw.subtotal, 0),
    descuento: toFiniteNumber(raw.descuento, 0),
    total: toFiniteNumber(raw.total, 0),
    ...(raw.cobrado !== undefined ? { cobrado: toFiniteNumber(raw.cobrado, 0) } : {}),
    ...(raw.saldo !== undefined ? { saldo: toFiniteNumber(raw.saldo, 0) } : {}),
    ...(raw.diferencia !== undefined ? { diferencia: toFiniteNumber(raw.diferencia, 0) } : {}),
    ...(normalizedItems !== undefined ? { items: normalizedItems } : {}),
  };
}

function normalizeMovimiento(raw: MovimientoCobro): MovimientoCobro {
  return {
    ...raw,
    monto: toFiniteNumber(raw.monto, 0),
    pendiente_imputacion_caja:
      raw.pendiente_imputacion_caja ?? raw.sesion_caja_id === null,
  };
}

function resolveAuthConfig(options: HttpMateApiClientOptions): MateApiAuthConfig {
  if (options.auth) {
    if (options.auth.mode === 'service_token') {
      if (!options.auth.serviceToken.trim()) {
        throw new ContractValidationError('serviceToken es obligatorio en modo service_token.');
      }
      return {
        mode: 'service_token',
        serviceToken: options.auth.serviceToken.trim(),
        serviceClientName:
          options.auth.serviceClientName ??
          options.serviceClientName ??
          DEFAULT_SERVICE_CLIENT,
      };
    }
    if (options.auth.mode === 'bearer') {
      if (!options.auth.bearerToken.trim()) {
        throw new ContractValidationError('bearerToken es obligatorio en modo bearer.');
      }
      return { mode: 'bearer', bearerToken: options.auth.bearerToken.trim() };
    }
    if (!options.auth.email.trim() || !options.auth.password) {
      throw new ContractValidationError(
        'email y password son obligatorios en modo admin_login.',
      );
    }
    return {
      mode: 'admin_login',
      email: options.auth.email.trim(),
      password: options.auth.password,
    };
  }

  if (!options.serviceToken?.trim()) {
    throw new ContractValidationError(
      'Debés configurar auth o serviceToken para HttpMateApiClient.',
    );
  }
  return {
    mode: 'service_token',
    serviceToken: options.serviceToken.trim(),
    serviceClientName: options.serviceClientName ?? DEFAULT_SERVICE_CLIENT,
  };
}

export class HttpMateApiClient implements MateApiClientInterface {
  private readonly baseUrl: string;
  private readonly auth: MateApiAuthConfig;
  private readonly autoOpenCaja: boolean;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private cachedAccessToken: string | null = null;

  constructor(options: HttpMateApiClientOptions) {
    if (!options.baseUrl.trim()) {
      throw new ContractValidationError('baseUrl es obligatorio para HttpMateApiClient.');
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.auth = resolveAuthConfig(options);
    this.autoOpenCaja = options.autoOpenCaja ?? false;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async obtenerOrden(ordenId: number): Promise<Orden> {
    if (!Number.isInteger(ordenId) || ordenId < 1) {
      throw new ContractValidationError('ordenId inválido.');
    }
    const { body } = await this.request<{ orden: Orden }>('GET', `/api/ordenes/${ordenId}`);
    return normalizeOrden(body.data.orden);
  }

  async buscarOrdenesMinoristas(query: BuscarOrdenesMinoristasQuery): Promise<{
    ordenes: Orden[];
    meta: ListaOrdenesMeta;
  }> {
    const isDirectExistingApi = this.auth.mode !== 'service_token';
    const params = new URLSearchParams({ tipo_cliente: 'minorista' });

    if (query.estado) params.set('estado', query.estado);
    if (query.page !== undefined) params.set('page', String(query.page));

    if (isDirectExistingApi) {
      // Pagina-Web-Mate sin modificar no tiene query ?telefono=; traemos órdenes minoristas recientes
      // y filtramos en el cliente con phonesMatch() para tolerar +, espacios, guiones y prefijos AR.
      const requestedLimit = query.telefono ? Math.max(query.limit ?? 20, 50) : (query.limit ?? 20);
      params.set('limit', String(Math.min(requestedLimit, 100)));
    } else {
      if (query.telefono) params.set('telefono', query.telefono);
      if (query.limit !== undefined) params.set('limit', String(query.limit));
    }

    const { body } = await this.request<{ ordenes: Orden[] }, ListaOrdenesMeta>(
      'GET',
      `/api/ordenes?${params.toString()}`,
    );

    let ordenes = body.data.ordenes.map(normalizeOrden);
    if (isDirectExistingApi && query.telefono) {
      ordenes = ordenes.filter(
        (o) => o.tipo_cliente === 'minorista' && phonesMatch(o.cliente_telefono, query.telefono),
      );
      if (query.limit !== undefined) {
        ordenes = ordenes.slice(0, query.limit);
      }
    }

    return {
      ordenes,
      meta: body.meta
        ? {
            ...body.meta,
            total: isDirectExistingApi && query.telefono ? ordenes.length : body.meta.total,
          }
        : {
            total: ordenes.length,
            page: query.page ?? 1,
            limit: query.limit ?? 20,
          },
    };
  }

  async actualizarContactoOrden(
    ordenId: number,
    input: UpdateOrdenContactoInput,
  ): Promise<Orden> {
    if (!Number.isInteger(ordenId) || ordenId < 1) {
      throw new ContractValidationError('ordenId inválido.');
    }
    const validated = parseUpdateOrdenContactoInput(input);
    const { body } = await this.request<{ orden: Orden }>(
      'PATCH',
      `/api/ordenes/${ordenId}/contacto`,
      { body: validated },
    );
    return normalizeOrden(body.data.orden);
  }

  async registrarCobro(
    input: RegistrarCobroInput,
    idempotencyKey: string,
  ): Promise<RegistrarCobroResult> {
    const key = idempotencyKey.trim();
    if (!UUID_RE.test(key)) {
      throw new ContractValidationError('Idempotency-Key debe ser un UUID válido.');
    }
    const validated = parseRegistrarCobroInput(input);
    const requestBody =
      this.auth.mode === 'service_token'
        ? validated
        : {
            orden_id: validated.orden_id,
            monto: validated.monto,
            medio: validated.medio,
            ...(validated.referencia !== undefined ? { referencia: validated.referencia } : {}),
            ...(validated.notas !== undefined ? { notas: validated.notas } : {}),
          };

    const sendCobro = () =>
      this.request<Omit<RegistrarCobroResult, 'replay'> & { replay?: boolean }>(
        'POST',
        '/api/movimientos/cobros',
        {
          body: requestBody,
          headers: { [IDEMPOTENCY_KEY_HEADER]: key },
        },
      );

    let res: {
      status: number;
      body: ApiSuccessResponse<Omit<RegistrarCobroResult, 'replay'> & { replay?: boolean }>;
    };
    try {
      res = await sendCobro();
    } catch (err) {
      const isClosedCashRegister =
        this.autoOpenCaja &&
        this.auth.mode !== 'service_token' &&
        err instanceof MateApiError &&
        err.isConflict &&
        /sesi[oó]n de caja/i.test(err.message);

      if (!isClosedCashRegister) {
        throw err;
      }

      // Modo demo contra Pagina-Web-Mate sin modificar: abre caja minorista y reintenta el cobro
      await this.abrirCajaMinorista();
      res = await sendCobro();
    }

    return {
      movimiento: normalizeMovimiento(res.body.data.movimiento),
      orden: normalizeOrden(res.body.data.orden),
      resumen: {
        total: toFiniteNumber(res.body.data.resumen.total, 0),
        cobrado: toFiniteNumber(res.body.data.resumen.cobrado, 0),
        saldo: toFiniteNumber(res.body.data.resumen.saldo, 0),
        diferencia: toFiniteNumber(res.body.data.resumen.diferencia, 0),
      },
      replay: res.body.data.replay ?? res.status === 200,
    };
  }

  async cambiarEstadoOrden(ordenId: number, input: CambiarEstadoInput): Promise<Orden> {
    if (!Number.isInteger(ordenId) || ordenId < 1) {
      throw new ContractValidationError('ordenId inválido.');
    }
    const validated = parseCambiarEstadoInput(input);
    const { body } = await this.request<{ orden: Orden }>(
      'PATCH',
      `/api/ordenes/${ordenId}/estado`,
      { body: validated },
    );
    return normalizeOrden(body.data.orden);
  }

  private async abrirCajaMinorista(): Promise<void> {
    try {
      await this.request('POST', '/api/caja/abrir', {
        body: { fondo_inicial: 0, tipo_cliente: 'minorista' },
        headers: { [IDEMPOTENCY_KEY_HEADER]: randomUUID() },
      });
    } catch (err) {
      // Si otro proceso la abrió en paralelo (409), continuamos igualmente
      if (!(err instanceof MateApiError && err.isConflict)) {
        throw err;
      }
    }
  }

  private async loginAdmin(): Promise<string> {
    if (this.auth.mode !== 'admin_login') {
      throw new MateApiError(500, 'loginAdmin invocado fuera de modo admin_login.');
    }
    const response = await this.fetchImpl(`${this.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        email: this.auth.email,
        password: this.auth.password,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    const rawText = await response.text();
    let parsed: unknown = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText) as unknown;
      } catch {
        throw new MateApiError(
          response.status,
          `Respuesta no JSON al autenticar contra Pagina-Web-Mate (HTTP ${response.status}).`,
        );
      }
    }

    if (!response.ok) {
      const errBody = parsed as Partial<ApiErrorResponse> | null;
      throw new MateApiError(
        response.status,
        errBody?.message ?? `Error HTTP ${response.status} al iniciar sesión en Pagina-Web-Mate.`,
        Array.isArray(errBody?.errors) ? errBody.errors : [],
      );
    }

    const okBody = parsed as ApiSuccessResponse<{ accessToken?: string }> | null;
    const token = okBody?.data?.accessToken?.trim();
    if (!token) {
      throw new MateApiError(
        502,
        'Pagina-Web-Mate no devolvió accessToken en POST /api/auth/login.',
      );
    }
    this.cachedAccessToken = token;
    return token;
  }

  private async buildAuthHeaders(): Promise<Record<string, string>> {
    if (this.auth.mode === 'service_token') {
      return {
        [SERVICE_TOKEN_HEADER]: this.auth.serviceToken,
        [SERVICE_CLIENT_HEADER]: this.auth.serviceClientName ?? DEFAULT_SERVICE_CLIENT,
      };
    }
    if (this.auth.mode === 'bearer') {
      return { authorization: `Bearer ${this.auth.bearerToken}` };
    }
    const token = this.cachedAccessToken ?? (await this.loginAdmin());
    return { authorization: `Bearer ${token}` };
  }

  private async request<TData, TMeta = undefined>(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    opts?: { body?: unknown; headers?: Record<string, string> },
    allowAuthRetry = true,
  ): Promise<{ status: number; body: ApiSuccessResponse<TData, TMeta> }> {
    const authHeaders = await this.buildAuthHeaders();
    const headers: Record<string, string> = {
      accept: 'application/json',
      ...authHeaders,
      ...(opts?.headers ?? {}),
    };

    let bodyText: string | undefined;
    if (opts?.body !== undefined) {
      headers['content-type'] = 'application/json';
      bodyText = JSON.stringify(opts.body);
    }

    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: bodyText,
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (response.status === 401 && allowAuthRetry && this.auth.mode === 'admin_login') {
      this.cachedAccessToken = null;
      await this.loginAdmin();
      return this.request<TData, TMeta>(method, path, opts, false);
    }

    const rawText = await response.text();
    let parsed: unknown = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText) as unknown;
      } catch {
        throw new MateApiError(
          response.status,
          `Respuesta no JSON desde Pagina-Web-Mate (HTTP ${response.status}).`,
        );
      }
    }

    if (!response.ok) {
      const errBody = parsed as Partial<ApiErrorResponse> | null;
      throw new MateApiError(
        response.status,
        errBody?.message ?? `Error HTTP ${response.status} al consultar Pagina-Web-Mate.`,
        Array.isArray(errBody?.errors) ? errBody.errors : [],
      );
    }

    const okBody = parsed as ApiSuccessResponse<TData, TMeta> | null;
    if (!okBody || okBody.success !== true || okBody.data === undefined) {
      throw new MateApiError(502, 'Formato de respuesta inválido desde Pagina-Web-Mate.');
    }

    return { status: response.status, body: okBody };
  }
}
