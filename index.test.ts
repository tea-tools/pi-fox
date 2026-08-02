import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
// Must be the SAME typebox the shipped index.ts imports — validating against the
// legacy @sinclair/typebox 0.34 tested a library this package no longer ships.
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import browserWebExtension, { attachPageCapture, filterConsoleLogs, filterNetworkRequests, isBlockedIp, validateFetchUrlScheme, customProviderCodeAllowed, uploadPathAllowed, selectValue } from './index';
import { resolve as resolvePath } from 'node:path';

describe('CaptureState', () => {
  it('initializes with empty buffers and null dialog', () => {
    const state = {
      consoleLogs: [] as Array<{ type: string; text: string; timestamp: number }>,
      networkRequests: [] as Array<{ method: string; url: string; status: number | null; timestamp: number }>,
      pendingNetworkQueue: [] as Array<{ req: unknown; entry: unknown }>,
      pendingDialog: null as null | { action: 'accept' | 'dismiss'; promptText?: string },
      maxEntries: 500,
    };
    expect(state.consoleLogs).toHaveLength(0);
    expect(state.networkRequests).toHaveLength(0);
    expect(state.pendingDialog).toBeNull();
    expect(state.maxEntries).toBe(500);
  });
});

function makeMockPage() {
  const emitter = new EventEmitter();
  return {
    on: (event: string, handler: (...args: any[]) => void) => emitter.on(event, handler),
    emit: (event: string, ...args: any[]) => emitter.emit(event, ...args),
  };
}

