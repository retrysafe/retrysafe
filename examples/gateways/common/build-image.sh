#!/bin/sh
# Builds the example server image: retrysafe-gateway-example:local
#
#   sh examples/gateways/common/build-image.sh
#
# It packs the RetrySafe packages from this repository (build them first with `pnpm build`), and
# builds the image from them with Docker. The build needs the network, to fetch node:22-slim and
# the third-party packages RetrySafe depends on. Nothing is pushed anywhere.
set -eu

here="$(cd "$(dirname "${0}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
image="${RS_EXAMPLE_IMAGE:-retrysafe-gateway-example:local}"

context="$(mktemp -d "${TMPDIR:-/tmp}/rs-gateway-image.XXXXXX")"
trap 'rm -rf "$context"' EXIT
mkdir -p "$context/tarballs"

for package in core profiles proxy sdk tester cli; do
  (cd "$repo/packages/$package" && pnpm pack --pack-destination "$context/tarballs" >/dev/null)
  # pnpm's prepack copies LICENSE, NOTICE and the profiles in; take them out of the working tree.
  (cd "$repo/packages/$package" && node "$repo/scripts/prepack.mjs" --clean)
done

cp "$here/Dockerfile" "$here/fake-server.json" "$here/http-bridge.mjs" "$here/serve.sh" "$context/"
docker build --quiet --tag "$image" "$context" >/dev/null
echo "built $image"
