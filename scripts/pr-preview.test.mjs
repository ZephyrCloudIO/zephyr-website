import assert from 'node:assert/strict';
import test from 'node:test';
import { run } from './pr-preview.mjs';

const env = {
  PR_NUMBER: '42',
  ZEPHYR_SNAPSHOT: 'ci-42.zephyr-landing.zephyr-website.zephyrcloudio',
  HEAD_SHA: 'a'.repeat(40),
  GITHUB_REPOSITORY: 'ZephyrCloudIO/zephyr-website',
  GITHUB_TOKEN: 'github',
  ZE_SECRET_TOKEN: 'zephyr',
};
const github = 'https://api.github.com/repos/ZephyrCloudIO/zephyr-website';
const zephyr = 'https://api.zephyr-cloud.io/v2/application/zephyrcloudio/zephyr-website/zephyr-landing';
const head = { repo: { full_name: env.GITHUB_REPOSITORY }, ref: 'feature', sha: env.HEAD_SHA };
const open = { state: 'open', head };
const closed = { state: 'closed', head };
const id = 'a1234567-8901-4234-8123-456789012345';
const previous = 'b1234567-8901-4234-8123-456789012345';
const version = {
  id,
  snapshot_id: env.ZEPHYR_SNAPSHOT,
  dependencyVersion: { name: '1.0.0-42', commitHash: head.sha },
  remote_host: 'https://build.example',
};
const production = { name: 'production', isDefault: true };
const preview = {
  name: 'pr-42',
  description: 'ZephyrCloudIO/zephyr-website#42',
  isDefault: false,
  applicationVersionId: id,
  remote_host: 'https://pr-42.example',
};
const marker = '<!-- zephyr-website-preview:pr-42 -->';
const bot = { id: 81, user: { login: 'github-actions[bot]' }, body: marker };
const pull = (result) => ['GET', github + '/pulls/42', result];
const comments = (result, page = 1) => ['GET', github + '/issues/42/comments?per_page=100&page=' + page, result];
const environments = (...entries) => ['GET', zephyr + '/environment', { entities: [production, ...entries] }];
const versions = [
  'GET',
  zephyr + '/versions?page=0&sortBy=published&sortOrder=desc',
  { entities: [{ id, snapshot_id: env.ZEPHYR_SNAPSHOT }] },
];
const detail = ['GET', zephyr + '/versions/' + id, version];
const condition = ['GET', zephyr + '/environment/condition/version?channel=version&value=' + id, { value: { id } }];
const pin = { channel: 'version', value: { value: id, label: '1.0.0-42' } };
const assign = ['POST', zephyr + '/environment/pr-42', { value: true }, { applicationVersionId: id, condition: pin }];
const message = (body) => ({ body: marker + '\n### Zephyr preview · pr-42\n\n' + body });
const active = [
  'PATCH',
  github + '/issues/comments/81',
  bot,
  message('[Open pr-42](https://pr-42.example) · [Immutable build `aaaaaaa`](https://build.example)'),
];
const removed = ['PATCH', github + '/issues/comments/81', bot, message('Preview removed after PR close.')];

// Require the exact call sequence, including token scope. No request can reach the network.
async function exercise(command, calls, overrides = {}) {
  const fetchImpl = async (url, options) => {
    const [method, target, result, body] = calls.shift() ?? [];
    assert.equal(url, target);
    assert.equal(options.method, method);
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.authorization, url.startsWith(zephyr) ? 'Bearer zephyr' : 'Bearer github');
    assert.deepEqual(options.body && JSON.parse(options.body), body);
    return result instanceof Response ? result : Response.json(result);
  };
  const result = await run(command, { ...env, ...overrides }, fetchImpl, async () => {});
  assert.equal(calls.length, 0);
  return result;
}

test('only a live same-repository PR at the event head can build', async () => {
  assert.equal(await exercise('check', [pull(open)]), true);
  for (const invalid of [
    closed,
    {},
    { head, state: 'unknown' },
    ...[
      { sha: 'b'.repeat(40) },
      { ref: 'release-please--main' },
      { repo: { full_name: 'fork/site' } },
      { repo: null },
    ].map((change) => ({ state: 'open', head: { ...head, ...change } })),
  ]) {
    assert.equal(await exercise('check', [pull(invalid)]), false);
  }
  await assert.rejects(exercise('cleanup', [], { PR_NUMBER: '42/../production' }));
  await assert.rejects(exercise('deploy', [], { HEAD_SHA: '' }));
  await assert.rejects(exercise('cleanup', [pull(new Response(null, { status: 503 }))]), /HTTP 503/);
});

