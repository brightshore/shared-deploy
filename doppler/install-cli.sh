#!/bin/sh
# install-cli.sh ARCH DEST
#
# The Doppler CLI every image starts under (doppler-run.sh), pinned once for
# every app that uses the kit: one release, downloaded from GitHub
# for linux/ARCH (amd64 or arm64, Docker's TARGETARCH), checked against the
# SHA-256 its checksums.txt gives, and installed executable at DEST.
#
# Run in an image's build stage, with curl or wget, sha256sum, tar and install
# (Debian and Alpine both carry them):
#
#   ADD --checksum=sha256:<this file's SHA-256> \
#     https://raw.githubusercontent.com/brightshore/shared-deploy/<commit>/doppler/install-cli.sh /tmp/install-cli.sh
#   RUN sh /tmp/install-cli.sh "$TARGETARCH" /out/doppler
#
# install-cli.sh --version prints the pinned version, for a test that checks
# an image's `doppler --version`.
#
# To move the pin: the new version and both architectures' SHA-256s from that
# release's checksums.txt, here, in a new kit release.
set -eu
version=3.77.1
usage() {
  echo "usage: install-cli.sh ARCH DEST | --version" >&2
  exit 2
}
if [ "${1:-}" = --version ]; then
  [ "$#" -eq 1 ] || usage
  printf '%s\n' "$version"
  exit 0
fi
[ "$#" -eq 2 ] || usage
arch=$1 dest=$2
case "$arch" in
  amd64) sum=001f89a42629f9cb827cd86683c4c2dbf87c6299a8d6130643b98044bf5ed80a ;;
  arm64) sum=a7f4be5b30295921dfe1cdc34f905cd017210ec3264a47d46e315ab09cb03e1c ;;
  *) echo "install-cli: no Doppler CLI pinned for '$arch'" >&2; exit 1 ;;
esac
url=https://github.com/DopplerHQ/cli/releases/download/$version/doppler_${version}_linux_$arch.tar.gz
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
if command -v curl >/dev/null 2>&1; then
  curl -fsSLo "$tmp/doppler.tar.gz" "$url"
elif command -v wget >/dev/null 2>&1; then
  wget -qO "$tmp/doppler.tar.gz" "$url"
else
  echo "install-cli: neither curl nor wget is here to download $url" >&2
  exit 1
fi
if ! echo "$sum  $tmp/doppler.tar.gz" | sha256sum -c - >/dev/null 2>&1; then
  echo "install-cli: the Doppler CLI $version for $arch does not match its pinned SHA-256; nothing installed" >&2
  exit 1
fi
tar -xzf "$tmp/doppler.tar.gz" -C "$tmp" doppler
install -D -m 0755 "$tmp/doppler" "$dest"
echo "install-cli: Doppler CLI $version for $arch installed at $dest"
