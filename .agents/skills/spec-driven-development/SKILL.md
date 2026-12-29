---
name: spec-driven-development
description: Especificar y planificar una funcionalidad por etapas antes de programar, o retomar un plan con tareas verificables. Usar para desarrollo guiado por especificaciones, Conductor o preparación de contexto para Ralph Loop.
---

# Desarrollo guiado por especificaciones

Adaptación de [Conductor](https://github.com/gemini-cli-extensions/conductor), de Gemini CLI Extensions (Apache-2.0). Funciona sin instalar la extensión. La unidad de trabajo es una funcionalidad o corrección con criterios de aceptación.

1. **Recuperá el contexto.** Leé las instrucciones, convenciones, requisitos, pruebas y estado de Git. Si existe un track de Conductor, usá su spec.md y plan.md. Si existe un plan del proyecto, reutilizalo. Evitá mantener dos planes para el mismo cambio.
2. **Definí el resultado.** Antes de implementar, escribí el objetivo, destinatario, alcance, exclusiones y restricciones. Describí el contrato observable, un caso habitual y un caso límite. Asigná identificadores a los criterios de aceptación. Aclará las decisiones pendientes que cambien el contrato.
3. **Armá el plan.** Ordená tareas pequeñas por dependencia. Para cada una indicá criterio cubierto, cambio y prueba observable. Verificá que todos los criterios tengan una tarea. Si el pedido se limita a planificar, entregá la especificación y el plan acá.
4. **Implementá por etapas.** Si el pedido incluye implementación, abordá una tarea por vez. Para APIs de terceros seguí [versioned-docs](../versioned-docs/SKILL.md). Verificá el resultado antes de avanzar y registrá la evidencia en el mecanismo de progreso del proyecto.
5. **Retomá o cerrá.** Compará historial, cambios locales y pruebas antes de repetir una tarea interrumpida. Si hay bloqueo, registrá la causa y qué falta. Al finalizar resumí criterios cumplidos, verificaciones y pendientes por funcionalidad.

## Contexto opcional para Ralph Loop

Para un flujo nuevo de Ralph copiá [las plantillas](assets/docs/tasks/) a docs/tasks/ del proyecto destino, preservando archivos previos. Completá los campos entre ángulos antes de iniciar. Usá PRD.md para alcance, SPEC.md para criterios, TASKS.md como plan de solo lectura y progress.txt como registro acumulativo. Seleccioná TASKS.md explícitamente en la extensión. El archivo prompt.md contiene las instrucciones de reanudación.

Al cambiar de funcionalidad, conservá el historial anterior y usá identificadores de tarea únicos. Si la especificación cambia durante el bucle, detené la ejecución para reconciliar el plan.
