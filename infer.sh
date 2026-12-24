#!/usr/bin/env bash
# Runs the workflows in plan.roc whose triggers match this GitHub event.
set -euo pipefail

case $GITHUB_EVENT_NAME in
  pull_request) exec six ci pull_request ;;
  schedule) exec six ci schedule "$SCHEDULE" ;;
  push)
    [[ $GITHUB_REF_TYPE == branch ]] && exec six ci push "$GITHUB_REF_NAME"
    echo '::error::A plan has no trigger for tags. Limit push to branches, or run six build NAME.'
    ;;
  *) echo "::error::infer cannot run on $GITHUB_EVENT_NAME. Run six build NAME instead." ;;
esac
exit 1
