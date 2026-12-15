#!/usr/bin/env bash
# `forepaw` wrapper: run the local dev build under ~/dev/personal/forepaw when
# present (debug before release), otherwise execute FOREPAW_STABLE or
# `forepaw-stable` from PATH.

stable=${FOREPAW_STABLE:-forepaw-stable}

for profile in debug release; do
  dev="$HOME/dev/personal/forepaw/target/$profile/forepaw"
  if [[ -x "$dev" ]]; then
    exec "$dev" "$@"
  fi
done

exec "$stable" "$@"
