import {
  DEFAULT_SERVICE_CLIENT,
  IDEMPOTENCY_KEY_HEADER,
  MateApiError,
  SERVICE_CLIENT_HEADER,
  SERVICE_TOKEN_HEADER,
  UUID_RE,
  ContractValidationError,
  parseCambiarEstadoInput,
  parseRegistrarCobroInput,
  parseUpdateOrdenContactoInput,
  type ApiErrorResponse,
  type ApiSuccessResponse,
  type BuscarOrdenesMinoristasQuery,
  type CambiarEstadoInput,
  type ListaOrdenesMeta,
  type MateApiClientInterface,
  type Orden,
  type RegistrarCobroInput,
  type RegistrarCobroResult,
  type UpdateOrdenContactoInput,
} from '../contracts/mate-api.contract.ts';

export interface HttpMateApiClientOptions {
  baseUrl: string;
  serviceToken: string;
  serviceClientName?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class HttpMateApiClient implements MateApiClientInterface {
  private readonly baseUrl: string;
  private readonly serviceToken: string;
  private readonly serviceClientName: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpMateApiClientOptions) {
    if (!options.baseUrl.trim()) {
      throw new ContractValidationError('baseUrl es obligatorio para HttpMateApiClient.');
    }
    if (!options.serviceToken.trim()) {
      throw new ContractValidationError('serviceToken es obligatorio para HttpMateApiClient.');
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.serviceToken = options.serviceToken;
    this.serviceClientName = options.serviceClientName ?? DEFAULT_SERVICE_CLIENT;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async obtenerOrden(ordenId: number): Promise<Orden> {
    if (!Number.isInteger(ordenId) || ordenId < 1) {
      throw new ContractValidationError('ordenId inválido.');
    }
    const res = await this.request<{ orden: Orden }>('GET', `/api/ordenes/${ordenId}`);
    return res.data.orden;
  }

  async buscarOrdenesMinoristas(query: BuscarOrdenesMinoristasQuery): Promise<{
    ordenes: Orden[];
    meta: ListaOrdenesMeta;
  }> {
    const params = new URLSearchParams({ tipo_cliente: 'minorista' });
    if (query.telefono) params.set('telefono', query.telefono);
    if (query.estado) params.set('estado', query.estado);
    if (query.page !== undefined) params.set('page', String(query.page));
    if (query.limit !== undefined) params.set('limit', String(query.limit));

    const res = await this.request<{ ordenes: Orden[] }, ListaOrdenesMeta>(
      'GET',
      `/api/ordenes?${params.toString()}`,
    );
    return {
      ordenes: res.data.ordenes,
      meta: res.meta ?? {
        total: res.data.ordenes.length,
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
    const res = await this.request<{ orden: Orden }>(
      'PATCH',
      `/api/ordenes/${ordenId}/contacto`,
      { body: validated },
    );
    return res.data.orden;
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
    const res = await this.request<RegistrarCobroResult>(
      'POST',
      '/api/movimientos/cobros',
      {
        body: validated,
        headers: { [IDEMPOTENCY_KEY_HEADER]: key },
      },
    );
    return res.data;
  }

  async cambiarEstadoOrden(ordenId: number, input: CambiarEstadoInput): Promise<Orden> {
    if (!Number.isInteger(ordenId) || ordenId < 1) {
      throw new ContractValidationError('ordenId inválido.');
    }
    const validated = parseCambiarEstadoInput(input);
    const res = await this.request<{ orden: Orden }>(
      'PATCH',
      `/api/ordenes/${ordenId}/estado`,
      { body: validated },
    );
    return res.data.orden;
  }

  private async request<TData, TMeta = undefined>(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    opts?: { body?: unknown; headers?: Record<string, string> },
  ): Promise<ApiSuccessResponse<TData, TMeta>> {
    const headers: Record<string, string> = {
      accept: 'application/json',
      [SERVICE_TOKEN_HEADER]: this.serviceToken,
      [SERVICE_CLIENT_HEADER]: this.serviceClientName,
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

    return okBody;
  }
}
