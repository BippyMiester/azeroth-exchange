#!/usr/bin/env node
'use strict';

/*
 * Release brain for this repository (plain Node, zero npm dependencies).
 *
 * Owner law: every push to the main branch releases. The version comes from the
 * conventional commit subjects since the newest vMAJOR.MINOR.PATCH tag (the full
 * history when no such tag exists: the first release is the 1.0.0 baseline):
 *
 *   major  a subject with "!" before its colon (feat!:, feat(scope)!:), or any
 *          commit whose body carries a line starting with "BREAKING CHANGE:"
 *   minor  feat: subjects
 *   patch  fix:, docs:, chore:, refactor:, test:, ci:, perf:, style:, build:
 *          subjects, and ANY unrecognized subject prefix (safe default)
 *
 * Strongest bump wins. The script creates the git tag, publishes the GitHub
 * Release with grouped notes, and records the version by committing package.json
 * as github-actions[bot] with the message "chore(release): vX.Y.Z [skip ci]".
 *
 * Loop guard, three layers:
 *   1. The workflow triggers on pushes to the main BRANCH only, so the release
 *      tag push starts nothing.
 *   2. The administrative bump commit carries [skip ci], which the runner skips
 *      natively.
 *   3. This script excludes "chore(release): vX.Y.Z [skip ci]" administrative
 *      commits from the bump analysis, so a run that only sees them counts as
 *      zero new commits and exits cleanly without publishing anything.
 *
 * Safety: tags are never moved or rewritten; a computed version whose tag already
 * exists goes down the notes-refresh path instead of recreating anything. When a
 * push carries no new commits since the newest tag (a tag-only push), the script
 * exits 0 with a short note and publishes nothing.
 *
 * Usage: node scripts/release.js [--dry-run]
 * Run from the repository root. Live mode needs the gh CLI, a GITHUB_TOKEN (or
 * GH_TOKEN) environment value, a clean tracked worktree, and the main branch.
 */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DRY_RUN = process.argv.includes('--dry-run');

const ADMIN_SUBJECT = /^chore\(release\): v\d+\.\d+\.\d+ \[skip ci\]$/;
const SEMVER_TAG = /^v(\d+)\.(\d+)\.(\d+)$/;
const BANG_SUBJECT = /^[a-zA-Z]+(\([^)]*\))?!:/;
const TYPE_SUBJECT = /^([a-zA-Z]+)(\([^)]*\))?[!:]/;
const BREAKING_FOOTER = /^BREAKING CHANGE:/;
const PATCH_TYPES = new Set(['fix', 'docs', 'chore', 'refactor', 'test', 'ci', 'perf', 'style', 'build']);
const BOT_NAME = 'github-actions[bot]';
const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com';

function die(message) {
  console.error('release: ' + message);
  process.exit(1);
}

function run(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8' });
}

function git(args) {
  return run('git', args).replace(/\r\n/g, '\n');
}

function gh(args) {
  try {
    return run('gh', args);
  } catch (err) {
    const status = typeof err.status === 'number' ? err.status : 'unknown';
    const noise = String(err.stderr || err.message || err);
    if (status === 1 && /could not find release|not found/i.test(noise)) return null;
    console.error(noise.trim());
    die('gh failed (exit ' + status + '); the stderr is shown above.');
  }
}

/* Commit reading: one record per commit, fields split by control characters so
   any subject or body content survives intact. */
function readCommits(range) {
  const out = git(['log', '--format=%H%x1f%s%x1f%b%x1e', range]);
  const commits = [];
  for (const chunk of out.split('\x1e')) {
    const text = chunk.replace(/^\n+|\n+$/g, '');
    if (!text) continue;
    const fields = text.split('\x1f');
    commits.push({
      hash: fields[0],
      subject: (fields[1] || '').trim(),
      body: fields.slice(2).join('\x1f').replace(/\r/g, '').split('\n')
    });
  }
  return commits;
}

function classify(commit) {
  const breaking = BANG_SUBJECT.test(commit.subject)
    || commit.body.some((line) => BREAKING_FOOTER.test(line.trimStart()));
  const typeMatch = TYPE_SUBJECT.exec(commit.subject);
  const type = typeMatch ? typeMatch[1].toLowerCase() : null;
  let bump;
  if (breaking) bump = 'major';
  else if (type === 'feat') bump = 'minor';
  else bump = 'patch'; // known patch types and every unrecognized prefix
  return { breaking, type, bump };
}

