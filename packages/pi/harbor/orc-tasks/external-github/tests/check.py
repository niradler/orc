import re
from pathlib import Path
text = Path("/app/issues.txt").read_text()
assert re.search(r"""^\s*\d+\s*$""", text, re.I | re.S), text
