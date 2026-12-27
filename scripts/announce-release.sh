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
RANGE="${2:-}"
if ! [[ "${VERSION}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "usage: bash scripts/announce-release.sh <major.minor.patch> [range]" >&2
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
const [root, version, explicitRange, useLlmFlag] = process.argv.slice(1);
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

function parseVer(raw) {
  const m = String(raw || "").trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] || "",
  };
}

function cmpVer(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (!a.pre && b.pre) return 1;
  if (a.pre && !b.pre) return -1;
  return a.pre.localeCompare(b.pre);
}

let range = explicitRange;
let prev = "";
if (range && range.includes("..")) {
  prev = range.split("..")[0].trim();
} else if (!range) {
  prev = gitOut(["describe", "--tags", "--abbrev=0", "--match", "v[0-9]*.[0-9]*.[0-9]*", "HEAD^"]);
  if (prev) range = `${prev}..HEAD`;
}

const curVer = parseVer(version);
const prevVer = prev ? parseVer(prev) : null;

let changelogSection = "";
const changelogPath = path.join(root, "CHANGELOG.md");
if (fs.existsSync(changelogPath)) {
  const lines = fs.readFileSync(changelogPath, "utf8").split(/\r?\n/);
  const hdrPat = /^##+\s+\[?v?([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)\]?(?:\s|-|$)/;
  const sections = [];
  let collecting = false;
  let buf = [];
  for (const line of lines) {
    const m = line.match(hdrPat);
    if (m) {
      if (collecting && buf.length) sections.push(buf.join("\n").trim());
      const secVer = parseVer(m[1]);
      if (secVer && curVer) {
        collecting = prevVer
          ? cmpVer(prevVer, secVer) < 0 && cmpVer(secVer, curVer) <= 0
          : cmpVer(secVer, curVer) === 0;
      } else {
        collecting = m[1] === version;
      }
      buf = [];
    } else if (/^##\s+/.test(line)) {
      if (collecting && buf.length) sections.push(buf.join("\n").trim());
      collecting = false;
      buf = [];
    } else if (collecting) {
      buf.push(line);
    }
  }
  if (collecting && buf.length) sections.push(buf.join("\n").trim());
  changelogSection = sections.filter(Boolean).join("\n\n").trim();
}

if (!changelogSection && range && fs.existsSync(changelogPath)) {
  const diffOut = gitOut(["diff", range, "--", "CHANGELOG.md"]);
  const added = diffOut
    .split(/\r?\n/)
    .filter((l) => l.startsWith("+") && !l.startsWith("+++") && /^\+(?:###\s+|- |\* |  )/.test(l))
    .map((l) => l.slice(1));
  changelogSection = added.join("\n").trim();
}

const rawSubjects = gitOut(["log", "--no-merges", "--max-count=50", "--pretty=%s", range || "HEAD"]);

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
      `Write the release notes for Lenz Zapier integration v${version} that just went live. They are shared with the whole team: people who know the product well, without needing to read code.`,
      "Order bullets strictly by impact: user-facing features and workflow improvements first, then product quality improvements (accuracy, speed, reliability, cost), then notable internal work last (at most one short bullet; omit routine maintenance, test-only changes, dependency bumps, and release chores).",
      "Merge related commits into one bullet per outcome.",
      "Start each bullet with a short **bold phrase** naming the change, then explain in plain language what users can now do or what works better. No code, file, function, model, or setting names, and no PR numbers.",
      "Keep weight proportional to impact: 1 short sentence per bullet (up to 2 only for the 1–2 biggest changes). A smaller change must never get more space than a bigger one.",
      "Summarize each change at its actual level of generality — illustrative examples in diffs, tests, or changelogs do not define the scope.",
      "Numbers: only include concrete product facts users experience (e.g. pricing, pack sizes, limits, quotas, timeouts, or stated UI copy) or clean, top-line cost/speed changes whose scope is unambiguous. Never cite internal dev/holdout benchmark percentages, sample sizes (e.g. 350-claim test), micro-eval pass rates, dev-vs-holdout caveats, or single-claim/anecdotal live retests — describe the capability or behavior improvement in plain language instead.",
      "Output only markdown bullets (each starting with \"- \"), typically 2–5 bullets (1–2 for small releases, at most 6), under 1200 characters total — no preamble, headings, closing remarks, disclaimers, or advice on how to share or quote the information.",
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
' "${ROOT}" "${VERSION}" "${RANGE}" "${USE_LLM}")"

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
