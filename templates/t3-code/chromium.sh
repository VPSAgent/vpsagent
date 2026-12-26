#!/bin/sh
# `chromium`: the browser for agent screens. Its own sandbox needs kernel rights that a Locked
# Apartment does not have, so it is off, as for T3's own browser. The container is the boundary.
exec /opt/chromium/chrome --no-sandbox --no-first-run --no-default-browser-check \
  --password-store=basic "$@"
