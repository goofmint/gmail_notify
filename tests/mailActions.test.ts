import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMailAction } from '../src/background/mailActions';
import { fetchFeed } from '../src/providers/gmail';
import type { MailAction } from '../src/shared/messages';

const { recordMailActions } = vi.hoisted(() => ({
  recordMailActions: vi.fn(() => Promise.resolve()),
}));
vi.mock('../src/background/checker', () => ({ recordMailActions }));
vi.mock('../src/providers/gmail', () => ({ fetchFeed: vi.fn() }));

const fetchMock = vi.fn<typeof fetch>();
const gmail = { accountKey: 'gmail:u/2', email: 'g@example.com', ids: ['abc', 'def'] };
const icloud = { accountKey: 'icloud', email: 'i@icloud.com', ids: ['thread-a'] };
const gmailPage = 'https://mail.google.com/mail/u/2/s/';
const gateway = 'https://p01-mccgateway.icloud.com';

function actionPage(): Response {
  const response = new Response("var ID_KEY = 'abc123';");
  Object.defineProperty(response, 'url', { value: gmailPage });
  return response;
}

function request(urlSuffix: string): RequestInit | undefined {
  return fetchMock.mock.calls.find(([url]) => String(url).includes(urlSuffix))?.[1];
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('chrome', { cookies: { get: vi.fn().mockResolvedValue({ value: 'cookie-value' }) } });
  vi.mocked(fetchFeed).mockResolvedValue({
    kind: 'ok',
    feed: { email: gmail.email, unreadCount: 2, items: [] },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('メール操作', () => {
  it.each([
    ['mark-read', 3, 'flag', { method: 'ADD', flags: ['SEEN'] }],
    ['archive', 1, 'move', { moveMethod: 'MOVE', destFolder: 'Archive' }],
  ] as const)('両方のプロバイダで %s を処理し、成功した行を更新する', async (action, code, path, payload) => {
    fetchMock.mockImplementation((input) => {
      const url = String(input);
      if (url === gmailPage) {
        return Promise.resolve(actionPage());
      }
      if (url.startsWith(`${gmailPage}?`)) {
        return Promise.resolve(new Response(")]}'\n30&[null,[[null,null,[]]],2,0]"));
      }
      if (url.includes('/validate')) {
        return Promise.resolve(Response.json({
          dsInfo: { dsid: '123', primaryEmail: icloud.email },
          webservices: { mccgateway: { url: gateway } },
        }));
      }
      return Promise.resolve(Response.json({ partialException: [] }));
    });

    await expect(runMailAction({ type: 'mail-action', action, targets: [gmail, icloud] })).resolves.toEqual({ ok: true });
    expect(fetchFeed).toHaveBeenCalledWith(2);
    const posts = fetchMock.mock.calls.filter(([url]) => String(url).startsWith(`${gmailPage}?`));
    expect(posts).toHaveLength(2);
    for (const [i, [, init]] of posts.entries()) {
      expect(init?.body).toBeInstanceOf(FormData);
      const body = (init?.body as FormData).get('s_jr');
      expect(String(body)).toContain(JSON.stringify([null, code, gmail.ids[i], gmail.ids[i], 'l:all', [], [], []]));
    }
    const icloudRequest = request(`${gateway}/mailws2/v1/thread/${path}?dsid=123`);
    expect(icloudRequest?.method).toBe('POST');
    expect(JSON.parse(String(icloudRequest?.body))).toMatchObject({
      ...payload, threadIds: icloud.ids, sessionHeaders: { folder: 'INBOX' },
    });
    expect(recordMailActions).toHaveBeenCalledExactlyOnceWith([
      { ...gmail, ids: expect.arrayContaining(gmail.ids) },
      icloud,
    ]);
  });

  it('200 で Gmail が操作を拒否した行を一覧から除外しない', async () => {
    fetchMock.mockResolvedValueOnce(actionPage());
    fetchMock.mockImplementation((_url, init) => {
      const body = String((init?.body as FormData).get('s_jr'));
      return Promise.resolve(new Response(body.includes('"def"')
        ? `)]}'\n134&[null,[[null,[null,"Invalid action token",10],null]],2,0]`
        : `)]}'\n30&[null,[[null,null,[]]],2,0]`));
    });
    const action: MailAction = 'mark-read';
    const result = await runMailAction({ type: 'mail-action', action, targets: [gmail] });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('1 件を処理しました') });
    expect(recordMailActions).toHaveBeenCalledExactlyOnceWith([{ ...gmail, ids: ['abc'] }]);
  });

  it.each([
    ['mark-read', '^u'],
    ['archive', '^i'],
  ] as const)('簡易表示に操作キーが無ければ通常版 Gmail で %s を行う', async (action, label) => {
    const target = { ...gmail, ids: ['18f123456789abcd', 'def'] };
    const threadId = 'thread-f:456';
    const messageId = `msg-f:${BigInt('0x18f123456789abcd')}`;
    const webPage = 'https://mail.google.com/mail/u/2/';
    const searchPath = '/sync/u/2/i/bv?';
    const updatePath = '/sync/u/2/i/s?';
    fetchMock.mockImplementation((input) => {
      const url = String(input);
      if (url.includes(searchPath)) {
        // クリックしたメールと同じ会話の別メールも検索結果に含まれる。
        return Promise.resolve(Response.json([null, null, [
          [['件名', '抜粋', 1, threadId, [[messageId], ['msg-f:999']]]],
        ]]));
      }
      if (url.includes(updatePath)) {
        return Promise.resolve(Response.json([null, []]));
      }
      const response = new Response(url === webPage
        ? 'var GLOBALS=[null,null,42]; "gmail.pinto-server_20261230.01_p1"; {"w43KIf":["sdpc","sample","session"]}'
        : '<html><script>location.href = "/mail/u/2/spreauth";</script></html>');
      Object.defineProperty(response, 'url', { value: url });
      return Promise.resolve(response);
    });

    const result = await runMailAction({ type: 'mail-action', action, targets: [target] });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('1 件を処理しました') });
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes(updatePath))).toHaveLength(1);
    expect(request(updatePath)?.headers).toMatchObject({ 'X-Framework-Xsrf-Token': 'sample' });
    expect(JSON.parse(String(request(updatePath)?.body))).toEqual([
      null, [[[4, [threadId, [null, null, null, null, null, null, [null, [label], [messageId]]]]]]],
      [1, expect.any(Number), null, null, [null, 0], null, 1], null, 2,
    ]);
    expect(recordMailActions).toHaveBeenCalledExactlyOnceWith([{ ...target, ids: ['18f123456789abcd'] }]);
  });

  it('Gmail のスロットのアカウントが切り替わったら操作を送らない', async () => {
    vi.mocked(fetchFeed).mockResolvedValue({
      kind: 'ok', feed: { email: 'other@example.com', unreadCount: 0, items: [] },
    });
    const result = await runMailAction({ type: 'mail-action', action: 'archive', targets: [gmail] });
    expect(result.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(recordMailActions).not.toHaveBeenCalled();
  });
});
