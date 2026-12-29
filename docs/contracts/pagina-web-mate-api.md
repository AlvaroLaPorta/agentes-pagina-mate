# Contrato HTTP de integración con `Pagina-Web-Mate`

Este documento especifica el contrato entre `agentes-pagina-mate` (servicio consumidor) y `Pagina-Web-Mate` (*Encontrarte Infusiones*, fuente de verdad de stock, precios, cobros y máquina de estados en `backend/src/domain/orden-estado.js`).

## 1. Envelopes uniformes (compatibles con `ApiResponse.js` y `error.middleware.js`)

- **Éxito:**
  ```json
  {
    "success": true,
    "message": "Descripción legible",
    "data": {},
    "meta": {}
  }
  ```
- **Error:**
  ```json
  {
    "success": false,
    "message": "Descripción legible del error",
    "errors": [{ "campo": "direccion_envio", "mensaje": "..." }]
  }
  ```

## 2. Autenticación de servicio (ajuste #1 en `Pagina-Web-Mate`)

- **Header obligatorio:** `X-Service-Token: <token>` (y opcionalmente `X-Service-Client: agente-pedidos-minoristas` para auditoría).
- **Decisión de seguridad:** Se separa explícitamente del header `Authorization: Bearer <jwt>` de administradores humanos para no colisionar con `GOOGLE_AUTH_ONLY=true` ni otorgar permisos administrativos generales.
- **Validación en servidor:** Comparación en tiempo constante (`crypto.timingSafeEqual`) contra secreto configurado por entorno/Secrets Manager (`AGENT_SERVICE_TOKEN`). Denegación por defecto (`401 Unauthorized` si falta o no coincide). Nunca se registra en logs ni se refleja en respuestas.
- **Alcance (least privilege):** Solo habilita los endpoints detallados en este contrato para `tipo_cliente = 'minorista'`; no habilita administración de usuarios, catálogo, proveedores ni anulación de movimientos.

## 3. Endpoints consumidos y ajustes mínimos en `Pagina-Web-Mate`

### 3.1 Obtener orden por ID (existente, habilitado para service auth)
- `GET /api/ordenes/:id`
- **Respuesta `200`:** `{ success: true, message, data: { orden } }` donde `orden` incluye `items`, `cobros`, `historial_estados`, `cobrado`, `saldo`, `diferencia`.
- **Errores:** `401` sin/mal token, `404` si no existe.

### 3.2 Buscar órdenes minoristas por teléfono (ajuste #2 en `Pagina-Web-Mate`)
- `GET /api/ordenes?tipo_cliente=minorista&telefono=<digitos>&estado=<estado_opcional>`
- **Reglas:**
  - `telefono` se normaliza comparando solo dígitos (ignora `+`, espacios, guiones, paréntesis).
  - Para llamadas con token de servicio minorista, fuerza `tipo_cliente=minorista` del lado servidor (nunca devuelve órdenes mayoristas).
  - Ordena por `created_at DESC` para priorizar el pedido más reciente.
- **Respuesta `200`:** `{ success: true, message, data: { ordenes }, meta: { total, page, limit, porResolver } }`.

### 3.3 Editar dirección o notas antes del pago (ajuste #3 en `Pagina-Web-Mate`)
- `PATCH /api/ordenes/:id/contacto`
- **Body permitido (allowlist estricta):**
  ```json
  {
    "direccion_envio": "Av. Corrientes 1234, Piso 3B",
    "notas": "Timbre roto, avisar al llegar"
  }
  ```
- **Reglas de negocio y seguridad:**
  - Solo permitido cuando `orden.estado === 'registrado'` y `orden.tipo_cliente === 'minorista'`. Si el estado es otro → `409 Conflict`.
  - Si `metodo_envio` es retiro (`retiro` o `Retiro en local`), rechaza `direccion_envio` no vacía con `400 Bad Request`.
  - **Protección contra mass assignment:** Cualquier campo fuera de `direccion_envio` y `notas` (por ejemplo `total`, `subtotal`, `descuento`, `estado`, `items`, `tipo_cliente`, `cliente_mayorista_id`) **debe ser rechazado con `400 Bad Request`** y jamás mutar campos administrados por el servidor.
