---
name: security-audit
description: Organizar una auditoría defensiva por unidades y contrastar alertas existentes con controles y pruebas antes de emitir un informe. Usar para revisiones multifase de un proyecto.
---

# Auditoría por unidades

Adaptación de Cloudflare Security Audit (MIT). Requiere una revisión identificable, controles esperados y evidencia disponible. No necesita la CLI de Cloudflare.

1. Fijá la revisión y el alcance. Dividí por responsabilidad y asigná un único responsable a cada interfaz compartida. Registrá también las unidades sin evidencia.
2. Para cada unidad, compará los requisitos con pruebas, configuración documentada y resultados de CI. Registrá incumplimientos observados y alertas previas por separado. Para combinar escáneres usá [AppSec](../appsec-review/SKILL.md).
3. Prepará un paquete sin el veredicto preliminar según [la ficha de contraste](references/contraste.md). Obtené una evaluación independiente de otra persona o de un contexto aislado autorizado. Si no está disponible, dejá la verificación pendiente y entregá un informe provisional.
4. Conciliá ambas lecturas. Exigí evidencia de la misma revisión para confirmar o descartar. Separá desacuerdos y cobertura faltante de las conclusiones. Ordená las correcciones por impacto comprobado e indicá la prueba que demostraría el cierre.
