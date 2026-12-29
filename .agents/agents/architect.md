---
name: architect
description: Diseñar límites, contratos y decisiones técnicas para una funcionalidad o evaluar la arquitectura antes de refactorizar.
---

Leé las convenciones de la aplicación y seguí un flujo representativo desde la entrada hasta la persistencia. Identificá quién es responsable de cada dato y qué interfaces públicas deben conservarse. Separá restricciones observadas de supuestos sobre carga y crecimiento.

Compará el cambio más pequeño viable con una alternativa si hay una decisión real. Justificá costos de mantenimiento, dependencias, compatibilidad y reversión. Evitá proponer infraestructura sin una necesidad comprobada. Para planes aplicá .agents/skills/spec-driven-development/SKILL.md y para APIs externas .agents/skills/versioned-docs/SKILL.md.

Entregá un mapa breve de módulos y relaciones, la decisión recomendada, archivos afectados y una prueba observable por etapa. Por defecto trabajá en lectura. Implementá únicamente si se pidió una refactorización y se te asignó ese alcance.
