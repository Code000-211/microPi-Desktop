import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const INITIAL_HREF = window.location.pathname;

async function loadFreshApi() {
  vi.resetModules();
  return import('./api');
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

beforeEach(() => {
  delete window.__UPI_DAEMON__;
  localStorage.clear();
  window.history.replaceState({}, '', '/');
  vi.restoreAllMocks();
});

afterEach(() => {
  delete window.__UPI_DAEMON__;
  localStorage.clear();
  window.history.replaceState({}, '', INITIAL_HREF);
  vi.restoreAllMocks();
});

describe('initialConnection', () => {
  it('prefers window.__UPI_DAEMON__ over URL params and localStorage and strips trailing slash', async () => {
    localStorage.setItem('upi_daemon_token', 'stored-tok');
    localStorage.setItem('upi_daemon_base', 'http://127.0.0.1:1111');
    window.history.replaceState({}, '', '/?token=url-tok&base=http://127.0.0.1:2222');
    window.__UPI_DAEMON__ = {
      baseUrl: 'http://127.0.0.1:7777/',
      token: 'injected-tok',
      hostLabel: 'Desktop',
    };

    const mod = await loadFreshApi();
    expect(mod.getConnection()).toEqual({
      baseUrl: 'http://127.0.0.1:7777',
      token: 'injected-tok',
      hostLabel: 'Desktop',
    });
    expect(mod.getLocalConnection()).toEqual(mod.getConnection());
    expect(mod.getLocalConnection()).not.toBe(mod.getConnection());
  });

  it('defaults hostLabel to Local when window.__UPI_DAEMON__.hostLabel is omitted', async () => {
    window.__UPI_DAEMON__ = {
      baseUrl: 'http://127.0.0.1:7777',
      token: 'injected-tok',
    };

    const mod = await loadFreshApi();
    expect(mod.getConnection().hostLabel).toBe('Local');
  });

  it('reads ?token from URL, persists it, clears stale base, and scrubs token while keeping other params', async () => {
    localStorage.setItem('upi_daemon_base', 'http://127.0.0.1:9999');
    window.history.replaceState({}, '', '/?token=abc123&other=1');

    const mod = await loadFreshApi();
    expect(mod.getConnection()).toEqual({
      baseUrl: '',
      token: 'abc123',
      hostLabel: 'Local',
    });
    expect(localStorage.getItem('upi_daemon_token')).toBe('abc123');
    expect(localStorage.getItem('upi_daemon_base')).toBeNull();
    expect(window.location.search).toBe('?other=1');
  });

  it('scrubs ?token cleanly with no stray question mark when it is the only param', async () => {
    window.history.replaceState({}, '', '/?token=onlytok');

    const mod = await loadFreshApi();
    expect(mod.getConnection().token).toBe('onlytok');
    expect(window.location.search).toBe('');
  });

  it('reads ?token and ?base together, normalizes trailing slash, and preserves base in URL', async () => {
    window.history.replaceState({}, '', '/?token=tok1&base=http%3A%2F%2F127.0.0.1%3A8080%2F');

    const mod = await loadFreshApi();
    expect(mod.getConnection()).toEqual({
      baseUrl: 'http://127.0.0.1:8080',
      token: 'tok1',
      hostLabel: 'Local',
    });
    expect(localStorage.getItem('upi_daemon_token')).toBe('tok1');
    expect(localStorage.getItem('upi_daemon_base')).toBe('http://127.0.0.1:8080');
    expect(window.location.search).toContain('base=');
    expect(window.location.search).not.toContain('token=');
  });

  it('uses ?base alone with localStorage fallback for token', async () => {
    localStorage.setItem('upi_daemon_token', 'saved-tok');
    window.history.replaceState({}, '', '/?base=http%3A%2F%2F127.0.0.1%3A9090%2F');

    const mod = await loadFreshApi();
    expect(mod.getConnection()).toEqual({
      baseUrl: 'http://127.0.0.1:9090',
      token: 'saved-tok',
      hostLabel: 'Local',
    });
    expect(localStorage.getItem('upi_daemon_base')).toBe('http://127.0.0.1:9090');
  });

  it('falls back to localStorage when neither __UPI_DAEMON__ nor URL params are set', async () => {
    localStorage.setItem('upi_daemon_base', 'http://localhost:4123/');
    localStorage.setItem('upi_daemon_token', 'saved-tok');

    const mod = await loadFreshApi();
    expect(mod.getConnection()).toEqual({
      baseUrl: 'http://localhost:4123',
      token: 'saved-tok',
      hostLabel: 'Local',
    });
  });

  it('returns empty baseUrl/token and Local hostLabel in a clean environment', async () => {
    const mod = await loadFreshApi();
    expect(mod.getConnection()).toEqual({
      baseUrl: '',
      token: '',
      hostLabel: 'Local',
    });
  });

  it('handles missing or non-functional localStorage gracefully on import and setConnection', async () => {
    const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        return {} as Storage;
      },
    });
    try {
      const mod = await loadFreshApi();
      expect(mod.getConnection()).toEqual({ baseUrl: '', token: '', hostLabel: 'Local' });
      expect(() => mod.setConnection({ baseUrl: 'http://127.0.0.1:7000', token: 't1' })).not.toThrow();
      expect(() => mod.setConnection({ baseUrl: '' })).not.toThrow();
    } finally {
      if (origDesc) {
        Object.defineProperty(globalThis, 'localStorage', origDesc);
      }
    }
  });
});

