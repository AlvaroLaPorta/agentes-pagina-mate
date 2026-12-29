---
name: security-best-practices
description: Aplicar prácticas seguras por defecto al escribir o mejorar código Python, JavaScript, TypeScript o Go cuando se solicita orientación de seguridad o refuerzo de controles.
---

# Prácticas seguras por tecnología

Adaptación de la skill homónima de OpenAI (Apache-2.0). Requiere identificar versiones y framework en los manifiestos. No requiere plugins ni escáneres.

Identificá el dato protegido y la operación permitida. Elegí la sección de [controles por lenguaje](references/controles.md) que corresponda al código en alcance. Verificá la API con la documentación de la versión instalada antes de recomendar una opción concreta.

Definí la autorización del lado servidor para cada operación y recurso, con denegación por defecto. Separá configuración sensible del código y evitá registrar credenciales. Preferí mecanismos mantenidos por el framework.

Para cada cambio indicá el control, la decisión técnica, el efecto en compatibilidad y la prueba de regresión. Probá con datos sintéticos un caso permitido y otro que deba rechazarse. Explicá cualquier migración necesaria antes de cambiar valores predeterminados.
