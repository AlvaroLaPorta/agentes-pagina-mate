---
name: supply-chain-risk-auditor
description: Evaluar dependencias npm, PyPI y Go con versiones resueltas, avisos conocidos, mantenimiento y metadatos de instalación. Usar para revisar SCA o cambios del inventario.
---

# Riesgo de dependencias

Adaptación de Trail of Bits, Eric Quintero (CC BY-SA 4.0). Requiere inventario local. Para cobertura de avisos aportá un informe SCA con fecha y versiones, por ejemplo de Wraith, OSV-Scanner o CI. Para evaluar mantenimiento hacen falta metadatos del registro o proyecto. Ninguna CLI es obligatoria para leer exportaciones.

1. Separá dependencias directas y transitivas según [el mapa por ecosistema](references/inventario.md). Conservá todas las versiones resueltas, incluso cuando se repita el nombre.
2. Cruzá cada entrada con avisos publicados del mismo ecosistema y paquete. Exigí coincidencia exacta de la versión informada o un rango aplicable según el ecosistema. Agrupá alias de un mismo aviso y conservá las fuentes. Si solo hay un rango declarado en el manifiesto, dejá la exposición sin determinar.
3. Evaluá mantenimiento y cambios de instalación por separado. No instales paquetes ni ejecutes scripts para analizar sus metadatos.
4. Entregá paquete, versión, relación, aviso y fecha, señal de mantenimiento, estado de instalación, acción y prueba de compatibilidad. Recomendá una versión corregida solo cuando figure en el aviso. Indicá cuántas versiones quedaron sin cobertura.
