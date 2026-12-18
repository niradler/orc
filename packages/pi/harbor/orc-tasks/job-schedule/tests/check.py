import re
from pathlib import Path
text = Path("/app/job.txt").read_text()
assert re.search(r"""\w{3,}""", text, re.I | re.S), text
