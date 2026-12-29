# Historial local

Para un PR con dos commits locales identificados por sus SHA, usá la base común.

```bash
git merge-base "$BASE" "$HEAD_SHA"
git diff --stat "$BASE...$HEAD_SHA" --
git diff --no-ext-diff --no-textconv "$BASE...$HEAD_SHA" -- "$ARCHIVO"
git log --oneline --follow "$HEAD_SHA" -- "$ARCHIVO"
```

Para comparar dos versiones exactas usá dos argumentos separados en git diff en lugar de tres puntos. Para cambios sin commit distinguí git diff de git diff --cached. Si el clon es superficial y falta la base, registrá la limitación.

Relacioná la corrección histórica y su prueba con el comportamiento pedido en el PR. Si una prueba se movió, verificá que el nuevo caso conserve la misma aserción antes de marcar pérdida de cobertura. Omití datos sensibles del diff en el informe.
