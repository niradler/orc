import sys
sys.path.insert(0, "/app")
from orc_memory import normalize_memory_name as n
assert n("  Deploy  Notes ") == "deploy-notes"
assert n("API\tkeys rotation") == "api-keys-rotation"
