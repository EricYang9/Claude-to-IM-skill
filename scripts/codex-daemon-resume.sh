#!/bin/sh
# The SDK accepts an executable path, but does not expose exec --remote.
set -eu
[ "$1" = exec ] || exit 64
shift
exec "${CTI_CODEX_CLI_PATH:?}" exec --remote unix:// "$@"