- **Respuesta `200`:** `{ success: true, message, data: { orden } }`.

### 3.4 Registrar cobro por transferencia (ajuste #4 en `Pagina-Web-Mate`)
- `POST /api/movimientos/cobros`
- **Headers obligatorios:**
  - `X-Service-Token: <token>`
  - `Idempotency-Key: <UUID>` — generado de forma determinista por `agentes-pagina-mate` a partir de `(orden_id, referencia_comprobante)`.
- **Body:**
  ```json
  {
    "orden_id": 42,
    "monto": 18500,
    "medio": "transferencia",
    "referencia": "TRF-998877",
    "notas": "Aprobado por admin vía WhatsApp",
    "origen": "agente_whatsapp",
    "permitir_sin_caja_abierta": true
  }
  ```
- **Reglas de negocio y compatibilidad con caja:**
  - Si hay una `SesionCaja` abierta de `tipo_cliente = 'minorista'`, asocia el cobro a esa sesión normalmente (`sesion_caja_id: <id>`, `pendiente_imputacion_caja: false`).
  - Si la caja presencial minorista está **cerrada** y `permitir_sin_caja_abierta: true` (permitido únicamente para cobros de transferencia provenientes del agente autenticado), registra el movimiento con `sesion_caja_id: null` y `pendiente_imputacion_caja: true` para conciliación posterior, sin trabar el paso automático de la orden a `pagado`.
  - **Idempotencia:**
    - Misma `Idempotency-Key` + mismo payload → `200 OK` con `replay: true` sin duplicar movimiento.
    - Misma `Idempotency-Key` + distinto payload → `409 Conflict`.
  - **Regla inmutable:** Si `cobrado === total`, la orden pasa automáticamente a `pagado` y registra entrada en `orden_historial_estados`.
- **Respuesta `201` (o `200` en replay):**
  ```json
  {
    "success": true,
    "message": "Cobro registrado correctamente.",
    "data": {
      "movimiento": { "id": 10, "orden_id": 42, "sesion_caja_id": null, "pendiente_imputacion_caja": true, "monto": 18500, "medio": "transferencia", "estado": "registrado", "referencia": "TRF-998877" },
      "orden": { "id": 42, "estado": "pagado" },
      "resumen": { "total": 18500, "cobrado": 18500, "saldo": 0, "diferencia": 0 },
      "replay": false
    }
  }
  ```

### 3.5 Cambiar estado logístico o cancelar (existente, habilitado para service auth)
- `PATCH /api/ordenes/:id/estado`
- **Body:** `{ "estado": "para_enviar" | "enviado" | "entregado" | "cancelado", "motivo"?: string }`
- **Reglas (`backend/src/domain/orden-estado.js`):**
  - Nunca acepta `estado: "pagado"` manualmente (`400`/`409`).
  - `cancelado`: solo desde `registrado` o `no_resuelto`, requiere `motivo` (3 a 500 caracteres), restituye stock una sola vez y es irreversible.
  - `pagado → para_enviar`, `para_enviar → enviado`, `enviado → entregado`.
  - `para_enviar → entregado`: permitido **solo** si `metodo_envio` es retiro (`retiro` o `Retiro en local`); en `Envío a domicilio` responde `409 Conflict`.
- **Respuesta `200`:** `{ success: true, message, data: { orden } }`.

## 4. Regla de `Idempotency-Key` determinista

Para evitar doble cobro ante reintentos de webhook de Meta o reintentos HTTP, el agente genera un UUID v5 determinista (formato RFC 4122, aceptado por `UUID_RE` de `Pagina-Web-Mate`) a partir de `orden_id` y el identificador/huella del comprobante aprobado.