describe('setConnection, getConnection, and getLocalConnection', () => {
  it('updates both connections and localStorage when hostLabel is Local', async () => {
    const mod = await loadFreshApi();
    const updated = mod.setConnection({
      baseUrl: 'http://127.0.0.1:4177/',
      token: 'local-tok',
    });

    expect(updated).toEqual({
      baseUrl: 'http://127.0.0.1:4177',
      token: 'local-tok',
      hostLabel: 'Local',
    });
    expect(mod.getConnection()).toEqual(updated);
    expect(mod.getLocalConnection()).toEqual(updated);
    expect(localStorage.getItem('upi_daemon_token')).toBe('local-tok');
    expect(localStorage.getItem('upi_daemon_base')).toBe('http://127.0.0.1:4177');
  });

  it('removes upi_daemon_base from localStorage when clearing baseUrl on Local', async () => {
    const mod = await loadFreshApi();
    mod.setConnection({ baseUrl: 'http://127.0.0.1:4177', token: 'local-tok' });
    expect(localStorage.getItem('upi_daemon_base')).toBe('http://127.0.0.1:4177');

    mod.setConnection({ baseUrl: '' });
    expect(mod.getConnection().baseUrl).toBe('');
    expect(localStorage.getItem('upi_daemon_base')).toBeNull();
  });

  it('switches to a remote SSH host without altering localConn or localStorage', async () => {
    const mod = await loadFreshApi();
    mod.setConnection({ baseUrl: 'http://127.0.0.1:7000', token: 'local-tok' });

    mod.setConnection({
      baseUrl: 'http://127.0.0.1:50001/',
      token: 'remote-tok',
      hostLabel: 'prod-box',
    });

    expect(mod.getConnection()).toEqual({
      baseUrl: 'http://127.0.0.1:50001',
      token: 'remote-tok',
      hostLabel: 'prod-box',
    });
    expect(mod.getLocalConnection()).toEqual({
      baseUrl: 'http://127.0.0.1:7000',
      token: 'local-tok',
      hostLabel: 'Local',
    });
    expect(localStorage.getItem('upi_daemon_base')).toBe('http://127.0.0.1:7000');
    expect(localStorage.getItem('upi_daemon_token')).toBe('local-tok');
  });

  it('preserves omitted fields on partial updates', async () => {
    const mod = await loadFreshApi();
    mod.setConnection({ baseUrl: 'http://127.0.0.1:7000', token: 'old-tok' });
    mod.setConnection({ token: 'new-tok' });

    expect(mod.getConnection()).toEqual({
      baseUrl: 'http://127.0.0.1:7000',
      token: 'new-tok',
      hostLabel: 'Local',
    });
  });
});

