---
name: versioned-docs
description: Consultar documentación de la versión instalada antes de escribir código que integra o modifica APIs de bibliotecas, SDK o frameworks. Usar también para migraciones y dudas sobre compatibilidad.
---

# Documentación por versión

1. Identificá paquete, entorno y versión del módulo afectado. Contrastá la instalación con el lockfile. Si difieren, explicitá la discrepancia y distinguí la versión de ejecución de la prevista. Un rango del manifiesto no fija la versión instalada.
2. Antes de escribir código, consultá la referencia oficial de esa versión. Si está conectado [Context7](https://context7.com), resolvé el identificador de la biblioteca, comprobá el proveedor y elegí la versión disponible que corresponda. Consultá la firma, opciones y cambios incompatibles de la API concreta. Enviá solo el nombre público, versión y pregunta técnica.
3. Si falta acceso o la versión exacta, consultá documentación del tag oficial, tipos instalados o notas de publicación. Si solo hay documentación de otra versión, indicá la limitación y evitá asumir compatibilidad.
4. Implementá con la API comprobada y verificá mediante la prueba o comprobación de tipos del proyecto. Al informar una decisión de compatibilidad, incluí versión y fuente. Para una migración diferenciá explícitamente origen y destino.
