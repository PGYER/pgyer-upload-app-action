import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  commentBody,
  commentFailureHint,
  commentMarker,
  findPullRequests,
  GitHubError,
  upsertComment,
} from '../src/pr-comment.js';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const INFO = {
  buildKey: 'abcdef0123456789',
  buildType: '2',
  buildName: 'Demo <App> *beta*',
  buildVersion: '1.2.3',
  buildBuildVersion: '7',
  buildFileSize: '2048',
  buildIdentifier: 'com.example.demo',
  buildShortcutUrl: 'demo',
  buildQRCodeURL: 'https://www.pgyer.com/app/qrcodeHistory/qr123',
};

/** A fake request(method, path, body) that answers from `routes` and records the calls. */
function fakeGitHub(routes) {
  const calls = [];
  const request = async (method, path, body) => {
    calls.push({ method, path, body });
    for (const [pattern, answer] of routes) {
      if (pattern.test(`${method} ${path}`)) {
        return typeof answer === 'function' ? answer(body) : answer;
      }
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  return { request, calls };
}

describe('findPullRequests', () => {
  test('uses the pull request of a pull_request event without calling GitHub', async () => {
    const github = fakeGitHub([]);
    const context = { eventName: 'pull_request', event: { pull_request: { number: 12, head: { sha: SHA } } } };
    assert.deepEqual(await findPullRequests(context, github.request), [{ number: 12, headSha: SHA }]);
    assert.equal(github.calls.length, 0);
  });

  test('finds open pull requests whose latest commit was pushed', async () => {
    const github = fakeGitHub([
      [/^GET \/repos\/o\/r\/commits\/0123.*\/pulls$/, [
        { number: 3, state: 'open', head: { sha: SHA } },
        { number: 4, state: 'closed', head: { sha: SHA } },
        { number: 5, state: 'open', head: { sha: 'f'.repeat(40) } },
      ]],
    ]);
    const context = { eventName: 'push', event: {}, sha: SHA, repository: 'o/r' };
    assert.deepEqual(await findPullRequests(context, github.request), [{ number: 3, headSha: SHA }]);
  });

  test('finds nothing for other events', async () => {
    const github = fakeGitHub([]);
    for (const eventName of ['workflow_dispatch', 'release', 'schedule', '']) {
      assert.deepEqual(await findPullRequests({ eventName, event: {}, sha: SHA, repository: 'o/r' }, github.request), []);
    }
    assert.equal(github.calls.length, 0);
  });
});

describe('commentBody', () => {
  const marker = commentMarker(INFO);
  const context = { serverUrl: 'https://github.com', repository: 'o/r', runId: '99' };
  const body = commentBody({
    info: INFO,
    buildURL: 'https://www.pgyer.com/abcdef0123456789',
    marker,
    headSha: SHA,
    context,
    now: new Date('2026-12-06T11:40:00Z'),
  });

  test('starts with a marker per platform and app', () => {
    assert.equal(marker, '<!-- pgyer-upload-app-action:2:com.example.demo -->');
    assert.ok(body.startsWith(`${marker}\n`));
    assert.notEqual(commentMarker({ ...INFO, buildType: '1' }), marker);
    assert.equal(commentMarker({ buildType: '3', buildShortcutUrl: 'ab-c' }), '<!-- pgyer-upload-app-action:3:ab-c -->');
    assert.equal(commentMarker({ buildType: '1"-->', buildIdentifier: 'x -->y' }), '<!-- pgyer-upload-app-action:1:x-y -->');
  });

  test('links to this exact build and shows its QR code', () => {
    assert.match(body, /\[Open the install page on your phone\]\(https:\/\/www\.pgyer\.com\/abcdef0123456789\)/);
    assert.match(body, /<img src="https:\/\/www\.pgyer\.com\/app\/qrcodeHistory\/qr123" width="160"/);
    assert.match(body, /Android · 2\.0 KB · commit `0123456` · \[workflow run\]\(https:\/\/github\.com\/o\/r\/actions\/runs\/99\) · uploaded 2026-12-06 11:40 UTC/);
  });

  test('escapes the app name', () => {
    assert.match(body, /### 📱 Demo &lt;App&gt; \\\*beta\\\* 1\.2\.3 \(build 7\) is ready to install/);
    assert.doesNotMatch(body, /<App>/);
  });

  test('leaves out what it does not know', () => {
    const plain = commentBody({ info: { buildKey: 'k' }, buildURL: 'https://www.pgyer.com/k', marker: '<!-- m -->', now: new Date(0) });
    assert.match(plain, /### 📱 The build is ready to install/);
    assert.doesNotMatch(plain, /<img|commit|workflow run/);
    const unsafe = commentBody({ info: { ...INFO, buildQRCodeURL: 'javascript:alert(1)' }, buildURL: 'u', marker: 'm' });
    assert.doesNotMatch(unsafe, /<img/);
  });
});

describe('upsertComment', () => {
  const marker = '<!-- pgyer-upload-app-action:2:com.example.demo -->';

  test('posts a new comment when there is none', async () => {
    const github = fakeGitHub([
      [/^GET .*\/issues\/7\/comments\?per_page=100&page=1$/, [{ id: 1, body: 'LGTM' }]],
      [/^POST \/repos\/o\/r\/issues\/7\/comments$/, { html_url: 'https://github.com/o/r/pull/7#issuecomment-2' }],
    ]);
    assert.deepEqual(await upsertComment(github.request, 'o/r', 7, marker, 'new body'), {
      action: 'created',
      url: 'https://github.com/o/r/pull/7#issuecomment-2',
    });
    assert.deepEqual(github.calls.at(-1).body, { body: 'new body' });
  });

  test('updates the comment for the same app, also on a later page', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, body: `comment ${i}` }));
    const github = fakeGitHub([
      [/page=1$/, page1],
      [/page=2$/, [{ id: 500, body: `${marker}\nold` }]],
      [/^PATCH \/repos\/o\/r\/issues\/comments\/500$/, { html_url: 'https://github.com/o/r/pull/7#issuecomment-500' }],
    ]);
    const result = await upsertComment(github.request, 'o/r', 7, marker, 'new body');
    assert.equal(result.action, 'updated');
    assert.deepEqual(github.calls.map((call) => call.method), ['GET', 'GET', 'PATCH']);
  });

  test('does not touch comments that only mention the marker or belong to another app', async () => {
    const github = fakeGitHub([
      [/^GET /, [
        { id: 1, body: `quoting ${marker}` },
        { id: 2, body: '<!-- pgyer-upload-app-action:1:com.example.demo -->\niOS build' },
      ]],
      [/^POST /, { html_url: 'u' }],
    ]);
    assert.equal((await upsertComment(github.request, 'o/r', 7, marker, 'b')).action, 'created');
  });

  test('posts a new comment when the old one cannot be edited', async () => {
    const github = fakeGitHub([
      [/^GET /, [{ id: 9, body: `${marker}\nold` }]],
      [/^PATCH /, () => { throw new GitHubError(403, 'forbidden'); }],
      [/^POST /, { html_url: 'u' }],
    ]);
    assert.equal((await upsertComment(github.request, 'o/r', 7, marker, 'b')).action, 'created');
  });

  test('passes other errors on', async () => {
    const github = fakeGitHub([[/^GET /, () => { throw new GitHubError(500, 'boom'); }]]);
    await assert.rejects(upsertComment(github.request, 'o/r', 7, marker, 'b'), /boom/);
  });
});

test('explains missing permissions', () => {
  assert.match(commentFailureHint(new GitHubError(403, 'Resource not accessible by integration')), /pull-requests: write/);
  assert.equal(commentFailureHint(new Error('socket hang up')), 'socket hang up');
});
