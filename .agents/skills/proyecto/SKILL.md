---
name: proyecto
description: Coordinar varias skills para desarrollar una funcionalidad, implementar una mejora de seguridad, planificar o revisar cambios en el proyecto abierto. Modos disponibles — seguridad, desarrollar, plan, revisar, arquitectura, anti-slop, qa y criticar.
---

# Flujo de proyecto

Interpretá la primera palabra después de la invocación como modo o deducilo del pedido en lenguaje natural. Si solo se invoca la skill sin objetivo, ofrecé los ocho modos. Leé y aplicá las instrucciones enlazadas que correspondan desde esta carpeta. No hace falta que el usuario invoque cada skill. Una restricción explícita como «solo diagnóstico» prevalece sobre la implementación.

## Contexto y alcance

Trabajá en la aplicación abierta. Leé sus instrucciones, manifiestos, pruebas y estado inicial de Git. Preservá cambios ajenos. Si estás en el catálogo sin una aplicación identificada, pedí la ruta del proyecto. Definí el resultado observable y el alcance antes de editar.

## Coordiná los perfiles

Usá solo los perfiles relevantes. Para tareas pequeñas aplicá el perfil directamente. Si el cliente admite delegación, está autorizada y aporta valor, invocá al subagente por su nombre e indicá objetivo, archivos permitidos, criterios y evidencia esperada. Si el perfil nativo no está disponible, aplicá el Markdown enlazado por etapas. Los especialistas no vuelven a delegar.

Conservá una sola persona o agente a cargo de cada edición. Antes de integrar, comprobá la evidencia y resolvé desacuerdos contra el requisito. Si un especialista trabajó en lectura, implementá vos las correcciones solicitadas. Respetá siempre los modos de solo lectura. Indicá qué perfiles intervinieron y si fueron subagentes o etapas del mismo contexto.

Para una revisión independiente entregá requisitos, revisión y evidencia original a un contexto separado sin adelantarle la conclusión. Si solo podés hacer una autorrevisión, identificala así y dejá pendiente cualquier requisito de independencia.

## Elegí el flujo

- **arquitectura**. Aplicá [architect](../../agents/architect.md) para evaluar el diseño y proponer etapas. Sin ediciones salvo pedido explícito de implementación.
- **anti-slop**. Aplicá [anti-slop](../../agents/anti-slop.md) para mejorar la pantalla, texto o código indicado. Sin objetivo explícito, priorizá el diff local. Si hay varias piezas sin relación y no hay un alcance claro, pedí que se elija una.
- **qa**. Aplicá [qa-engineer](../../agents/qa-engineer.md) a los criterios indicados o al cambio local. Ejecutá pruebas existentes sin editar código. Agregá pruebas o corregí fallos solo si se solicita.
- **criticar**. Aplicá [devils-advocate](../../agents/devils-advocate.md) en lectura para cuestionar supuestos y contrastar requisitos con evidencia. Si no hay un cambio o propuesta identificable, pedí el material a evaluar.

- **seguridad**. Asigná el alcance a [security-engineer](../../agents/security-engineer.md). Implementá una mejora defensiva concreta y verificable. Si el usuario no indicó módulo, priorizá un requisito pendiente o una alerta documentada aplicable. En su ausencia elegí un control pertinente al proyecto, por ejemplo impedir que se registren campos sensibles en logs o agregar una prueba de regresión de un control existente. Si el control ya funciona, evitá reescribirlo. Explicá la elección sin atribuir una vulnerabilidad sin evidencia. Aplicá [prácticas seguras](../security-best-practices/SKILL.md) para los lenguajes cubiertos y la documentación oficial para otros. Para un pedido de implementación, avanzá hasta el cambio y su prueba.
- **desarrollar**. Para cambios estructurales consultá primero a architect. Usá [desarrollo por especificación](../spec-driven-development/SKILL.md) para definir criterios, planificar e implementar por etapas. Aplicá [diseño de UI](../ui-design/SKILL.md) si hay interfaz y el flujo de seguridad si la tarea incluye controles. Tras implementar, aplicá anti-slop a las piezas de interfaz o texto afectadas, qa-engineer para los criterios de aceptación y devils-advocate si el cambio tiene impacto amplio o se pide contraste. Corregí problemas comprobados dentro del alcance y repetí las pruebas afectadas.
- **plan**. Usá [desarrollo por especificación](../spec-driven-development/SKILL.md) y entregá criterios, pasos y pruebas propuestas en el chat. No edites archivos salvo que se pida guardar el plan.
- **revisar**. Aplicá [revisión diferencial](../differential-review/SKILL.md) al cambio indicado o al diff local. Devolvé observaciones respaldadas por evidencia y pruebas pendientes sin modificar archivos.

## Complementos según la tarea

- Antes de utilizar APIs de terceros aplicá [documentación por versión](../versioned-docs/SKILL.md).
- Con varios informes usá [AppSec](../appsec-review/SKILL.md) como entrada única. Para SARIF aislado usá [análisis estático](../static-analysis/SKILL.md) y para inventarios o avisos de paquetes, [dependencias](../supply-chain-risk-auditor/SKILL.md). Sin informes, seguí con la evidencia local disponible.
- Si se solicita auditoría multifase, aplicá [auditoría por unidades](../security-audit/SKILL.md) y distinguí cualquier verificación independiente pendiente.

## Cierre de implementación

Ejecutá las pruebas pertinentes del proyecto, incluyendo el caso habitual y el límite afectado. Revisá tu diff con [revisión diferencial](../differential-review/SKILL.md) si hay Git. Si fallan pruebas por tu cambio, corregilo y volvé a probar. Informá el resultado, archivos modificados, pruebas ejecutadas con su estado y limitaciones. No hagas commit, push ni despliegues salvo pedido explícito.
