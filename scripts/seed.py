"""Load data/playbooks.json into your Moss project: python scripts/seed.py

Kavach also does this by itself each time it starts."""

import asyncio
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))

from app.knowledge import INDEX, publish  # noqa: E402

try:
    print(f"{INDEX} is ready with {asyncio.run(publish())} playbooks")
except KeyError as missing:
    sys.exit(f"Set {missing}")
