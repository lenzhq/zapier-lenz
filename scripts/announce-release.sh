#!/usr/bin/env bash
# Posts a release note with a summary of changes from CHANGELOG.md to Discord
# #key-system-events when a version of the app is promoted on Zapier:
#
#   🟢 `zapier-lenz 2.3.1` promoted on Zapier — https://zapier.com/apps/lenz/integrations
#
# Run it by hand after `zapier promote` (a promote is a CLI action on a
# developer's machine, so no workflow can see it). The webhook is the
# #key-system-events webhook URL (Discord channel settings, Integrations); the
# SDK repos hold it as a repo secret, which cannot be read back, so get it from
# Discord. Enter it without leaving it in shell history:
#
#   read -rs KEY_SYSTEM_EVENTS_WEBHOOK_URL; export KEY_SYSTEM_EVENTS_WEBHOOK_URL
#   bash scripts/announce-release.sh 2.3.1
#
# The webhook is read from the environment, never written to a file, and handed
# to curl on stdin, not as an argument, so it is not in the process list. It
# must look like a Discord webhook URL, or nothing is sent. With no webhook set
# the script says so and exits 0, like the SDK workflows.
#
# The version must be major.minor.patch and equal the version in package.json
# (the release commit sets it), so a typo cannot announce a version that was
# never promoted; ANNOUNCE_FORCE=1 skips that check. ANNOUNCE_DRY_RUN=1 prints
# the message and sends nothing.
set -euo pipefail

VERSION="${1:-}"
if ! [[ "${VERSION}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "usage: bash scripts/announce-release.sh <major.minor.patch>" >&2
    exit 2
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ "${ANNOUNCE_FORCE:-}" != "1" ]; then
    PACKAGE_VERSION="$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "${ROOT}/package.json" | head -1)"
    if [ "${VERSION}" != "${PACKAGE_VERSION}" ]; then
        echo "package.json says ${PACKAGE_VERSION:-<none>}, not ${VERSION}; refusing to announce a version that was not released (ANNOUNCE_FORCE=1 to override)." >&2
        exit 3
    fi
fi

APP_URL="https://zapier.com/apps/lenz/integrations"
MESSAGE="🟢 \`zapier-lenz ${VERSION}\` promoted on Zapier — ${APP_URL}"

NOTES="$(node -e '
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const [root, version] = process.argv.slice(1);

let notes = "";
const changelogPath = path.join(root, "CHANGELOG.md");
if (fs.existsSync(changelogPath)) {
  const lines = fs.readFileSync(changelogPath, "utf8").split(/\r?\n/);
  const pat = new RegExp(`^##+\\s+\\[?v?${version.replace(/\./g, "\\.")}\\]?(?:\\s|-|$)`);
  let collecting = false;
  const buf = [];
  for (const line of lines) {
    if (!collecting) {
      if (pat.test(line)) collecting = true;
    } else {
      if (/^##\s+/.test(line)) break;
      buf.push(line);
    }
  }
  notes = buf.join("\n").trim();
}

if (!notes) {
  try {
    let range = "HEAD";
    try {
      const prev = execFileSync("git", ["-C", root, "describe", "--tags", "--abbrev=0", "--match", "v[0-9]*.[0-9]*.[0-9]*", "HEAD^"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (prev) range = `${prev}..HEAD`;
    } catch (_) {}
    notes = execFileSync("git", ["-C", root, "log", "--no-merges", "--max-count=25", "--pretty=- %s", range], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch (_) {}
}
process.stdout.write(notes);
' "${ROOT}" "${VERSION}")"

if [ "${ANNOUNCE_DRY_RUN:-}" = "1" ]; then
    echo "${MESSAGE}"
    if [ -n "${NOTES}" ]; then
        echo "${NOTES}"
    fi
    exit 0
fi

WEBHOOK="${KEY_SYSTEM_EVENTS_WEBHOOK_URL:-}"
if [ -z "${WEBHOOK}" ]; then
    echo "No KEY_SYSTEM_EVENTS_WEBHOOK_URL set; skipping."
    exit 0
fi
if ! [[ "${WEBHOOK}" =~ ^https://(discord|discordapp|canary\.discord|ptb\.discord)\.com/api/webhooks/[0-9]+/[A-Za-z0-9._-]+$ ]]; then
    echo "KEY_SYSTEM_EVENTS_WEBHOOK_URL does not look like a Discord webhook URL; not sending." >&2
    exit 2
fi

PAYLOAD="$(node -e '
const [version, url, notes] = process.argv.slice(1);
let desc = url;
if (notes) desc += "\n\n" + notes;
if (desc.length > 3500) desc = desc.slice(0, 3487) + "\n…(truncated)";
const body = {
  embeds: [{ title: `🟢 zapier-lenz ${version} promoted on Zapier`, description: desc, color: 3066993 }],
  allowed_mentions: { parse: [] },
};
process.stdout.write(JSON.stringify(body));
' "${VERSION}" "${APP_URL}" "${NOTES}")"

if printf 'url = "%s"\n' "${WEBHOOK}" | curl -q -K - --globoff --max-time 15 -fsS \
    -H "Content-Type: application/json" -X POST -d "${PAYLOAD}" >/dev/null 2>&1; then
    echo "Posted to #key-system-events: ${MESSAGE}"
else
    echo "The post to #key-system-events failed (curl exit $?); nothing was announced." >&2
    exit 1
fi