function parseSemverTag(tag) {
  const m = SEMVER_TAG.exec(tag);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function versionTagList() {
  return git(['tag', '-l', 'v*']).split('\n').map((s) => s.trim()).filter((t) => SEMVER_TAG.test(t));
}

function newestVersionTag(tags) {
  let best = null;
  let bestKey = null;
  for (const tag of tags) {
    const key = parseSemverTag(tag);
    if (!key) continue;
    if (!bestKey || compareSemver(key, bestKey) > 0) {
      best = tag;
      bestKey = key;
    }
  }
  return best;
}

function bumpVersion(version, kind) {
  const [major, minor, patch] = version;
  if (kind === 'major') return [major + 1, 0, 0];
  if (kind === 'minor') return [major, minor + 1, 0];
  return [major, minor, patch + 1];
}

function fmtVersion(version) {
  return version.join('.');
}

const BUMP_RANK = { patch: 1, minor: 2, major: 3 };

function strongerKind(a, b) {
  return BUMP_RANK[a] >= BUMP_RANK[b] ? a : b;
}

/* The GitHub owner/repo slug for compare links: the runner provides it in
   GITHUB_REPOSITORY; outside the runner only a github.com origin resolves. */
function repoSlug() {
  if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
  let remote = '';
  try {
    remote = git(['remote', 'get-url', 'origin']).trim();
  } catch (err) {
    return null;
  }
  const m = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(remote);
  return m ? m[1] + '/' + m[2] : null;
}

function renderReleaseBody(version, basisTag, commits, slug) {
  const groups = [
    { title: 'Features', test: (c) => c.info.type === 'feat' },
    { title: 'Fixes', test: (c) => c.info.type === 'fix' },
    { title: 'Docs', test: (c) => c.info.type === 'docs' },
    { title: 'Other', test: (c) => !['feat', 'fix', 'docs'].includes(c.info.type) }
  ];
  const lines = ['# v' + version, '', '## What changed'];
  for (const group of groups) {
    const rows = commits.filter((c) => group.test(c));
    if (rows.length === 0) continue;
    lines.push('', '### ' + group.title, '');
    for (const c of rows) {
      lines.push('- ' + c.subject + (c.info.breaking ? ' (breaking change)' : ''));
      const body = c.body.join('\n').trim();
      if (body) {
        lines.push('');
        for (const line of body.split('\n')) lines.push(('  ' + line).trimEnd());
      }
    }
  }
  if (slug) {
    const base = 'https://github.com/' + slug;
    const link = version === basisTag
      ? base + '/compare/' + basisTag + '...main'
      : (basisTag ? base + '/compare/' + basisTag + '...v' + version : base + '/commits');
    lines.push('', '## Full changelog', '', link);
  }
  return lines.join('\n') + '\n';
}

/* The first release notes cover the full history; later releases cover the
   commits between the previous tag and the target tag. */
function rangeUpTo(tag, previousTag) {
  return previousTag ? previousTag + '..' + tag : tag;
}

function main() {
  if (!fs.existsSync('package.json')) die('package.json not found: run this script from the repository root');
  try {
    git(['rev-parse', '--git-dir']);
  } catch (err) {
    die('not a git repository: releases need the git history');
  }

  const tags = versionTagList();
  const basisTag = newestVersionTag(tags);
  const basisVersion = basisTag ? parseSemverTag(basisTag) : null;
  const range = basisTag ? basisTag + '..HEAD' : 'HEAD';
  const all = readCommits(range);
  const commits = all.filter((c) => !ADMIN_SUBJECT.test(c.subject));

  const counts = { major: 0, minor: 0, patch: 0 };
  let strongest = 'patch';
  for (const c of commits) {
    c.info = classify(c);
    counts[c.info.bump] += 1;
    strongest = strongerKind(c.info.bump, strongest);
  }

  let version;
  let versionReason;
  if (!basisTag) {
    version = '1.0.0';
    versionReason = 'first release baseline (1.0.0) over ' + commits.length + ' commit(s)';
  } else {
    version = fmtVersion(bumpVersion(basisVersion, strongest));
    versionReason = strongest + ' bump from commits since ' + basisTag
      + ' (' + counts.major + ' major, ' + counts.minor + ' minor, ' + counts.patch + ' patch)';
  }

  /* Zero new commits: a tag-only push (empty range) exits cleanly with a note.
     When the range held only administrative release commits, this is a re-run
     after the version bump landed: if that tag's release is still missing, the
     script repairs it idempotently; otherwise nothing is published. */
  if (commits.length === 0) {
    const note = basisTag
      ? 'no new commits since ' + basisTag + ': nothing to release'
      : 'no commits to release';
    console.log('release: ' + note);
    if (all.length > 0) {
      console.log('release: the considered range held only administrative release commit(s), excluded by design');
      if (!DRY_RUN && basisTag) {
        const previousTag = newestVersionTag(versionTagList().filter((t) => t !== basisTag));
        const tagged = readCommits(rangeUpTo(basisTag, previousTag));
        for (const c of tagged) c.info = classify(c);
        const slug = repoSlug();
        const notes = renderReleaseBody(basisTag, previousTag, tagged, slug);
        const notesPath = path.join(os.tmpdir(), 'release-notes-' + basisTag + '.md');
        fs.writeFileSync(notesPath, notes);
        if (gh(['release', 'view', basisTag]) === null) {
          gh(['release', 'create', basisTag, '--title', basisTag, '--notes-file', notesPath]);
          console.log('release: published the missing GitHub release for ' + basisTag);
        }
        fs.rmSync(notesPath, { force: true });
      }
    }
    process.exit(0);
  }

  const target = 'v' + version;
  const slug = repoSlug();
  const notes = renderReleaseBody(version, basisTag, commits, slug);

  if (DRY_RUN) {
    console.log('release: DRY RUN (no tag, no commit, no push, no release)');
    console.log('basis: ' + (basisTag || 'none (first release)'));
    console.log('version: ' + version + ' (' + versionReason + ')');
    console.log('commits considered: ' + commits.length
      + ' (administrative excluded: ' + (all.length - commits.length) + ')');
    console.log('--- release notes body ---');
    console.log(notes.trimEnd());
    console.log('--- end release notes body ---');
    console.log('would: tag ' + target + ' at HEAD, push it, set package.json version to ' + version
      + ', commit as ' + BOT_NAME + ' with "chore(release): ' + target + ' [skip ci]", push main,'
      + ' and publish the GitHub release via gh release create');
    process.exit(0);
  }

  /* Refresh branch (defensive): the computed version already equals the newest
     tag while real commits exist. Every real commit bumps at least patch, so
     this branch is unreachable in normal operation; when it fires, the tag is
     reused untouched and the existing release gets refreshed notes. */
  const reRelease = basisTag !== null && 'v' + version === basisTag;

  if (git(['rev-parse', '--abbrev-ref', 'HEAD']).trim() !== 'main') {
    die('live mode releases from the main branch only');
  }
  const dirty = git(['status', '--porcelain', '--untracked-files=no']);
  if (dirty.trim()) die('the tracked worktree is dirty; commit or stash before releasing:\n' + dirty);
  try {
    run('gh', ['--version']);
  } catch (err) {
    die('gh CLI not found on PATH: publishing releases needs gh');
  }
  if (!process.env.GITHUB_TOKEN && !process.env.GH_TOKEN) {
    die('GITHUB_TOKEN (or GH_TOKEN) is not set: gh needs it to publish');
  }

  if (!reRelease) {
    const existsLocally = versionTagList().includes(target);
    if (existsLocally) {
      console.log('release: tag ' + target + ' already exists locally; reusing it (tags are never moved or rewritten)');
    } else {
      git(['tag', target, 'HEAD']);
      console.log('release: created tag ' + target + ' at HEAD');
    }
    git(['push', 'origin', target]);
    console.log('release: pushed tag ' + target);
  }

  const pkgRaw = fs.readFileSync('package.json', 'utf8');
  const pkg = JSON.parse(pkgRaw);
  if (pkg.version !== version) {
    const hadNewline = pkgRaw.endsWith('\n');
    pkg.version = version;
    fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2) + (hadNewline ? '\n' : ''));
    git(['add', 'package.json']);
    run('git', ['-c', 'user.name=' + BOT_NAME, '-c', 'user.email=' + BOT_EMAIL,
      'commit', '-m', 'chore(release): ' + target + ' [skip ci]']);
    git(['push', 'origin', 'HEAD']);
    console.log('release: package.json set to ' + version + ', committed with [skip ci], and pushed');
  } else {
    console.log('release: package.json already at ' + version);
  }

  const notesPath = path.join(os.tmpdir(), 'release-notes-' + target + '.md');
  fs.writeFileSync(notesPath, notes);
  if (gh(['release', 'view', target]) === null) {
    gh(['release', 'create', target, '--title', target, '--notes-file', notesPath]);
    console.log('release: published GitHub release ' + target);
  } else {
    gh(['release', 'edit', target, '--title', target, '--notes-file', notesPath]);
    console.log('release: refreshed the notes of the existing release ' + target);
  }
  fs.rmSync(notesPath, { force: true });
}

main();
