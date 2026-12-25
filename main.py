"""Start Kavach: python main.py. A host such as Embarko gives the port in PORT."""

import os

import uvicorn

if __name__ == "__main__":
    uvicorn.run("app.main:app", host="0.0.0.0", port=int(os.environ.get("PORT", "8000")),
                proxy_headers=True, forwarded_allow_ips="*",  # tells http from https; addresses are read in app/main.py
                timeout_graceful_shutdown=2)  # live pages never finish by themselves; let them move to the new server
