import os
from pathlib import Path

assert os.environ["ECHO_CODE"] in Path("/app/echo.txt").read_text()
