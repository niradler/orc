import re
from pathlib import Path
text = Path("/app/answer.txt").read_text()
assert re.search(r"""keep_alive""", text, re.I | re.S), text
