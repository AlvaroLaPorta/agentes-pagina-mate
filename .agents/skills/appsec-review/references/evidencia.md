# Secretos y evidencia dinámica

## Alertas de secretos

Usá identificador del detector, categoría, ubicación saneada y revisión. Omití valores, prefijos, cabeceras y cuerpos de mensajes. No pruebes credenciales. Distinguí un ejemplo sintético documentado de una exposición potencial. Ante exposición, recomendá al responsable revocar o rotar, retirar el valor del código y verificar el cierre mediante evidencia del gestor de secretos y un informe actualizado.

## Informes DAST

Contrastá la versión desplegada y el entorno del informe con la corrección. Registrá el identificador de prueba, control esperado, resultado observado y cobertura. Para cerrar una alerta exigí una prueba equivalente aprobada tras el cambio. Si cambió el entorno o se omitió la prueba, dejala pendiente. No reproduzcas tráfico ni envíes solicitudes.
