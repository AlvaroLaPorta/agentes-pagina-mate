---
name: static-analysis
description: Interpretar informes SAST existentes de Semgrep y CodeQL, resumir SARIF 2.1.0 y comparar cobertura, reglas y estados entre ejecuciones de CI.
---

# Informes de análisis estático

Adaptación de Trail of Bits, Axel Mierczuk y Paweł Płatek (CC BY-SA 4.0). Requiere un reporte exportado. Generarlo en origen corresponde al entorno de CI con Semgrep o CodeQL y su configuración de lenguajes y reglas. Esta skill no instala ni invoca esas CLI.

Para contar resultados de un archivo local usá Python 3.9+ desde esta carpeta con `python3 scripts/sarif_summary.py informe.sarif`. El script devuelve conteos por ejecución, nivel declarado, estado de línea base y presencia de supresiones. No imprime mensajes ni deduplica. Si falta Python, seguí [la lectura manual](references/sarif.md).

Compará cobertura antes de interpretar diferencias. Para cada grupo informá herramienta, identificador de regla, estado, cantidad, control asociado y evidencia de corrección. Señalá si cambió el conjunto de reglas o falló una ejecución. No interpretes un total cero como aprobación automática.
