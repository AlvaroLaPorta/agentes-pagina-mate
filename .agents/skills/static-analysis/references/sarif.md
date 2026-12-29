# Lectura manual de SARIF

- Separá runs por tool.driver.name, versión y revisión. Revisá invocations[].executionSuccessful y los diagnósticos. Si faltan datos, consultá el estado de CI.
- En Semgrep identificá la regla y la configuración de patrones que produjo la alerta. En CodeQL registrá la consulta, paquete y lenguaje de la base analizada. Para ambos contrastá ruleId con el catálogo de reglas de la ejecución.
- Compará partialFingerprints solo entre productores y versiones compatibles. Si faltan, usá regla y ubicación saneada como agrupación tentativa. Dos herramientas pueden referirse al mismo control con identificadores distintos.
- Separá level de la gravedad de seguridad del productor. Si falta level, revisá la configuración de la regla. Conservá baselineState y revisá el estado de cada supresión antes de excluirla. Un registro absent describe la línea base, no una alerta actual.
- El resumen cuenta registros, incluidas ausencias y supresiones. Una ejecución sin results se indica por separado. El lector comprueba la estructura básica, no valida el esquema completo ni resuelve archivos externos.
