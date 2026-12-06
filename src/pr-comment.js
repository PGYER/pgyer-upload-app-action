// Posts the install link and QR code of the uploaded build on the pull request, and keeps that one comment
// up to date on later uploads, so a reviewer (or the person an AI agent works for) can install the build
// from the pull request on their phone.
import { readFile } from 'node:fs/promises';
import { humanSize } from './pgyer.js';

const PLATFORMS = { 1: 'iOS', 2: 'Android', 3: 'HarmonyOS' };
const MARKETPLACE_URL = 'https://github.com/marketplace/actions/upload-app-to-pgyer';

export class GitHubError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** The run context from the runner's environment and event payload. */
export async function readContext(env = process.env) {
  let event = {};
  if (env.GITHUB_EVENT_PATH) {
    try {
      event = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8')) ?? {};
    } catch {
      event = {};
    }
  }
  return {
    eventName: env.GITHUB_EVENT_NAME ?? '',
    event,
    repository: env.GITHUB_REPOSITORY ?? '',
    sha: env.GITHUB_SHA ?? '',
    apiUrl: (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, ''),
    serverUrl: (env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, ''),
    runId: env.GITHUB_RUN_ID ?? '',
  };
}

/** A small GitHub REST client: request(method, path, body) resolves to the parsed JSON response. */
export function gitHubClient({ apiUrl, token, userAgent }) {
  return async function request(method, path, body) {
    const response = await fetch(`${apiUrl}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': userAgent,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    if (!response.ok) {
      let message = text;
      try {
        message = JSON.parse(text).message ?? text;
      } catch {
        // keep the raw text
      }
      throw new GitHubError(response.status, `GitHub answered ${response.status} to ${method} ${path.split('?')[0]}: ${String(message).slice(0, 200)}`);
    }
    return text ? JSON.parse(text) : null;
  };
}

/**
 * The pull requests this run belongs to: the event's pull request, or, for a push, the open pull requests
 * whose latest commit is the pushed one (AI coding agents usually push to the branch of an open pull request).
 */
export async function findPullRequests(context, request) {
  const { eventName, event } = context;
  if ((eventName === 'pull_request' || eventName === 'pull_request_target') && event.pull_request?.number) {
    return [{ number: event.pull_request.number, headSha: event.pull_request.head?.sha ?? '' }];
  }
  if (eventName === 'push' && context.sha && context.repository) {
    const pulls = await request('GET', `/repos/${context.repository}/commits/${context.sha}/pulls`);
    return (Array.isArray(pulls) ? pulls : [])
      .filter((pull) => pull.state === 'open' && pull.head?.sha === context.sha)
      .map((pull) => ({ number: pull.number, headSha: context.sha }));
  }
  return [];
}

/** Hidden first line that identifies this action's comment for one app, so each app keeps its own comment. */
export function commentMarker(info) {
  // Only [\w.-], with no '--', so the identifier can never end the HTML comment.
  const app = String(info.buildIdentifier || info.buildShortcutUrl || 'app').replace(/[^\w.-]/g, '').replace(/-{2,}/g, '-');
  return `<!-- pgyer-upload-app-action:${String(info.buildType ?? '').replace(/\D/g, '')}:${app || 'app'} -->`;
}

/** The comment text. `buildURL` is the download page of this exact build, never the app's latest version. */
export function commentBody({ info, buildURL, marker, headSha = '', context = {}, now = new Date() }) {
  const name = [info.buildName, info.buildVersion].filter(Boolean).join(' ') || 'The build';
  const build = info.buildBuildVersion ? ` (build ${info.buildBuildVersion})` : '';
  const details = [];
  if (PLATFORMS[info.buildType]) {
    details.push(PLATFORMS[info.buildType]);
  }
  if (info.buildFileSize && Number(info.buildFileSize) > 0) {
    details.push(humanSize(Number(info.buildFileSize)));
  }
  if (/^[0-9a-f]{7,40}$/i.test(headSha)) {
    details.push(`commit \`${headSha.slice(0, 7)}\``);
  }
  if (context.serverUrl && context.repository && /^\d+$/.test(String(context.runId ?? ''))) {
    details.push(`[workflow run](${context.serverUrl}/${context.repository}/actions/runs/${context.runId})`);
  }
  details.push(`uploaded ${now.toISOString().slice(0, 16).replace('T', ' ')} UTC`);

  const lines = [
    marker,
    `### 📱 ${escapeMarkdown(name + build)} is ready to install`,
    '',
    `**[Open the install page on your phone](${buildURL})**, or scan the QR code with the phone's camera.`,
    '',
  ];
  if (/^https:\/\//.test(info.buildQRCodeURL ?? '')) {
    lines.push(`<img src="${escapeHtml(info.buildQRCodeURL)}" width="160" height="160" alt="QR code for installing this build">`, '');
  }
  lines.push(
    details.join(' · '),
    '',
    `<sub>The link installs exactly this build. This comment is updated each time the workflow uploads the app again. Posted by <a href="${MARKETPLACE_URL}">Upload App to PGYER</a>.</sub>`,
  );
  return lines.join('\n');
}

/** Updates this action's comment for the app on the pull request, or posts a new one. */
export async function upsertComment(request, repository, number, marker, body) {
  for (let page = 1; page <= 10; page += 1) {
    const comments = await request('GET', `/repos/${repository}/issues/${number}/comments?per_page=100&page=${page}`);
    if (!Array.isArray(comments) || comments.length === 0) {
      break;
    }
    const existing = comments.find((comment) => typeof comment.body === 'string' && comment.body.startsWith(marker));
    if (existing) {
      try {
        const updated = await request('PATCH', `/repos/${repository}/issues/comments/${existing.id}`, { body });
        return { action: 'updated', url: updated?.html_url ?? existing.html_url ?? '' };
      } catch (error) {
        // A comment this token cannot edit (posted with another token, or deleted meanwhile): post a new one.
        if (!(error instanceof GitHubError) || ![403, 404].includes(error.status)) {
          throw error;
        }
        break;
      }
    }
    if (comments.length < 100) {
      break;
    }
  }
  const created = await request('POST', `/repos/${repository}/issues/${number}/comments`, { body });
  return { action: 'created', url: created?.html_url ?? '' };
}

/** Explains a failed comment in terms of the workflow settings the user can change. */
export function commentFailureHint(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof GitHubError && (error.status === 403 || error.status === 401)) {
    return `${message}. Give the job permission to comment by adding "permissions: { contents: read, pull-requests: write }" to the workflow. Pull requests from forks never get this permission.`;
  }
  return message;
}

function escapeMarkdown(text) {
  return escapeHtml(text).replace(/([\\`*_[\]#|~])/g, '\\$1');
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}
