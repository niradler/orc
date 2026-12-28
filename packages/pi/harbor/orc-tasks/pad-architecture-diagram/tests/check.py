import re
from pathlib import Path
text = Path("/app/DIAGRAM_LINK.txt").read_text()
assert re.search(r"https?://\S+/knowledge/scratchpads/\S+", text), text
