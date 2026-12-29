# Controles por lenguaje

| Contexto | Decisión | Comprobación |
| --- | --- | --- |
| Python con Django o Flask | Conservá el escape automático de plantillas y usá parámetros del controlador SQL para valores. Configurá cookies de sesión seguras en producción HTTPS. | Comprobá que el texto se renderiza como texto y verificá los atributos de la cookie sin imprimir su valor. |
| JavaScript o TypeScript en navegador | Usá nodos de texto para contenido simple y mantené los secretos exclusivamente en el servidor. | Comprobá el tipo de nodo y que el cliente reciba solo los campos públicos previstos. |
| Node.js | Validá la forma de los datos en ejecución y seleccioná explícitamente los campos editables. | Una prueba de contrato debe preservar los campos administrados por el servidor. |
| Go | Usá html/template para HTML, parámetros en database/sql y límites de tiempo acordes al servicio en net/http. | Comprobá escape contextual y cancelación con un servidor de prueba local. |

Para decisiones compartidas consultá las guías de OWASP sobre [autorización](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html) y [gestión de secretos](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html).
