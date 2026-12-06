#!/usr/bin/env bash
# Posts a release note with a readable summary of changes to Discord
# the release-events webhook when a version of the app is promoted on Zapier:
#
#   🟢 `zapier-lenz 2.3.1` promoted on Zapier — https://zapier.com/apps/lenz/integrations
#
# Run it by hand after `zapier promote` (a promote is a CLI action on a
# developer's machine, so no workflow can see it). The webhook is the
# Discord release webhook URL (Discord channel settings, Integrations); the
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

USE_LLM=1
if [ "${ANNOUNCE_NO_LLM:-}" = "1" ]; then
    USE_LLM=0
elif [ "${ANNOUNCE_DRY_RUN:-}" = "1" ] && [ "${ANNOUNCE_USE_LLM:-}" != "1" ]; then
    USE_LLM=0
fi

NOTES="$(node -e '
const fs = require("fs");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");
const [root, version, useLlmFlag] = process.argv.slice(1);
const useLlm = useLlmFlag === "1";

function gitOut(args) {
  try {
    return execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 10 * 1024 * 1024,
    }).trim();
  } catch (_) {
    return "";
  }
}

let changelogSection = "";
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
  changelogSection = buf.join("\n").trim();
}

const prev = gitOut(["describe", "--tags", "--abbrev=0", "--match", "v[0-9]*.[0-9]*.[0-9]*", "HEAD^"]);
const range = prev ? `${prev}..HEAD` : "HEAD";
const rawSubjects = gitOut(["log", "--no-merges", "--max-count=25", "--pretty=%s", range]);

function cleanBullets(text) {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("- ") || l.startsWith("* "))
    .map((l) => "- " + l.slice(2).trim());
  if (!lines.length) return "";
  const out = [];
  let len = 0;
  for (const line of lines) {
    if (len + line.length + 1 > 1400) break;
    out.push(line);
    len += line.length + 1;
  }
  return out.join("\n");
}

function fallbackSummary() {
  if (changelogSection) {
    return changelogSection;
  }
  const subjects = rawSubjects.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const kept = [];
  for (const subj of subjects) {
    if (/^(chore|test|ci|build|style|refactor|docs|revert)(\([^)]*\))?!?:|\bbump version\b/i.test(subj)) {
      continue;
    }
    let s = subj
      .replace(/^(feat|fix|perf)(\([^)]*\))?!?:\s*/i, "")
      .replace(/\s*\(#[0-9]+\)\s*$/, "")
      .trim();
    if (!s) continue;
    s = s.charAt(0).toUpperCase() + s.slice(1);
    kept.push(`- ${s}`);
  }
  if (!kept.length && subjects.length) return "- Maintenance and stability updates.";
  return kept.slice(0, 12).join("\n");
}

async function main() {
  let summary = "";
  if (useLlm && (changelogSection || rawSubjects)) {
    const prompt = [
      `Write a concise, non-technical summary of what changed in Lenz Zapier integration v${version}.`,
      "Focus on user-facing capabilities, workflow changes, and practical impact.",
      "Skip internal-only refactors, test changes, and version bumps.",
      "No code detail, function names, or PR numbers — use plain, readable language.",
      "Output markdown: a few short bullet points (each starting with \"- \"), no preamble, no headers, under 1200 characters.",
      "",
      changelogSection ? `=== Changelog ===\n${changelogSection}\n` : "",
      rawSubjects ? `=== Commits ===\n${rawSubjects}\n` : "",
    ].filter(Boolean).join("\n");

    const apiKey = process.env.ANTHROPIC_API_KEY || "";
    const model = process.env.ANTHROPIC_MODEL || "claude-opus-4-6";
    if (apiKey && typeof fetch === "function") {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 45000);
          const resp = await fetch("https://api.anthropic.com/v1/messages", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-api-key": apiKey,
              "anthropic-version": "2023-06-01",
            },
            body: JSON.stringify({
              model,
              max_tokens: 700,
              messages: [{ role: "user", content: prompt }],
            }),
            signal: ctrl.signal,
          });
          clearTimeout(timer);
          if (resp.status === 429 || resp.status === 529) {
            await new Promise((r) => setTimeout(r, 2000));
            continue;
          }
          if (resp.ok) {
            const data = await resp.json();
            if (data && data.stop_reason === "end_turn" && Array.isArray(data.content)) {
              const text = data.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
              summary = cleanBullets(text);
            }
          }
          break;
        } catch (_) {
          break;
        }
      }
    }

    if (!summary) {
      try {
        const res = spawnSync("claude", ["-p", "--model", "opus", "--tools", ""], {
          input: prompt,
          encoding: "utf8",
          timeout: 60000,
          stdio: ["pipe", "pipe", "ignore"],
        });
        if (res.status === 0 && res.stdout) {
          summary = cleanBullets(res.stdout);
        }
      } catch (_) {}
    }
  }

  if (!summary) {
    summary = fallbackSummary();
  }
  process.stdout.write(summary);
}

main();
' "${ROOT}" "${VERSION}" "${USE_LLM}")"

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
    echo "Posted release announcement: ${MESSAGE}"
else
    echo "The release announcement post failed (curl exit $?); nothing was announced." >&2
    exit 1
fi
