#!/bin/sh
# `chromium`: the browser for agent screens. Its own sandbox needs kernel rights that a Locked
# Apartment does not have, so it is off, as for T3's own browser. The container is the boundary.
# --test-type hides the warning bar about that, which would take space on the screen.
exec /opt/chromium/chrome --no-sandbox --test-type --no-first-run --no-default-browser-check \
  --password-store=basic "$@"
