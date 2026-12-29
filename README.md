# agentes-pagina-mate

Repositorio multi-agente para automatizar la operación por WhatsApp de **Encontrarte Infusiones** ([Pagina-Web-Mate](https://github.com/AlvaroLaPorta/Pagina-Web-Mate)), construido sobre **Node.js 22 + TypeScript** con arquitectura orientada a **AWS Serverless (`sa-east-1`)** y ejecución/demo 100% local.

## Primer agente: Gestión de Pedidos Minoristas por WhatsApp

### Qué problema resuelve
En la tienda online, el checkout registra el pedido en estado `registrado` (reservando stock por 24 h) y redirige al cliente a WhatsApp con un mensaje prearmado. Este agente automatiza la coordinación operativa entre el comprador minorista, el administrador y el backend de `Pagina-Web-Mate` usando **Meta WhatsApp Business Cloud API**:

1. **Validación del pedido:** identifica la orden minorista por `#id` (verificando coincidencia de teléfono contra IDOR) o por búsqueda telefónica en `Pagina-Web-Mate`, muestra el resumen real y permite confirmar, cancelar (restituyendo stock) o corregir dirección/notas antes del pago.
2. **Cobro por transferencia con supervisión humana:** envía alias/CBU (aclarando que el envío se coordina aparte), descarga el comprobante (imagen o PDF), extrae los datos con un LLM multimodal (alertando explícitamente discrepancias de monto o baja confianza) y solicita aprobación al administrador desde su WhatsApp con botones interactivos.
3. **Despacho (Uber Flash o Retiro en local):** al aprobarse el pago, registra el cobro idempotente (incluso fuera de horario con caja presencial cerrada) y avanza estados en `Pagina-Web-Mate`. En envío a domicilio entrega los datos al admin para pedir Uber Flash y avisa al cliente al despachar; en retiro en local informa dirección/horarios y cierra al retirar.
4. **Confirmación de entrega y reclamos:** al marcar el admin **Ya llegó** (o al vencer el timer de respaldo de 2 h), pregunta al cliente si llegó todo bien. Si confirma, marca `entregado`; si reporta un problema, registra detalle y foto opcional, alerta al admin con link directo `wa.me` y pausa el bot hasta que el admin reactive el chat.

### Alcances (v1)
- Router multi-agente (`src/core/router.ts`) listo para incorporar futuros agentes (mayoristas, soporte, proveedores) sin acoplar el webhook de WhatsApp.
- Integración por API HTTP con `Pagina-Web-Mate` como única fuente de verdad de stock, precios, cobros y máquina de estados:
  - **Modo directo (`MATE_API_AUTH_MODE=admin_login` o `bearer`)**: se conecta a la API existente de `Pagina-Web-Mate` (`main`) **sin modificar ese repositorio** (autenticación JWT con renovación automática ante `401`, búsqueda telefónica normalizada en cliente, fallback a handoff para cambios de dirección y apertura opcional de caja en demos locales).
  - **Modo servicio (`MATE_API_AUTH_MODE=service_token`)**: contrato de mínimo privilegio por `X-Service-Token` para despliegues productivos con `GOOGLE_AUTH_ONLY=true` (`docs/contracts/pagina-web-mate-api.md`).
- Máquina de estados determinista para acciones críticas: el LLM nunca aprueba pagos ni ejecuta transiciones de negocio sin acción verificada de un administrador en allowlist.
- Adaptador LLM intercambiable (`src/clients/llm.client.ts`): usa **Google Gemini API (tier gratuito, `gemini-2.5-flash`)** para pruebas/portafolio + proveedor **`mock`** determinista offline, listo para migrar a un LLM pago (Amazon Bedrock / OpenAI / Anthropic) por configuración.
- Recordatorio único dentro de la ventana gratuita de 24 h de Meta si el cliente escribió y no envió comprobante antes de `vence_at`.
- Seguridad desde el diseño: firma HMAC-SHA256 en tiempo constante (`X-Hub-Signature-256`), deduplicación por `wamid`, allowlist de admins, protección anti-SSRF en descarga de media, prevención IDOR, `Idempotency-Key` UUID v5 en cobros y logs sin PII.

### Límites y exclusiones (v1)
- **Sin despacho automático en Uber:** no integra Uber Direct API; el administrador pide Uber Flash manualmente desde su app y confirma el despacho por botón o `/despachado <id> [link]`.
- **Sin cobro automático en pasarela:** no genera links ni procesa webhooks de Mercado Pago; trabaja con transferencia bancaria aprobada por el administrador.
- **Sin mensajes proactivos pagos (Meta Templates):** solo responde cuando el cliente escribe primero (y envía como máximo 1 recordatorio dentro de la ventana gratuita de 24 h).
- **Sin edición de carrito por chat:** no modifica productos ni cantidades desde WhatsApp para no desincronizar precios ni reservas de stock; para eso guía al cliente a armar un nuevo pedido web o deriva al admin.
- **Sin atención autónoma a mayoristas ni consultas generales:** el mismo número recibe todo el tráfico, pero si detecta un `Pedido MAYORISTA` o una consulta sin pedido minorista activo, alerta al admin y pausa el bot en ese chat.
- **Handoff por WhatsApp personal:** ante un reclamo o derivación, envía al admin el link `wa.me` del cliente y un botón para cerrar el caso y reactivar el bot (sin inbox web ni Coexistence en v1).
- **Persistencia configurable (local y AWS):** usa `InMemoryStateStore` en local/demo cuando no se define `STATE_TABLE_NAME`, y cambia automáticamente a `DynamoDbStateStore` (`src/core/dynamodb-state-store.ts`, `@aws-sdk/client-dynamodb` + `@aws-sdk/lib-dynamodb`) sobre la tabla single-table con `GSI1`, `GSI2` y `TTL` definida en `infra/aws/template.yaml` cuando `STATE_TABLE_NAME` está configurado.

## Uso rápido (local y portafolio)

Requisitos: **Node.js >= 22.18**.

```bash
npm install
npm run typecheck   # Verificación estricta TypeScript (tsc --noEmit)
npm run build       # Compila dist/ (incluye handler AWS Lambda)
npm test            # Suite completa de pruebas unitarias, contrato, seguridad y E2E
npm run demo        # Demo offline E2E (LLM_PROVIDER=mock) con envío Uber + reclamo/handoff + retiro
```

Para probar el agente conectado por HTTP real contra `Pagina-Web-Mate` (`main` sin modificar) corriendo en local:
```bash
MATE_API_BASE_URL=http://127.0.0.1:3000 \
MATE_API_ADMIN_EMAIL=admin@encontrarte.local \
MATE_API_ADMIN_PASSWORD=<tu-password> \
npm run demo:live
```

Para correr el servidor HTTP local conectado a Meta Cloud API y Gemini gratuito:
```bash
cp .env.example .env
# Completar variables en .env y ejecutar:
npm start
```

## Documentación y planificación
- [Contrato HTTP con Pagina-Web-Mate](docs/contracts/pagina-web-mate-api.md)
- [Plantilla AWS Serverless (sa-east-1)](infra/aws/template.yaml)
- [Alcance y objetivo (PRD)](docs/tasks/PRD.md)
- [Especificación y criterios de aceptación (SPEC)](docs/tasks/SPEC.md)
- [Plan de tareas verificables (TASKS)](docs/tasks/TASKS.md)
- [Registro de avance](docs/tasks/progress.txt)
