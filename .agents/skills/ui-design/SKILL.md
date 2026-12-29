---
name: ui-design
description: Diseñar, implementar o refactorizar interfaces web, páginas y componentes con identidad visual propia. Usar para elegir e integrar componentes, ajustar interacciones y revisar accesibilidad y diseño responsivo, especialmente con shadcn y Tailwind CSS.
---

# Diseño de interfaces web

## Definí la dirección visual

Identificá la tarea principal de la pantalla y qué contenido necesita ver primero la persona que la usa. Revisá las pantallas vecinas, los componentes existentes y las variables de tema. Conservá lo que ya funciona.

Evitá el aspecto de plantilla genérica. Por ejemplo, si la tarea es comparar registros, alineá los datos en una tabla legible y ubicá los filtros cerca de los resultados. Evitá convertir cada dato en una tarjeta con ícono, sombra y degradado.

Si tenés acceso a [Mobbin](https://mobbin.com) por MCP, consultá flujos reales de la misma tarea y plataforma. Compará cómo ordenan los pasos, qué acción destacan y cómo comunican errores. Aplicá el patrón útil con la identidad del proyecto, sin copiar pantallas ni recursos. Si no hay conexión, seguí con las referencias disponibles.

## Elegí una base

Revisá el framework, las versiones, el gestor de paquetes y la configuración de shadcn si existe. Priorizá una sola biblioteca base compatible con shadcn y Tailwind CSS. Reutilizá tipografía, espaciado, radios y colores del proyecto. Elegí efectos de otras fuentes con moderación y solo si ayudan a entender una acción o un cambio de estado.

| Fuente técnica | Cuándo elegirla |
| --- | --- |
| [Craftwork / Blank](https://github.com/craftwork-design/blank) | Como base limpia para shadcn y Tailwind v4. |
| [Spell UI](https://github.com/xxtomm/spell-ui) | Para componentes minimalistas animados en React y Tailwind. |
| [Aceternity UI](https://ui.aceternity.com) | Para bloques y efectos puntuales desde el registro `@aceternity` con la CLI de shadcn. |
| [Cult UI](https://github.com/nolly-studio/cult-ui) | Para bloques interactivos y componentes de shadcn con Motion. |
| [Smooth UI](https://github.com/syntax-syndicate/smooth-ui) | Para microinteracciones y transiciones con Motion o GSAP. |
| [Magic UI](https://github.com/magicuidesign/magicui) | Para fondos, efectos y componentes animados en páginas de presentación. |
| [8bitcn](https://github.com/TheOrcDev/8bitcn-ui) | Solo si la dirección visual requiere una estética retro de 8 bits. |
| [Park UI](https://github.com/chakra-ui/park-ui) | Solo en proyectos que no usen ni Tailwind ni shadcn, cuando encajen Ark UI y Panda CSS. |

## Integrá y verificá

- Si falta una pieza, consultá la fuente elegida y verificá el nombre, la compatibilidad y las dependencias del componente. Instalá solo lo necesario con el gestor del proyecto. Revisá los cambios generados para preservar personalizaciones locales.
- Si la pieza es de pago o no está disponible, como puede ocurrir con Planes o Blank Pro, recreá su función y composición con código propio. Usá Tailwind y CSS nativo o Motion según el proyecto. Evitá sumar un motor de animación para una transición simple.
- Usá controles semánticos, etiquetas accesibles y foco visible. Respetá `prefers-reduced-motion` y mantené la información disponible sin animación.
- Probá la pantalla en móvil y escritorio con contenido realista. Revisá desbordes, contraste, navegación por teclado y los estados de carga, vacío y error que correspondan. Ejecutá las pruebas disponibles e indicá qué verificaciones quedaron pendientes.
