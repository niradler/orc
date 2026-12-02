#!/bin/bash
cat > /app/orc_memory.py <<'PY'
import re
def normalize_memory_name(name):
    return re.sub(r"\s+", "-", name.strip().lower())
PY
