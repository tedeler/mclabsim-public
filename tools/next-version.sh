#!/bin/sh
# Computes the version of the next release from the existing Git tags.
#
#   tools/next-version.sh           next version with the current major number  (e.g. 0.07)
#   tools/next-version.sh 1         next version with major number 1            (e.g. 1.01)
#
# Scheme: v<major>.<minor>, minor with at least two digits (v0.01, v0.02, ... v0.99, v0.100).
#   - Minor is counted up by one with every release.
#   - Major is only changed by hand (input "major" of the release workflow). A new major number
#     starts again at minor 01. A major number lower than the highest existing one is refused.
#   - Without any release tag the first version is 0.01.
# Output: the version without "v" (0.01) on stdout. Needs the tags: git fetch --tags.
set -e

highest_major=$(git tag --list 'v[0-9]*.[0-9]*' \
    | sed -n 's/^v\([0-9][0-9]*\)\.\([0-9][0-9]*\)$/\1/p' | sort -n | tail -1)
highest_major=${highest_major:-0}

major=${1:-$highest_major}
case "$major" in
    ''|*[!0-9]*) echo "ERROR: major must be a non-negative integer, not '$major'" >&2; exit 2 ;;
esac
major=$((major + 0))                                  # "01" -> 1
if [ "$major" -lt "$highest_major" ]; then
    echo "ERROR: major $major is lower than the highest existing major $highest_major" >&2
    exit 2
fi

last_minor=$(git tag --list "v$major.*" \
    | sed -n "s/^v$major\.\([0-9][0-9]*\)\$/\1/p" | sed 's/^0*//' | sort -n | tail -1)
next_minor=$(( ${last_minor:-0} + 1 ))

printf '%d.%02d\n' "$major" "$next_minor"
