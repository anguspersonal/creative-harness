#!/bin/zsh
# usage, from harness/: zsh scripts/videos.sh <total-s> <brief.md>:<count>...
# Copies each brief once per video (a-v1.md, a-v2.md) and runs every copy at
# once through batch.ts. FILM_CMD overrides the film command.
total=$1
shift
if [ -z "$total" ] || [ $# -eq 0 ]; then
  echo "usage: zsh scripts/videos.sh <total-s> <brief.md>:<count>..."
  exit 2
fi
takes=()
for pair in "$@"; do
  file=${pair%%:*}
  count=${pair##*:}
  for k in $(seq 1 $count); do
    copy="${file:r}-v$k.md"
    cp "$file" "$copy" || exit 2
    takes+=("$copy")
  done
done
cmd=${FILM_CMD:-"bun scripts/film.ts --finalists 1 --no-gate --callsheet"}
echo "films: ${#takes[@]}"
bun scripts/batch.ts "${takes[@]}" --parallel ${#takes[@]} \
  --total-s $total --cmd "$cmd"
