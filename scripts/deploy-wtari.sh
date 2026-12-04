#!/bin/sh
case "$0" in
  */*) script_dir=${0%/*} ;;
  *) script_dir=. ;;
esac
exec /bin/sh "$script_dir/deploy-subgraph.sh" wtari "$@"
