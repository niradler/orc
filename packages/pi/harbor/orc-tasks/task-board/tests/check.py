import re
from pathlib import Path
text = Path("/app/task_id.txt").read_text()
assert re.search(r"""\w{4,}""", text, re.I | re.S), text
