import re
from pathlib import Path
text = Path("/app/rca.txt").read_text()
assert re.search(r"""(timezone|\btz\b).*(freezegun|utc)|(freezegun|utc).*(timezone|\btz\b)""", text, re.I | re.S), text
