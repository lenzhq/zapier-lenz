/* globals describe, it, expect, beforeAll, afterAll */

// scripts/announce-release.sh: posts the release note and non-engineering
// summary to the release webhook when a version is promoted. Nothing is ever
// sent from a test: the dry run prints, and the real path runs against a fake
// `curl` (and fake `claude`) that records what it was given.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { version: VERSION } = require('../package.json');

const script = path.join(__dirname, '..', 'scripts', 'announce-release.sh');
const APP_URL = 'https://zapier.com/apps/lenz/integrations';
const NOTE = (v) => `🟢 \`zapier-lenz ${v}\` promoted on Zapier — ${APP_URL}`;
const WEBHOOK = 'https://discord.com/api/webhooks/1234567890/abc_DEF-ghi.123';

let bin;
let log;

beforeAll(() => {
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-curl-'));
  log = path.join(bin, 'curl.log');
  // Records its arguments and stdin; exits with FAKE_CURL_EXIT (default 0).
  fs.writeFileSync(
    path.join(bin, 'curl'),
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${log}.args"\ncat > "${log}.stdin"\nexit \${FAKE_CURL_EXIT:-0}\n`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(bin, 'claude'),
    '#!/bin/sh\ncat >/dev/null\nprintf "%s\\n" "- **File uploads:** Extract Claims and Review a Draft now accept documents, images, and audio files."\n',
    { mode: 0o755 },
  );
});

afterAll(() => fs.rmSync(bin, { recursive: true, force: true }));

const run = (args, env = {}) =>
  spawnSync('bash', [script, ...args], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      ANTHROPIC_API_KEY: '',
      ANNOUNCE_NO_LLM: '1',
      ANNOUNCE_USE_LLM: '',
      ...env,
    },
  });
const sent = () => fs.existsSync(`${log}.args`);
const clean = () => ['.args', '.stdin'].forEach((s) => fs.rmSync(`${log}${s}`, { force: true }));

describe('scripts/announce-release.sh', () => {
  it('words the note like the SDK release notes, with the version, app link, and changelog summary', () => {
    clean();
    const out = run([VERSION], { ANNOUNCE_DRY_RUN: '1' });
    expect(out.status).toBe(0);
    const lines = out.stdout.trim().split('\n');
    expect(lines[0]).toBe(NOTE(VERSION));
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.slice(1).some((l) => l.startsWith('- '))).toBe(true);
    expect(sent()).toBe(false);
  });

  it('refuses anything that is not major.minor.patch, even in a dry run', () => {
    for (const bad of ['', '2.3', 'v2.3.1', '2.3.1-beta', '2.3.1"}; rm -rf /', '$(id)', '2.3.1\n']) {
      const out = run(bad === '' ? [] : [bad], { ANNOUNCE_DRY_RUN: '1', ANNOUNCE_FORCE: '1' });
      expect(out.status).toBe(2);
      expect(out.stdout).toBe('');
    }
  });

  it('refuses a version that is not the one in package.json, unless forced', () => {
    const out = run(['9.9.9'], { ANNOUNCE_DRY_RUN: '1' });
    expect(out.status).toBe(3);
    expect(out.stderr).toContain(`package.json says ${VERSION}`);
    expect(run(['9.9.9'], { ANNOUNCE_DRY_RUN: '1', ANNOUNCE_FORCE: '1' }).status).toBe(0);
  });

  it('says so and sends nothing when no webhook is set', () => {
    clean();
    const out = run([VERSION]);
    expect(out.status).toBe(0);
    expect(out.stdout).toContain('No KEY_SYSTEM_EVENTS_WEBHOOK_URL set; skipping.');
    expect(sent()).toBe(false);
  });

  it.each(['--version', 'https://example.com/hook', `${WEBHOOK}"; x`, 'https://discord.com/api/webhooks/1/{a,b}', 'http://discord.com/api/webhooks/1/abc', `${WEBHOOK}\n`])(
    'does not send to something that is not a Discord webhook URL: %p',
    (webhook) => {
      clean();
      const out = run([VERSION], { KEY_SYSTEM_EVENTS_WEBHOOK_URL: webhook });
      expect(out.status).toBe(2);
      expect(sent()).toBe(false);
      expect(out.stdout + out.stderr).not.toContain(webhook.trim() || 'x');
    },
  );

  it('posts the note and LLM-summarized embed, with the webhook on stdin and never in the arguments', () => {
    clean();
    const out = run([VERSION], { KEY_SYSTEM_EVENTS_WEBHOOK_URL: WEBHOOK, ANNOUNCE_NO_LLM: '0' });
    expect(out.status).toBe(0);
    expect(out.stdout).toContain(`Posted release announcement: ${NOTE(VERSION)}`);
    expect(out.stdout + out.stderr).not.toContain(WEBHOOK);
    const args = fs.readFileSync(`${log}.args`, 'utf-8');
    expect(args).not.toContain('discord.com');
    expect(args).toContain('--globoff');
    expect(args).toContain('--max-time');
    expect(args.split('\n')[0]).toBe('-q');
    expect(fs.readFileSync(`${log}.stdin`, 'utf-8')).toBe(`url = "${WEBHOOK}"\n`);
    const body = args.split('\n').find((l) => l.startsWith('{'));
    const parsed = JSON.parse(body);
    expect(parsed.content).toBeUndefined();
    expect(parsed.allowed_mentions).toEqual({ parse: [] });
    expect(parsed.embeds).toHaveLength(1);
    expect(parsed.embeds[0].title).toBe(`🟢 zapier-lenz ${VERSION} promoted on Zapier`);
    expect(parsed.embeds[0].color).toBe(3066993);
    expect(parsed.embeds[0].description).toContain(APP_URL);
    expect(parsed.embeds[0].description).toContain('- **File uploads:** Extract Claims and Review a Draft');
  });

  it('accepts an optional explicit git range argument for overriding the previous tag', () => {
    clean();
    const out = run([VERSION, 'HEAD~1..HEAD'], { ANNOUNCE_DRY_RUN: '1' });
    expect(out.status).toBe(0);
    const lines = out.stdout.trim().split('\n');
    expect(lines[0]).toBe(NOTE(VERSION));
    expect(lines.length).toBeGreaterThan(1);
    expect(sent()).toBe(false);
  });

  it('exits non-zero, says it failed and does not leak the webhook when the post fails', () => {
    clean();
    const out = run([VERSION], { KEY_SYSTEM_EVENTS_WEBHOOK_URL: WEBHOOK, FAKE_CURL_EXIT: '22' });
    expect(out.status).toBe(1);
    expect(out.stderr).toContain('failed (curl exit 22)');
    expect(out.stdout).not.toContain('Posted');
    expect(out.stdout + out.stderr).not.toContain(WEBHOOK);
  });
});