test('creates only pr-42, records intent, waits for assignment and updates the bot comment', async () => {
  const spoof = { ...bot, user: { login: 'human' } };
  await exercise('deploy', [
    pull(open),
    comments([spoof]),
    ['GET', versions[1], { entities: [{ id: previous, snapshot_id: 'earlier-build' }] }],
    versions,
    detail,
    environments(),
    condition,
    pull(open),
    ['POST', github + '/issues/42/comments', bot, message('Deploying `aaaaaaa`…')],
    [
      'POST',
      zephyr + '/environment',
      { value: true },
      { name: 'pr-42', description: preview.description, isDefault: false, condition: pin },
    ],
    assign,
    environments({ ...preview, applicationVersionId: null }),
    environments(preview),
    pull(open),
    active,
  ]);
});

test('repoints in place and finds the bot on later pages', async () => {
  await exercise('deploy', [
    pull(open),
    comments(Array(100).fill({})),
    comments([bot], 2),
    versions,
    detail,
    environments({ ...preview, applicationVersionId: previous }),
    condition,
    pull(open),
    assign,
    environments(preview),
    pull(open),
    active,
  ]);
});

test('a stale head or mismatched version cannot change an environment', async () => {
  const start = [pull(open), comments([]), versions, detail, environments()];
  await exercise('deploy', [...start, condition, pull({ ...open, head: { ...head, sha: 'moved' } })]);
  await assert.rejects(
    exercise('deploy', [...start, ['GET', condition[1], { value: { id: previous } }]]),
    /different immutable/,
  );
  await assert.rejects(
    exercise('deploy', [
      pull(open),
      comments([]),
      versions,
      ['GET', detail[1], { ...version, dependencyVersion: { commitHash: 'different' } }],
    ]),
    /different commit/,
  );
});

test('unverified assignment never gets a success comment', async () => {
  const old = environments({ ...preview, applicationVersionId: previous });
  await assert.rejects(
    exercise('deploy', [
      pull(open),
      comments([bot]),
      versions,
      detail,
      old,
      condition,
      pull(open),
      assign,
      ...Array(10).fill(old),
    ]),
    /did not assign/,
  );
});

test('cleanup deletes only the owned environment and tolerates repeated close', async () => {
  for (const merged of [false, true]) {
    await exercise('cleanup', [
      pull({ ...closed, merged }),
      comments([bot]),
      environments({ ...preview, name: 'pr-420' }, preview),
      pull(closed),
      ['DELETE', zephyr + '/environment/pr-42', new Response(null, { status: 204 })],
      removed,
    ]);
  }
  await exercise('cleanup', [pull(closed), comments([bot]), environments(), pull(closed), removed]);
});

test('cleanup skips reopened PRs and requires the correct bot marker', async () => {
  await exercise('cleanup', [pull(open)]);
  await exercise('cleanup', [pull(closed), comments([bot]), environments(preview), pull(open)]);
  await exercise('cleanup', [
    pull(closed),
    comments([
      { ...bot, user: { login: 'human' } },
      { ...bot, body: '<!-- zephyr-website-preview:pr-43 -->' },
    ]),
  ]);
});

test('cleanup refuses foreign, protected, locked, default or production environments', async () => {
  for (const change of [
    { description: 'manual' },
    { protected: true },
    { locked: true },
    { isDefault: true },
    { type: 'production' },
  ]) {
    await assert.rejects(
      exercise('cleanup', [pull(closed), comments([bot]), environments({ ...preview, ...change })]),
      /Refusing/,
    );
  }
});

test('missing snapshots and unrelated builds fail without touching a preview', async () => {
  const start = [pull(open), comments([])];
  await assert.rejects(exercise('deploy', [...start], { ZEPHYR_SNAPSHOT: '' }), /did not report a snapshot/);
  const other = ['GET', versions[1], { entities: [{ id: previous, snapshot_id: 'earlier-build' }] }];
  await assert.rejects(exercise('deploy', [...start, ...Array(10).fill(other)]), /No published Zephyr snapshot/);
});

test('deploy refuses collisions and cannot become the first default environment', async () => {
  const start = [pull(open), comments([]), versions, detail];
  await assert.rejects(exercise('deploy', [...start, environments({ ...preview, description: 'manual' })]), /Refusing/);
  await assert.rejects(
    exercise('deploy', [...start, ['GET', zephyr + '/environment', { entities: [] }]]),
    /existing default/,
  );
});

test('an existing assignment needs no Zephyr write and no late comment after close', async () => {
  await exercise('deploy', [
    pull(open),
    comments([bot]),
    versions,
    detail,
    environments(preview),
    environments(preview),
    pull(closed),
  ]);
});