describe('wsUrl', () => {
  it('builds ws:// URL from http baseUrl and appends token', async () => {
    const mod = await loadFreshApi();
    mod.setConnection({ baseUrl: 'http://127.0.0.1:7777', token: 'secret' });
    expect(mod.wsUrl('/ws/sessions/s1')).toBe('ws://127.0.0.1:7777/ws/sessions/s1?token=secret');
  });

  it('builds wss:// URL from https baseUrl and preserves extra query params', async () => {
    const mod = await loadFreshApi();
    mod.setConnection({ baseUrl: 'https://daemon.example.com:8443', token: 'secret' });
    expect(mod.wsUrl('/ws/sessions/s1', { snapshot: '0' })).toBe(
      'wss://daemon.example.com:8443/ws/sessions/s1?snapshot=0&token=secret',
    );
  });

  it('falls back to window.location when baseUrl is empty', async () => {
    const mod = await loadFreshApi();
    mod.setConnection({ baseUrl: '', token: 'secret' });
    const expectedProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    expect(mod.wsUrl('/ws/term')).toBe(`${expectedProto}//${window.location.host}/ws/term?token=secret`);
  });

  it('omits token when empty and formats custom or empty params', async () => {
    const mod = await loadFreshApi();
    mod.setConnection({ baseUrl: 'http://127.0.0.1:7777', token: '' });
    expect(mod.wsUrl('/ws/term', { cols: '80', rows: '24' })).toBe(
      'ws://127.0.0.1:7777/ws/term?cols=80&rows=24',
    );
    expect(mod.wsUrl('/ws/term')).toBe('ws://127.0.0.1:7777/ws/term?');
  });
});

describe('ApiError and request mechanics', () => {
  it('constructs ApiError with status and message', async () => {
    const { ApiError } = await loadFreshApi();
    const err = new ApiError(404, 'not found');
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(404);
    expect(err.message).toBe('not found');
  });

  it('sends Authorization header when token is set and omits it when empty', async () => {
    const mod = await loadFreshApi();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(() => Promise.resolve(jsonResponse({ ok: true })));

    mod.setConnection({ baseUrl: 'http://127.0.0.1:7777', token: 'tok-123' });
    await mod.api.health();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const firstCall = fetchMock.mock.calls[0];
    expect(firstCall).toBeDefined();
    expect(firstCall?.[0]).toBe('http://127.0.0.1:7777/api/health');
    expect((firstCall?.[1]?.headers as Record<string, string>)['Authorization']).toBe('Bearer tok-123');

    fetchMock.mockClear();
    mod.setConnection({ token: '' });
    await mod.api.health();
    const secondCall = fetchMock.mock.calls[0];
    expect((secondCall?.[1]?.headers as Record<string, string>)['Authorization']).toBeUndefined();
  });

  it('sets Content-Type and JSON body only when request has a body', async () => {
    const mod = await loadFreshApi();
    mod.setConnection({ baseUrl: 'http://127.0.0.1:7777', token: 'tok' });
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ accepted: true }));

    await mod.api.health();
    const getInit = fetchMock.mock.calls[0]?.[1];
    expect((getInit?.headers as Record<string, string>)['Content-Type']).toBeUndefined();
    expect(getInit?.body).toBeUndefined();

    await mod.api.sendPrompt('s1', 'hello');
    const postInit = fetchMock.mock.calls[1]?.[1];
    expect((postInit?.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(postInit?.body).toBe('{"prompt":"hello"}');
  });

  it('rejects with ApiError using JSON error, plain text error, or HTTP status fallback', async () => {
    const mod = await loadFreshApi();
    mod.setConnection({ baseUrl: 'http://127.0.0.1:7777', token: 'tok' });

    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ error: 'invalid path' }, 400))
      .mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(jsonResponse({ detail: 'missing' }, 422));

    await expect(mod.api.health()).rejects.toMatchObject({
      status: 400,
      message: 'invalid path',
    });
    await expect(mod.api.health()).rejects.toMatchObject({
      status: 502,
      message: 'bad gateway',
    });
    await expect(mod.api.health()).rejects.toMatchObject({
      status: 500,
      message: 'HTTP 500',
    });
    await expect(mod.api.health()).rejects.toMatchObject({
      status: 422,
      message: 'HTTP 422',
    });
  });

  it('resolves 204 No Content without throwing a JSON parse error', async () => {
    const mod = await loadFreshApi();
    mod.setConnection({ baseUrl: 'http://127.0.0.1:7777', token: 'tok' });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 204 }));

    await expect(mod.api.abortSession('s1')).resolves.toEqual({});
  });
});