describe('attachPageCapture', () => {
  it('caps consoleLogs at maxEntries using ring buffer', () => {
    const state: any = { consoleLogs: [], networkRequests: [], pendingNetworkQueue: [], pendingDialog: null, maxEntries: 3 };
    const page = makeMockPage() as any;
    attachPageCapture(page, state);

    for (let i = 0; i < 4; i++) {
      page.emit('console', { type: () => 'log', text: () => `msg${i}` });
    }

    expect(state.consoleLogs).toHaveLength(3);
    expect(state.consoleLogs[0].text).toBe('msg1');
    expect(state.consoleLogs[2].text).toBe('msg3');
  });

  it('caps networkRequests at maxEntries and evicts pending queue entry by identity', () => {
    const state: any = { consoleLogs: [], networkRequests: [], pendingNetworkQueue: [], pendingDialog: null, maxEntries: 3 };
    const page = makeMockPage() as any;
    attachPageCapture(page, state);

    const req1 = { method: () => 'GET', url: () => 'https://a.com/1' };
    const req2 = { method: () => 'GET', url: () => 'https://a.com/2' };
    const req3 = { method: () => 'GET', url: () => 'https://a.com/3' };
    const req4 = { method: () => 'GET', url: () => 'https://a.com/4' };

    page.emit('request', req1);
    page.emit('request', req2);
    page.emit('request', req3);
    page.emit('request', req4); // evicts req1 entry

    expect(state.networkRequests).toHaveLength(3);
    expect(state.networkRequests[0].url).toBe('https://a.com/2');

    // evicted entry must be removed from pendingNetworkQueue
    const pendingUrls = state.pendingNetworkQueue.map((item: any) => item.entry.url);
    expect(pendingUrls).not.toContain('https://a.com/1');

    // a late response for evicted req1 must not mutate networkRequests
    page.emit('response', { status: () => 999, request: () => req1 });
    expect(state.networkRequests.find((e: any) => e.url === 'https://a.com/1')).toBeUndefined();
  });

  it('caps networkRequests correctly when evicted entry was already resolved', () => {
    const state: any = { consoleLogs: [], networkRequests: [], pendingNetworkQueue: [], pendingDialog: null, maxEntries: 2 };
    const page = makeMockPage() as any;
    attachPageCapture(page, state);

    const req1 = { method: () => 'GET', url: () => 'https://a.com/1' };
    const req2 = { method: () => 'GET', url: () => 'https://a.com/2' };
    const req3 = { method: () => 'GET', url: () => 'https://a.com/3' };

    page.emit('request', req1);
    page.emit('response', { status: () => 200, request: () => req1 }); // req1 resolved before eviction
    page.emit('request', req2);
    page.emit('request', req3); // evicts req1 entry (already resolved — not in pendingNetworkQueue)

    expect(state.networkRequests).toHaveLength(2);
    expect(state.networkRequests[0].url).toBe('https://a.com/2');
    // pendingNetworkQueue should only contain req2 and req3 (req1 was removed on response)
    const pendingUrls = state.pendingNetworkQueue.map((item: any) => item.entry.url);
    expect(pendingUrls).not.toContain('https://a.com/1');
  });

  it('matches response to request by object identity, not URL', () => {
    const state: any = { consoleLogs: [], networkRequests: [], pendingNetworkQueue: [], pendingDialog: null, maxEntries: 100 };
    const page = makeMockPage() as any;
    attachPageCapture(page, state);

    const req1 = { method: () => 'GET', url: () => 'https://example.com/api' };
    const req2 = { method: () => 'GET', url: () => 'https://example.com/api' };

    page.emit('request', req1);
    page.emit('request', req2);
    page.emit('response', { status: () => 200, request: () => req2 });

    expect(state.networkRequests[0].status).toBeNull();
    expect(state.networkRequests[1].status).toBe(200);
  });

  it('auto-dismisses dialog when pendingDialog is null', async () => {
    const state: any = { consoleLogs: [], networkRequests: [], pendingNetworkQueue: [], pendingDialog: null, maxEntries: 100 };
    const page = makeMockPage() as any;
    attachPageCapture(page, state);

    const dismissed = { called: false };
    const dialog = { dismiss: async () => { dismissed.called = true; }, accept: async () => {} };

    page.emit('dialog', dialog);
    await new Promise(r => setTimeout(r, 10));

    expect(dismissed.called).toBe(true);
  });

  it('accepts dialog when pendingDialog is armed with accept', async () => {
    const state: any = { consoleLogs: [], networkRequests: [], pendingNetworkQueue: [], pendingDialog: { action: 'accept', promptText: 'yes' }, maxEntries: 100 };
    const page = makeMockPage() as any;
    attachPageCapture(page, state);

    let acceptedWith: string | undefined;
    const dialog = { dismiss: async () => {}, accept: async (text?: string) => { acceptedWith = text; } };

    page.emit('dialog', dialog);
    await new Promise(r => setTimeout(r, 10));

    expect(acceptedWith).toBe('yes');
    expect(state.pendingDialog).toBeNull();
  });

  it('dismisses dialog when pendingDialog is armed with dismiss', async () => {
    const state: any = { consoleLogs: [], networkRequests: [], pendingNetworkQueue: [], pendingDialog: { action: 'dismiss' }, maxEntries: 100 };
    const page = makeMockPage() as any;
    attachPageCapture(page, state);

    const dismissed = { called: false };
    const dialog = { dismiss: async () => { dismissed.called = true; }, accept: async () => {} };

    page.emit('dialog', dialog);
    await new Promise(r => setTimeout(r, 10));

    expect(dismissed.called).toBe(true);
    expect(state.pendingDialog).toBeNull();
  });
});

describe('filterConsoleLogs', () => {
  const logs = [
    { type: 'log', text: 'hello', timestamp: 1 },
    { type: 'error', text: 'boom', timestamp: 2 },
    { type: 'warning', text: 'careful', timestamp: 3 },
    { type: 'log', text: 'world', timestamp: 4 },
  ];

  it('returns all when type is "all"', () => {
    expect(filterConsoleLogs(logs, 'all', 50)).toHaveLength(4);
  });

  it('filters by type', () => {
    const result = filterConsoleLogs(logs, 'error', 50);
    expect(result).toHaveLength(1);
    expect(result[0].text).toBe('boom');
  });

  it('respects limit by taking the most recent', () => {
    const result = filterConsoleLogs(logs, 'all', 2);
    expect(result).toHaveLength(2);
    expect(result[0].text).toBe('careful');
    expect(result[1].text).toBe('world');
  });
});

