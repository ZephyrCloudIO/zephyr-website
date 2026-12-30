import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const repository = 'ZephyrCloudIO/zephyr-website';
const application = 'https://api.zephyr-cloud.io/v2/application/zephyrcloudio/zephyr-website/zephyr-landing';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function client(base, token, fetchImpl) {
  return async (path, method = 'GET', body) => {
    assert.ok(token?.trim(), `Missing token for ${base}`);
    const response = await fetchImpl(base + path, {
      method,
      headers: { authorization: `Bearer ${token.trim()}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`${method} ${base}${path} failed (HTTP ${response.status})`);
    if (response.status === 204) return;
    const data = await response.json();
    return data?.value ?? data;
  };
}

export function isCurrent(pull, cleanup, sha) {
  const head = pull?.head;
  if (head?.repo?.full_name !== repository || !head.ref || head.ref.startsWith('release-please--')) return false;
  return cleanup ? pull.state === 'closed' : pull.state === 'open' && head.sha === sha;
}

async function findComment(github, number, marker) {
  for (let page = 1; ; page++) {
    const comments = await github(`/issues/${number}/comments?per_page=100&page=${page}`);
    const match = comments.find((c) => c.user?.login === 'github-actions[bot]' && c.body?.startsWith(marker));
    if (match || comments.length < 100) return match;
  }
}

async function waitFor(read, pause, error) {
  for (let i = 0; i < 10; i++) {
    if (i) await pause(2000);
    const result = await read();
    if (result) return result;
  }
  throw new Error(error);
}

// A rerun can publish a different snapshot for the same commit. Verify both.
async function findVersion(zephyr, snapshot, sha, pause) {
  assert.ok(snapshot, 'The Zephyr build did not report a snapshot ID');
  const { id } = await waitFor(
    async () => {
      const { entities } = await zephyr('/versions?page=0&sortBy=published&sortOrder=desc');
      return entities.find((entry) => !entry.deletedAt && entry.snapshot_id === snapshot);
    },
    pause,
    `No published Zephyr snapshot for ${sha}`,
  );
  assert.match(id, uuid);
  const version = await zephyr(`/versions/${id}`);
  assert.equal(version.id, id);
  assert.equal(version.snapshot_id, snapshot);
  assert.equal(version.dependencyVersion?.commitHash, sha, 'Zephyr snapshot belongs to a different commit');
  return version;
}

function origin(url) {
  const parsed = new URL(url);
  assert.equal(parsed.protocol, 'https:');
  return parsed.origin;
}

export async function run(command, env, fetchImpl = fetch, pause = sleep) {
  const { PR_NUMBER: number, HEAD_SHA: sha } = env;
  assert.ok(['check', 'deploy', 'cleanup'].includes(command));
  assert.equal(env.GITHUB_REPOSITORY, repository);
  assert.match(number, /^[1-9]\d*$/);
  const cleanup = command === 'cleanup';
  if (!cleanup) assert.match(sha, /^[a-f0-9]{40}$/);
  const name = `pr-${number}`;
  const description = `${repository}#${number}`;
  const marker = `<!-- zephyr-website-preview:${name} -->`;
  const github = client(`https://api.github.com/repos/${repository}`, env.GITHUB_TOKEN, fetchImpl);
  const zephyr = client(application, env.ZE_SECRET_TOKEN, fetchImpl);
  const current = async () => isCurrent(await github(`/pulls/${number}`), cleanup, sha);

  const proceed = await current();
  if (command === 'check') return proceed;
  if (!proceed) return;

  let comment = await findComment(github, number, marker);
  async function writeComment(message) {
    const body = `${marker}\n### Zephyr preview · ${name}\n\n${message}`;
    if (comment?.body === body) return;
    comment = comment
      ? await github(`/issues/comments/${comment.id}`, 'PATCH', { body })
      : await github(`/issues/${number}/comments`, 'POST', { body });
  }

  async function readEnvironment() {
    const { entities } = await zephyr('/environment');
    const existing = entities.find((e) => e.name === name && !e.deletedAt);
    if (existing) {
      assert.ok(
        existing.description === description &&
          !existing.isDefault &&
          !existing.locked &&
          !existing.protected &&
          existing.type !== 'production',
        `Refusing to manage unowned or protected ${name}`,
      );
    } else if (!cleanup) {
      // Zephyr promotes the first environment to default even when isDefault is false.
      assert.ok(
        entities.some((e) => e.isDefault && !e.deletedAt),
        'Expected an existing default environment',
      );
    }
    return existing;
  }

  const path = `/environment/${name}`;
  if (cleanup) {
    if (!comment) return;
    const existing = await readEnvironment();
    if (!(await current())) return;
    if (existing) await zephyr(path, 'DELETE');
    await writeComment('Preview removed after PR close.');
    return;
  }

  const version = await findVersion(zephyr, env.ZEPHYR_SNAPSHOT, sha, pause);
  const immutable = origin(version.remote_host);
  const existing = await readEnvironment();
  const pin = { channel: 'version', value: { value: version.id, label: version.dependencyVersion.name } };
  if (existing?.applicationVersionId !== version.id) {
    const resolved = await zephyr(`/environment/condition/version?channel=version&value=${version.id}`);
    assert.equal(resolved?.id, version.id, 'Zephyr resolved a different immutable version');
    if (!(await current())) return;
    if (!existing) {
      // Record intent before creation so even a failed assignment can be cleaned up.
      await writeComment(`Deploying \`${sha.slice(0, 7)}\`…`);
      await zephyr('/environment', 'POST', { name, description, isDefault: false, condition: pin });
    }
    await zephyr(path, 'POST', { applicationVersionId: version.id, condition: pin });
  }

  const deployed = await waitFor(
    async () => {
      const environment = await readEnvironment();
      return environment?.applicationVersionId === version.id && environment;
    },
    pause,
    `Zephyr did not assign ${version.id} to ${name}`,
  );
  const preview = origin(deployed.remote_host ?? deployed.url);
  if (await current()) {
    await writeComment(`[Open ${name}](${preview}) · [Immutable build \`${sha.slice(0, 7)}\`](${immutable})`);
  }
}

if (import.meta.main) {
  const command = process.argv[2];
  const result = await run(command, process.env);
  if (command === 'check') appendFileSync(process.env.GITHUB_OUTPUT, `current=${result}\n`);
}
