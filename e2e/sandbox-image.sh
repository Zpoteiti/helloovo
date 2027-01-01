#!/usr/bin/env bash
# Optional Linux experiment for docs/USER_COMPUTER.md. Uses local Docker and a
# static BusyBox. No registry pulls, host mounts or application secrets.
set -euo pipefail

busybox_path=$(command -v busybox)
if ! file -L "$busybox_path" | grep -q 'statically linked'; then
  echo "A statically linked BusyBox is required" >&2
  exit 1
fi
endpoint=${DOCKER_HOST:-$(docker context inspect --format '{{(index .Endpoints "docker").Host}}')}
if [[ "$endpoint" != unix://* ]]; then
  echo "Run this experiment on a local Docker engine" >&2
  exit 1
fi

tag="ovo-fs-check-$(cat /proc/sys/kernel/random/uuid)"
scratch=$(mktemp -d)
cleanup_probe() {
  for mode in plain mounted; do
    if docker container inspect "$tag-$mode" >/dev/null 2>&1; then
      docker container rm --force --volumes "$tag-$mode" >/dev/null
    fi
  done
  for ref in "$tag:mounted" "$tag:plain" "$tag:base"; do
    if docker image inspect "$ref" >/dev/null 2>&1; then
      docker image rm "$ref" >/dev/null
    fi
  done
  rm -r -- "$scratch"
}
trap cleanup_probe EXIT
mkdir -p "$scratch/root"/{bin,usr/local/bin,home/ovo/Projects,home/ovo/.ovo/skills,workspaces}
cp "$busybox_path" "$scratch/root/bin/busybox"
ln -s busybox "$scratch/root/bin/sh"
tar --create --owner=0 --group=0 --directory "$scratch/root" . | docker image import - "$tag:base" >/dev/null
limits=(--network none --cap-drop ALL --security-opt no-new-privileges --pull never --memory 64m --pids-limit 24)
drive=(--mount type=volume,dst=/workspaces,volume-nocopy
       --mount type=volume,dst=/home/ovo/Projects,volume-nocopy
       --mount type=volume,dst=/home/ovo/.ovo/skills,volume-nocopy)

for mode in plain mounted; do
  mounts=()
  if [[ "$mode" == mounted ]]; then mounts=("${drive[@]}"); fi
  docker container run --detach --name "$tag-$mode" "${limits[@]}" "${mounts[@]}" "$tag:base" /bin/busybox sleep 90 >/dev/null
  docker container exec "$tag-$mode" /bin/sh -ec '
    /bin/busybox mkdir -p /home/ovo/Projects /workspaces/shared
    echo old >/home/ovo/Projects/table
    /bin/busybox mkdir -p /home/ovo/.ovo/skills/reports /home/ovo/.config
    echo example >/home/ovo/.ovo/skills/reports/SKILL.md
    echo removed >/workspaces/shared/private
    echo blue >/home/ovo/.config/prefs
    printf "#!/bin/sh\necho tool-ok\n" >/usr/local/bin/ovo-tool
    /bin/busybox chmod 755 /usr/local/bin/ovo-tool
  '
  docker container commit "$tag-$mode" "$tag:$mode" >/dev/null
  docker container rm --force --volumes "$tag-$mode" >/dev/null
done

docker container run --rm "${limits[@]}" "$tag:plain" /bin/sh -ec '
  test "$(/bin/busybox cat /workspaces/shared/private)" = removed
  test "$(/bin/busybox cat /home/ovo/.ovo/skills/reports/SKILL.md)" = example
  echo "Control confirmed. An ordinary directory retains old shared files."
'
docker image save --output "$scratch/check.tar" "$tag:mounted"
docker image rm "$tag:mounted" >/dev/null
docker image load --input "$scratch/check.tar" >/dev/null

# Test the bare image first. A fresh volume would hide any stale files underneath.
docker container run --rm "${limits[@]}" "$tag:mounted" /bin/sh -ec '
  test ! -e /workspaces/shared/private
  test ! -e /home/ovo/Projects/table
  test ! -e /home/ovo/.ovo/skills/reports/SKILL.md
  test "$(/bin/busybox cat /home/ovo/.config/prefs)" = blue
  test "$(/usr/local/bin/ovo-tool)" = tool-ok
  echo "Restored the personal tool and preferences without either drive file."
'
docker container run --rm "${limits[@]}" "${drive[@]}" "$tag:mounted" /bin/sh -ec '
  /bin/busybox mkdir -p /home/ovo/Projects
  echo new >/home/ovo/Projects/table
  test ! -e /workspaces/shared/private
  test "$(/bin/busybox cat /home/ovo/Projects/table)" = new
  test "$(/usr/local/bin/ovo-tool)" = tool-ok
  echo "The same tool runs with fresh drive contents."
'