describe('filterNetworkRequests', () => {
  const requests = [
    { method: 'GET', url: 'https://api.example.com/users', status: 200, timestamp: 1 },
    { method: 'POST', url: 'https://api.example.com/login', status: 401, timestamp: 2 },
    { method: 'GET', url: 'https://cdn.example.com/style.css', status: 200, timestamp: 3 },
    { method: 'GET', url: 'https://api.example.com/data', status: null, timestamp: 4 },
  ];

  it('returns all when no filters applied', () => {
    expect(filterNetworkRequests(requests)).toHaveLength(4);
  });

  it('filters by urlContains', () => {
    expect(filterNetworkRequests(requests, 'api.example.com')).toHaveLength(3);
  });

  it('filters by method case-insensitively', () => {
    const result = filterNetworkRequests(requests, undefined, 'post');
    expect(result).toHaveLength(1);
    expect(result[0].url).toContain('login');
  });

  it('combines urlContains and method filters', () => {
    expect(filterNetworkRequests(requests, 'api.example.com', 'GET')).toHaveLength(2);
  });
});

// browser_dialog.execute() sets captureState.pendingDialog — tested here by simulating that
// assignment and verifying the listener handles it. execute() lives inside the registerTool
// closure and cannot be imported directly; these tests verify the arm-then-handle contract.
describe('browser_dialog arming', () => {
  it('armed accept handler is consumed by dialog listener', async () => {
    const state: any = { consoleLogs: [], networkRequests: [], pendingNetworkQueue: [], pendingDialog: { action: 'accept', promptText: 'input' }, maxEntries: 100 };
    const page = makeMockPage() as any;
    attachPageCapture(page, state);

    let accepted: string | undefined;
    page.emit('dialog', { accept: async (t?: string) => { accepted = t; }, dismiss: async () => {} });
    await new Promise(r => setTimeout(r, 10));

    expect(accepted).toBe('input');
    expect(state.pendingDialog).toBeNull();
  });

  it('armed dismiss handler is consumed by dialog listener', async () => {
    const state: any = { consoleLogs: [], networkRequests: [], pendingNetworkQueue: [], pendingDialog: { action: 'dismiss' }, maxEntries: 100 };
    const page = makeMockPage() as any;
    attachPageCapture(page, state);

    let dismissed = false;
    page.emit('dialog', { accept: async () => {}, dismiss: async () => { dismissed = true; } });
    await new Promise(r => setTimeout(r, 10));

    expect(dismissed).toBe(true);
    expect(state.pendingDialog).toBeNull();
  });
});

describe('pi SDK v0.79.7 compatibility', () => {
  const source = readFileSync(join(__dirname, 'index.ts'), 'utf8');

  it('uses StringEnum instead of Type.Union/Type.Literal for string enum schemas', () => {
    expect(source).toContain('StringEnum');
    expect(source).not.toMatch(/Type\.(Union|Literal)/);
  });

  it('throws tool errors instead of returning isError from execute results', () => {
    expect(source).not.toMatch(/isError:\s*true/);
  });
});

// ── Shipped tool contract ───────────────────────────────────────────────────
// Every assertion below runs against the schema the extension ACTUALLY registers,
// not a local copy of it. This matters because 14 of the 27 tools declare their
// parameters inline at the pi.registerTool site — there is no const to import for
// those, so an export-based approach would cover 13 tools and miss every one of
// the five exercised here.
//
// The copies this replaced had already drifted: the old local KeyParams was
// { key, count } while browser_key has shipped { key, count, modifiers } all
// along. A copy cannot detect its own drift.

/** Names the extension is expected to register. Asserted as a set, so an added or
 *  removed tool fails here rather than silently changing the public surface. */
