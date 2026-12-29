---
name: differential-review
description: Revisar el impacto de un diff, commit o PR en controles de seguridad documentados, pruebas e historial de correcciones. Usar para evaluar regresiones antes de integrar cambios.
---

# Revisión diferencial

Adaptación de Trail of Bits, Omar Inuwa (CC BY-SA 4.0). Requiere Git e historial local para atribuir cambios. Con un parche aislado limitá las conclusiones al material aportado.

1. Acordá base y destino a partir del PR o pedido. Seguí [la guía de historial](references/historial.md). Separá cambios funcionales, renombres y archivos generados.
2. Vinculá cada cambio con el contrato que debe preservar, sus consumidores documentados y las pruebas afectadas. Diferenciá comportamiento previo, cambio intencional y regresión respaldada por evidencia.
3. Si cambió el inventario, remití esa parte a [dependencias](../supply-chain-risk-auditor/SKILL.md). Para resultados de CI usá [análisis estático](../static-analysis/SKILL.md).
4. Entregá base y destino, archivo y línea del cambio, compromiso previo del control, impacto observado, prueba que lo respalda y acción propuesta. Indicá qué queda sin comprobar cuando falten antecedentes.
