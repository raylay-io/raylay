#!/bin/bash
# Core SDK modules must stay framework-agnostic.
#
# Scans the *source* modules (not a built bundle) for imports of React/Vue.
# Every client/src/*.ts file is core except the framework-binding
# entry points: react*.ts and use-room-connection.ts (React), and vue.ts (Vue).
# They are intentionally excluded and may import their framework.

set -e

CORE_FILES=()
for file in client/src/*.ts; do
  case "$(basename "$file")" in
    react*.ts | vue.ts | use-room-connection.ts) continue ;;
  esac
  CORE_FILES+=("$file")
done

if [ "${#CORE_FILES[@]}" -eq 0 ]; then
  echo "❌ ERROR: no core files matched client/src/*.ts"
  exit 1
fi

# Matches real import/require statements, not the substring "react" anywhere.
IMPORT_RE="(from[[:space:]]*['\"](react|react-dom|vue|@vue)([/'\"]|$)|require\([[:space:]]*['\"](react|react-dom|vue|@vue)([/'\"]|$))"

failed=0
for file in "${CORE_FILES[@]}"; do
  if [ ! -f "$file" ]; then
    echo "❌ ERROR: core file missing: $file"
    failed=1
    continue
  fi
  if grep -nE "$IMPORT_RE" "$file"; then
    echo "❌ ERROR: $file imports a UI framework"
    failed=1
  fi
done

if [ "$failed" -ne 0 ]; then
  exit 1
fi

echo "✅ Core SDK is framework-agnostic (no React/Vue imports)"
exit 0