const EXPECTED_TOOLS = [
  'browser_navigate', 'browser_click', 'browser_type', 'browser_snapshot',
  'browser_screenshot', 'browser_evaluate', 'browser_wait', 'browser_tab_list',
  'browser_tab_new', 'browser_tab_close', 'browser_tab_select', 'browser_back',
  'browser_forward', 'browser_reload', 'browser_close', 'browser_key',
  'browser_upload_file', 'browser_drag', 'browser_hover', 'browser_scroll',
  'browser_console', 'browser_network', 'browser_dialog',
  'web_search', 'code_search', 'fetch_content', 'get_search_content',
];

function captureTools(): Array<{ name: string; parameters: unknown }> {
  const tools: Array<{ name: string; parameters: unknown }> = [];
  const pi = {
    registerTool: (t: { name: string; parameters: unknown }) => { tools.push(t); },
    registerCommand: () => {},
    on: () => {},
  };
  browserWebExtension(pi as never);
  return tools;
}

const TOOLS = captureTools();

function schemaOf(name: string): never {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`tool not registered: ${name}`);
  return tool.parameters as never;
}

describe('shipped tool registry', () => {
  it('registers the expected tool set', () => {
    expect([...TOOLS.map((t) => t.name)].sort()).toEqual([...EXPECTED_TOOLS].sort());
  });

  it('registers each tool exactly once', () => {
    const names = TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('gives every registered tool a parameters schema', () => {
    for (const t of TOOLS) expect(t.parameters, `${t.name} has no parameters`).toBeDefined();
  });
});

// browser_navigate carries a NAMED schema const (NavigateParams). Together with
// browser_scroll below — whose schema is inline — these two cover both declaration
// styles, so the mutation control cannot pass by only reaching one of them.
describe('browser_navigate params (named-const schema)', () => {
  it('accepts a string url', () => { expect(Value.Check(schemaOf('browser_navigate'), { url: 'https://example.com' })).toBe(true); });
  it('rejects a numeric url', () => { expect(Value.Check(schemaOf('browser_navigate'), { url: 42 })).toBe(false); });
  it('rejects a missing url', () => { expect(Value.Check(schemaOf('browser_navigate'), {})).toBe(false); });
});

describe('browser_scroll params (inline schema)', () => {
  it('accepts empty object', () => { expect(Value.Check(schemaOf('browser_scroll'), {})).toBe(true); });
  it('accepts selector only', () => { expect(Value.Check(schemaOf('browser_scroll'), { selector: '#main' })).toBe(true); });
  it('accepts numeric deltaY', () => { expect(Value.Check(schemaOf('browser_scroll'), { deltaY: -120 })).toBe(true); });
  it('rejects non-numeric deltaY', () => { expect(Value.Check(schemaOf('browser_scroll'), { deltaY: 'down' })).toBe(false); });
});

describe('browser_key params (inline schema)', () => {
  it('accepts key only', () => { expect(Value.Check(schemaOf('browser_key'), { key: 'Enter' })).toBe(true); });
  it('accepts key with count', () => { expect(Value.Check(schemaOf('browser_key'), { key: 'ArrowDown', count: 5 })).toBe(true); });
  it('accepts the shipped modifiers object', () => { expect(Value.Check(schemaOf('browser_key'), { key: 'a', modifiers: { ctrlKey: true } })).toBe(true); });
  it('rejects missing key', () => { expect(Value.Check(schemaOf('browser_key'), {})).toBe(false); });
  it('rejects non-string key', () => { expect(Value.Check(schemaOf('browser_key'), { key: 13 })).toBe(false); });
});

describe('browser_hover params (inline schema)', () => {
  it('accepts selector only', () => { expect(Value.Check(schemaOf('browser_hover'), { selector: '#btn' })).toBe(true); });
  it('accepts selector with position', () => { expect(Value.Check(schemaOf('browser_hover'), { selector: '#btn', position: { x: 10, y: 5 } })).toBe(true); });
  it('rejects missing selector', () => { expect(Value.Check(schemaOf('browser_hover'), {})).toBe(false); });
});

describe('browser_drag params (inline schema)', () => {
  it('accepts source and target', () => { expect(Value.Check(schemaOf('browser_drag'), { source: '#item', target: '#drop-zone' })).toBe(true); });
  it('rejects missing target', () => { expect(Value.Check(schemaOf('browser_drag'), { source: '#item' })).toBe(false); });
});

describe('browser_upload_file params (inline schema)', () => {
  it('accepts selector and paths array', () => { expect(Value.Check(schemaOf('browser_upload_file'), { selector: 'input[type=file]', paths: ['/tmp/file.png'] })).toBe(true); });
  it('accepts multiple paths', () => { expect(Value.Check(schemaOf('browser_upload_file'), { selector: 'input[type=file]', paths: ['/a.png', '/b.png'] })).toBe(true); });
  it('rejects non-array paths', () => { expect(Value.Check(schemaOf('browser_upload_file'), { selector: 'input[type=file]', paths: '/a.png' })).toBe(false); });
});

describe('isBlockedIp — SSRF guard', () => {
  it('blocks IPv4 loopback', () => { expect(isBlockedIp('127.0.0.1')).toBe(true); });
  it('blocks 127/8 anywhere in range', () => { expect(isBlockedIp('127.255.255.254')).toBe(true); });
  it('blocks 10/8 private', () => { expect(isBlockedIp('10.0.0.5')).toBe(true); });
  it('blocks 172.16/12 private', () => { expect(isBlockedIp('172.16.0.1')).toBe(true); });
  it('does NOT block 172.32 (outside 172.16/12)', () => { expect(isBlockedIp('172.32.0.1')).toBe(false); });
  it('blocks 192.168/16 private', () => { expect(isBlockedIp('192.168.1.1')).toBe(true); });
  it('blocks link-local 169.254/16', () => { expect(isBlockedIp('169.254.10.20')).toBe(true); });
  it('blocks cloud metadata 169.254.169.254', () => { expect(isBlockedIp('169.254.169.254')).toBe(true); });
  it('blocks CGNAT 100.64/10', () => { expect(isBlockedIp('100.64.0.1')).toBe(true); });
  it('blocks 0.0.0.0', () => { expect(isBlockedIp('0.0.0.0')).toBe(true); });
  it('blocks IPv6 loopback ::1', () => { expect(isBlockedIp('::1')).toBe(true); });
  it('blocks IPv6 unspecified ::', () => { expect(isBlockedIp('::')).toBe(true); });
  it('blocks IPv6 unique-local fc00::/7', () => { expect(isBlockedIp('fc00::1')).toBe(true); });
  it('blocks IPv6 link-local fe80::/10', () => { expect(isBlockedIp('fe80::1')).toBe(true); });
  it('blocks IPv4-mapped IPv6 to a private addr', () => { expect(isBlockedIp('::ffff:127.0.0.1')).toBe(true); });
  it('blocks COMPRESSED IPv4-mapped IPv6 loopback (::ffff:7f00:1)', () => { expect(isBlockedIp('::ffff:7f00:1')).toBe(true); });
  it('blocks COMPRESSED IPv4-mapped IPv6 private (::ffff:c0a8:1 = 192.168.0.1)', () => { expect(isBlockedIp('::ffff:c0a8:1')).toBe(true); });
  it('still allows COMPRESSED IPv4-mapped public (::ffff:808:808 = 8.8.8.8)', () => { expect(isBlockedIp('::ffff:808:808')).toBe(false); });
  it('allows public IPv4 8.8.8.8', () => { expect(isBlockedIp('8.8.8.8')).toBe(false); });
  it('allows public IPv4 1.1.1.1', () => { expect(isBlockedIp('1.1.1.1')).toBe(false); });
  it('allows public IPv6 2606:4700::1111', () => { expect(isBlockedIp('2606:4700::1111')).toBe(false); });
});

describe('uploadPathAllowed — upload root allowlist', () => {
  it('allows any path when no roots are configured (non-breaking default)', () => {
    expect(uploadPathAllowed('/etc/passwd', [])).toBe(true);
    expect(uploadPathAllowed('/etc/passwd', undefined)).toBe(true);
  });
  it('allows a path inside an allowed root', () => {
    const root = resolvePath('uploads');
    expect(uploadPathAllowed(resolvePath('uploads/a.png'), [root])).toBe(true);
  });
  it('allows the root itself', () => {
    const root = resolvePath('uploads');
    expect(uploadPathAllowed(root, [root])).toBe(true);
  });
  it('blocks a path outside all allowed roots', () => {
    expect(uploadPathAllowed(resolvePath('/etc/passwd'), [resolvePath('uploads')])).toBe(false);
  });
  it('blocks traversal that escapes the root', () => {
    const root = resolvePath('uploads');
    expect(uploadPathAllowed(resolvePath('uploads/../secrets/key'), [root])).toBe(false);
  });
  it('does not treat a sibling sharing a name prefix as inside', () => {
    expect(uploadPathAllowed(resolvePath('uploads-evil/x'), [resolvePath('uploads')])).toBe(false);
  });
});

describe('customProviderCodeAllowed — RCE gate', () => {
  it('blocks by default when the trust flag is unset', () => { expect(customProviderCodeAllowed({ ext: {} } as any)).toBe(false); });
  it('blocks when the trust flag is explicitly false', () => { expect(customProviderCodeAllowed({ ext: { trustCustomProviders: false } } as any)).toBe(false); });
  it('allows only when the trust flag is strictly true', () => { expect(customProviderCodeAllowed({ ext: { trustCustomProviders: true } } as any)).toBe(true); });
  it('does NOT allow on truthy-but-not-true values (no coercion)', () => {
    expect(customProviderCodeAllowed({ ext: { trustCustomProviders: 1 } } as any)).toBe(false);
    expect(customProviderCodeAllowed({ ext: { trustCustomProviders: 'true' } } as any)).toBe(false);
  });
});

describe('validateFetchUrlScheme — SSRF guard', () => {
  it('allows https', () => { expect(validateFetchUrlScheme('https://example.com').ok).toBe(true); });
  it('allows http', () => { expect(validateFetchUrlScheme('http://example.com').ok).toBe(true); });
  it('rejects file://', () => { expect(validateFetchUrlScheme('file:///etc/passwd').ok).toBe(false); });
  it('rejects ftp://', () => { expect(validateFetchUrlScheme('ftp://host/x').ok).toBe(false); });
  it('rejects unparseable url', () => { expect(validateFetchUrlScheme('not a url').ok).toBe(false); });
  it('rejects a literal-IP host that is private', () => { expect(validateFetchUrlScheme('http://127.0.0.1:8080/admin').ok).toBe(false); });
  it('rejects literal metadata IP host', () => { expect(validateFetchUrlScheme('http://169.254.169.254/latest/meta-data/').ok).toBe(false); });
  it('allows a literal public-IP host', () => { expect(validateFetchUrlScheme('http://8.8.8.8/').ok).toBe(true); });
});


describe('selectValue', () => {
  const opts = [
    { value: 'a' as const, label: 'Apple' },
    { value: 'b' as const, label: 'Banana' },
  ];

  it('passes labels (not value objects) to ui.select', async () => {
    let seen: unknown;
    const ui = { select: async (_t: string, labels: string[]) => { seen = labels; return labels[0]; } };
    await selectValue(ui, 'Pick:', opts);
    expect(seen).toEqual(['Apple', 'Banana']);
  });

  it('returns the value whose label was chosen', async () => {
    const ui = { select: async (_t: string, labels: string[]) => labels[1] };
    expect(await selectValue(ui, 'Pick:', opts)).toBe('b');
  });

  it('returns undefined when the user cancels', async () => {
    const ui = { select: async () => undefined };
    expect(await selectValue(ui, 'Pick:', opts)).toBeUndefined();
  });

  it('throws on duplicate option labels rather than misrouting', async () => {
    const ui = { select: async (_t: string, labels: string[]) => labels[0] };
    await expect(selectValue(ui, 'Pick:', [
      { value: 'a' as const, label: 'Same' },
      { value: 'b' as const, label: 'Same' },
    ])).rejects.toThrow(/duplicate/);
  });
});