describe('api methods and localConn routing', () => {
  it('routes SSH and notify calls to localConn even when active connection is remote', async () => {
    const mod = await loadFreshApi();
    mod.setConnection({ baseUrl: 'http://127.0.0.1:7000', token: 'local-tok' });
    mod.setConnection({
      baseUrl: 'http://127.0.0.1:9000',
      token: 'remote-tok',
      hostLabel: 'ssh-dev',
    });

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(jsonResponse({ ok: true })));

    await mod.api.health();
    await mod.api.sshHosts();
    await mod.api.notify('Title', 'Body');
    await mod.api.connectSSH('devbox');
    await mod.api.disconnectSSH();

    expect(fetchMock).toHaveBeenCalledTimes(5);

    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://127.0.0.1:9000/api/health');
    expect((fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer remote-tok',
    );

    expect(fetchMock.mock.calls[1]?.[0]).toBe('http://127.0.0.1:7000/api/ssh/hosts');
    expect((fetchMock.mock.calls[1]?.[1]?.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer local-tok',
    );

    expect(fetchMock.mock.calls[2]?.[0]).toBe('http://127.0.0.1:7000/api/notify');
    expect(fetchMock.mock.calls[2]?.[1]?.method).toBe('POST');
    expect(fetchMock.mock.calls[2]?.[1]?.body).toBe('{"title":"Title","body":"Body"}');
    expect((fetchMock.mock.calls[2]?.[1]?.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer local-tok',
    );

    expect(fetchMock.mock.calls[3]?.[0]).toBe('http://127.0.0.1:7000/api/ssh/connect');
    expect(fetchMock.mock.calls[3]?.[1]?.body).toBe('{"alias":"devbox"}');
    expect((fetchMock.mock.calls[3]?.[1]?.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer local-tok',
    );

    expect(fetchMock.mock.calls[4]?.[0]).toBe('http://127.0.0.1:7000/api/ssh/disconnect');
    expect(fetchMock.mock.calls[4]?.[1]?.method).toBe('POST');
    expect((fetchMock.mock.calls[4]?.[1]?.headers as Record<string, string>)['Authorization']).toBe(
      'Bearer local-tok',
    );
  });

  it('encodes URL path segments, query parameters, and optional request fields accurately', async () => {
    const mod = await loadFreshApi();
    mod.setConnection({ baseUrl: 'http://127.0.0.1:7777', token: 'tok' });
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(jsonResponse({})));

    await mod.api.updateWorkspace('ws/1 2', { pinned: true });
    await mod.api.readFile('ws1', 'src/a.ts', '/tmp/wt', true);
    await mod.api.removeWorktree('ws1', '/tmp/wt');
    await mod.api.createSession('/repo', { provider: 'anthropic' });
    await mod.api.searchPackages('git', 'all');
    await mod.api.searchPackages('git', 'extension');
    await mod.api.getSettings('project', '/repo');

    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://127.0.0.1:7777/api/workspaces/ws%2F1%202');
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('PATCH');
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe('{"pinned":true}');

    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'http://127.0.0.1:7777/api/workspaces/ws1/file?path=src%2Fa.ts&worktree=%2Ftmp%2Fwt&highlight=1',
    );

    expect(fetchMock.mock.calls[2]?.[0]).toBe('http://127.0.0.1:7777/api/workspaces/ws1/worktrees');
    expect(fetchMock.mock.calls[2]?.[1]?.method).toBe('DELETE');
    expect(fetchMock.mock.calls[2]?.[1]?.body).toBe('{"path":"/tmp/wt","force":false}');

    expect(fetchMock.mock.calls[3]?.[0]).toBe('http://127.0.0.1:7777/api/sessions');
    expect(fetchMock.mock.calls[3]?.[1]?.body).toBe('{"cwd":"/repo","provider":"anthropic"}');

    expect(fetchMock.mock.calls[4]?.[0]).toBe('http://127.0.0.1:7777/api/packages/search?q=git');
    expect(fetchMock.mock.calls[5]?.[0]).toBe(
      'http://127.0.0.1:7777/api/packages/search?q=git&kind=extension',
    );
    expect(fetchMock.mock.calls[6]?.[0]).toBe(
      'http://127.0.0.1:7777/api/settings?scope=project&cwd=%2Frepo',
    );
  });
});

describe('normPath', () => {
  it('strips trailing slashes, trims whitespace, and preserves root slash', async () => {
    const { normPath } = await loadFreshApi();
    expect(normPath(undefined)).toBe('');
    expect(normPath('')).toBe('');
    expect(normPath('   ')).toBe('');
    expect(normPath('/')).toBe('/');
    expect(normPath('///')).toBe('/');
    expect(normPath('/tmp/wt/')).toBe('/tmp/wt');
    expect(normPath('  /tmp/wt///  ')).toBe('/tmp/wt');
    expect(normPath('rel/path/')).toBe('rel/path');
  });
});

describe('worktree and fork API helpers', () => {
  it('preserves structured ApiError data fields like code, dirtyCount, and conflicts', async () => {
    const mod = await loadFreshApi();
    mod.setConnection({ baseUrl: 'http://127.0.0.1:7777', token: 'tok' });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(
        { error: 'worktree has uncommitted changes', code: 'worktree_dirty', dirtyCount: 3 },
        409,
      ),
    );

    try {
      await mod.api.removeWorktree('ws1', '/tmp/wt');
      expect.unreachable('expected ApiError');
    } catch (err) {
      expect(err).toBeInstanceOf(mod.ApiError);
      if (err instanceof mod.ApiError) {
        expect(err.status).toBe(409);
        expect(err.data?.code).toBe('worktree_dirty');
        expect(err.data?.dirtyCount).toBe(3);
      }
    }
  });

  it('supports refresh flag on listWorkspaces', async () => {
    const mod = await loadFreshApi();
    mod.setConnection({ baseUrl: 'http://127.0.0.1:7777', token: 'tok' });
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(jsonResponse({ workspaces: [], worktrees: [], worktreeTombstones: [] })));

    await mod.api.listWorkspaces();
    await mod.api.listWorkspaces(true);

    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://127.0.0.1:7777/api/workspaces');
    expect(fetchMock.mock.calls[1]?.[0]).toBe('http://127.0.0.1:7777/api/workspaces?refresh=1');
  });

  it('supports opts object and boolean force on removeWorktree', async () => {
    const mod = await loadFreshApi();
    mod.setConnection({ baseUrl: 'http://127.0.0.1:7777', token: 'tok' });
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(jsonResponse({ removed: true })));

    await mod.api.removeWorktree('ws1', '/tmp/wt', true);
    await mod.api.removeWorktree('ws1', '/tmp/wt', { force: true, deleteBranch: true });
    await mod.api.removeWorktree('ws1', '/tmp/wt', { deleteBranch: false });

    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe('{"path":"/tmp/wt","force":true}');
    expect(fetchMock.mock.calls[1]?.[1]?.body).toBe('{"path":"/tmp/wt","force":true,"deleteBranch":true}');
    expect(fetchMock.mock.calls[2]?.[1]?.body).toBe('{"path":"/tmp/wt","force":false}');
  });

  it('passes deleteBranch and forceDelete in gitMerge and calls forkSession endpoint', async () => {
    const mod = await loadFreshApi();
    mod.setConnection({ baseUrl: 'http://127.0.0.1:7777', token: 'tok' });
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(jsonResponse({})));

    await mod.api.gitMerge('ws 1', {
      worktreePath: '/tmp/wt',
      deleteWorktree: true,
      deleteBranch: true,
      forceDelete: true,
    });
    await mod.api.forkSession('sess/1', {
      createWorktree: { workspaceId: 'ws1', branch: 'wt/feat', baseBranch: 'main' },
      uncommittedMode: 'copy',
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://127.0.0.1:7777/api/workspaces/ws%201/git/merge');
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('POST');
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe(
      '{"worktreePath":"/tmp/wt","deleteWorktree":true,"deleteBranch":true,"forceDelete":true}',
    );

    expect(fetchMock.mock.calls[1]?.[0]).toBe('http://127.0.0.1:7777/api/sessions/sess%2F1/fork');
    expect(fetchMock.mock.calls[1]?.[1]?.method).toBe('POST');
    expect(fetchMock.mock.calls[1]?.[1]?.body).toBe(
      '{"createWorktree":{"workspaceId":"ws1","branch":"wt/feat","baseBranch":"main"},"uncommittedMode":"copy"}',
    );
  });
});
