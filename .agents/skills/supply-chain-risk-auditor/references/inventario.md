# Inventario y señales

| Ecosistema | Resolución | Instalación |
| --- | --- | --- |
| npm | Compará package.json y la sección packages de package-lock.json. Distinguí rutas anidadas y workspaces. | hasInstallScript indica presencia. Contrastá preinstall, install y postinstall con metadatos disponibles de la versión aprobada. |
| PyPI | Usá el lock o un inventario del entorno, considerando extras y marcadores de plataforma. Normalizá guiones, puntos y guiones bajos del nombre. | Diferenciá wheel y distribución fuente. Revisá cambios declarados del backend de construcción en pyproject.toml. |
| Go | Preferí la lista de módulos seleccionados del build o SBOM. Respetá replace y el workspace. go.sum por sí solo no acredita uso. | Separá tareas de generación del proyecto y resolución de módulos. No asumas hooks de npm. |

Una descarga de binarios sin verificación documentada o un nuevo paso de instalación sin explicación ameritan revisión de procedencia. Registrá el indicador sin copiar ni ejecutar el comando.

Anotá archivo del repositorio, aviso de abandono, versión retirada y fecha de última actividad por separado. La antigüedad sola no prueba abandono. Ante una retirada, verificá el motivo y si afecta a la versión elegida.
