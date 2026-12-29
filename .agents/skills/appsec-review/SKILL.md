---
name: appsec-review
description: Consolidar informes AppSec de SAST, SCA, detección de secretos y DAST. Usar para triage de alertas existentes y seguimiento de correcciones.
---

# Coordinación de AppSec

Adaptación de Ghost Security Skills (Apache-2.0). Requiere exportaciones saneadas de CI o herramientas equivalentes. Poltergeist y Wraith son opcionales. La captura de tráfico, la detección activa y la ejecución de DAST quedan fuera de esta adaptación.

1. Asociá cada informe a revisión, herramienta, fecha, entorno y alcance. Marcá como sin evaluar toda categoría ausente o fallida.
2. Para SAST seguí [análisis estático](../static-analysis/SKILL.md). Para SCA seguí [riesgo de dependencias](../supply-chain-risk-auditor/SKILL.md). Procesá secretos y DAST con [los criterios locales](references/evidencia.md).
3. Agrupá solo registros de la misma causa, versión y componente. Conservá los identificadores de origen. Una correlación entre SAST y DAST necesita evidencia de que corresponden al mismo build y control.
4. Entregá una matriz por categoría con cobertura, evidencia saneada, responsable, acción y criterio de cierre. Distinguí alertas, correcciones verificadas y pendientes. Para dictamen independiente usá la ficha de [contraste](../security-audit/references/contraste.md).
