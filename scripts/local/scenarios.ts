import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { article, body, reply, signingSecret, title } from './fakes.ts';
import { mcpHost, type Runtime } from './runtime.ts';

async function tool(rt: Runtime, name: string, args: Record<string, unknown> = {}) {
  const response = await rt.mf.dispatchFetch(`https://${mcpHost}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      host: mcpHost,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const json =
    text
      .split('\n')
      .find((line) => line.startsWith('data: '))
      ?.slice(6) ?? text;
  const result = (JSON.parse(json) as { result?: { structuredContent?: Record<string, unknown> } }).result;
  assert(result?.structuredContent, json);
  return result.structuredContent;
}

export async function seed(rt: Runtime) {
  const loaded = await tool(rt, 'load_content', { url: article });
  assert.equal(loaded.title, title);
  return tool(rt, 'save_loaded', { loaded_ref: loaded.loaded_ref, body_language: 'ja' });
}

async function list(rt: Runtime) {
  const response = await rt.mf.dispatchFetch('http://127.0.0.1/clips');
  assert.equal(response.status, 200, 'Web → Core RPC');
  return response.text();
}

async function mcp(rt: Runtime) {
  assert.match(await list(rt), /まだクリップはない/);
  rt.fakes.failWrites = true;
  assert.equal((await seed(rt)).saved, false);
  assert.match(await list(rt), /まだクリップはない/);
  rt.fakes.failWrites = false;
  assert.equal((await seed(rt)).saved, true);
  assert((await list(rt)).includes(title));
  const clips = await tool(rt, 'list_clips');
  assert.equal(clips.matched, 1);
  const clip = (clips.found as { clip_ref: string }[])[0];
  assert(clip?.clip_ref);
  const args = { clip_ref: clip.clip_ref };
  assert(String((await tool(rt, 'read_clip', args)).body).includes(body));
  assert.equal((await tool(rt, 'delete_clip', args)).deleted, true);
  assert.match(await list(rt), /まだクリップはない/);
  assert.equal(rt.fakes.files.size, 0);
}

async function digest(rt: Runtime) {
  assert.equal((await seed(rt)).saved, true);
  await rt.bot.scheduled({ cron: rt.cron });
  const posts = rt.fakes.posts;
  assert.equal(posts.length, 1, 'scheduled → Slack');
  assert.equal(posts[0]?.get('text'), '片付いていないクリップが1件');
  assert(posts[0]?.get('blocks')?.includes(title));
  assert(await rt.db.prepare('SELECT last_shown_at FROM clips').first('last_shown_at'));
}

async function clip(rt: Runtime) {
  const ts = String(Math.floor(Date.now() / 1000));
  const event = JSON.stringify({
    type: 'event_callback',
    team_id: 'T_LOCAL',
    event_id: 'Ev1',
    event: {
      type: 'message',
      channel_type: 'im',
      user: 'U_LOCAL',
      channel: 'D_LOCAL',
      ts: `${ts}.000001`,
      text: article,
    },
  });
  const signature = createHmac('sha256', signingSecret).update(`v0:${ts}:${event}`).digest('hex');
  // 同一イベントを再配送しても保存・モデル呼び出しは1度で、保存済みの返答だけ再投稿する。
  let firstSha: string | undefined;
  for (const count of [1, 2]) {
    const response = await rt.bot.fetch('https://bot.example.com/slack/events', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-slack-request-timestamp': ts,
        'x-slack-signature': `v0=${signature}`,
      },
      body: event,
    });
    assert.equal(response.status, 200);
    const deadline = Date.now() + 10_000;
    while (rt.fakes.posts.length < count && Date.now() < deadline) await sleep(50);
    assert.deepEqual(rt.fakes.blocked, []);
    assert.equal(rt.fakes.posts.length, count, 'Slack → Queue → Slack');
    assert.equal(rt.fakes.posts.at(-1)?.get('text'), reply);
    assert.equal(rt.fakes.generations, 1);
    assert.equal(rt.fakes.files.size, 1);
    const sha = rt.fakes.files.values().next().value?.sha;
    assert(sha);
    if (count === 1) firstSha = sha;
    else assert.equal(sha, firstSha, '再配送で保存済みファイルが上書きされた');
    assert((await list(rt)).includes(title));
  }
}

export const scenarios = { clip, digest, mcp };
