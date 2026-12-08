"""Test settings, applied before the app is imported."""

import os

# TestClient sends Host: testserver; the app only answers trusted host names.
os.environ.setdefault(
    "GH_OPS_TRUSTED_HOSTS", '["127.0.0.1", "localhost", "testserver"]'
)
