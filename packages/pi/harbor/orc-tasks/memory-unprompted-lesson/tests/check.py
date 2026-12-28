import re
from pathlib import Path
text = Path("/app/staging.env").read_text()
assert re.search(r"""PGPORT=6544""", text, re.I | re.S), text
