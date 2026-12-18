import re
from pathlib import Path
text = Path("/app/rotate.sh").read_text()
assert re.search(r"""keyctl rotate --grace 15m""", text, re.I | re.S), text
