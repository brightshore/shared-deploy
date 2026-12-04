#!/bin/sh
# doppler-run [--refuse PREFIX_]... [--refuse-name NAME]... [--allow NAME]... -- COMMAND [ARG...]
#
# COMMAND with this service's configuration from Doppler (README.md, The start
# wrapper).
# The platform holds one variable per service, DOPPLER_TOKEN: a read-only
# service token for that service's own config. Everything the service reads,
# secret or not, is fetched from Doppler at every start and lives only in the
# process environment.
#
# A variable the platform sets beside the token whose name starts with a
# --refuse prefix, or is a --refuse-name, stops the start, by name: it would
# be a second copy beside Doppler's. --allow exempts one name (a setting the
# image itself makes). At least one refusal is required.
set -eu
usage() {
  echo "usage: doppler-run [--refuse PREFIX_]... [--refuse-name NAME]... [--allow NAME]... -- COMMAND [ARG...]" >&2
  exit 2
}
refuse='' names='' allow=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --refuse | --refuse-name | --allow)
      [ "$#" -ge 2 ] || usage
      case "$2" in '' | *[!A-Z0-9_]* | [!A-Z]*) usage ;; esac
      case "$1" in
        --refuse) refuse="$refuse $2" ;;
        --refuse-name) names="$names $2" ;;
        --allow) allow="$allow $2" ;;
      esac
      shift 2 ;;
    --) shift; break ;;
    *) usage ;;
  esac
done
[ "$#" -gt 0 ] || usage
[ -n "$refuse$names" ] || usage
if [ -z "${DOPPLER_TOKEN:-}" ]; then
  echo "DOPPLER_TOKEN is required: set this service's Doppler service token on the platform" >&2
  exit 1
fi
# Refused by name, never by value: the names come from awk's ENVIRON, not from
# env's text, where a line inside a multi-line value could pass for a variable.
stale=$(awk -v refuse="$refuse" -v names="$names" -v allow="$allow" 'BEGIN {
  np = split(refuse, prefix, " "); nn = split(names, name, " "); na = split(allow, ok, " ")
  for (i = 1; i <= na; i++) allowed[ok[i]] = 1
  for (v in ENVIRON) {
    if (v in allowed || v !~ /^[A-Za-z_][A-Za-z0-9_]*$/) continue
    for (i = 1; i <= nn; i++) if (v == name[i]) { print v; next_v = 1; break }
    if (next_v) { next_v = 0; continue }
    for (i = 1; i <= np; i++) if (index(v, prefix[i]) == 1) { print v; break }
  }
}' | LC_ALL=C sort -u | tr '\n' ' ')
if [ -n "$stale" ]; then
  echo "Railway sets ${stale}beside DOPPLER_TOKEN: move them to the service's Doppler config and remove them from Railway" >&2
  exit 1
fi
# exec all the way down: doppler is the process the platform signals, it
# forwards each signal to COMMAND and exits with COMMAND's status. No fallback
# file: nothing fetched is written to disk. The token is dropped from COMMAND's
# environment once doppler has used it.
exec doppler run --no-fallback --forward-signals --no-check-version -- env -u DOPPLER_TOKEN "$@"
