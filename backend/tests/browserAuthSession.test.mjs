import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('browser auth keeps tokens in memory and clears legacy saved sessions', async (t) => {
    const url = 'https://synthetic.supabase.co';
    const publishableKey = 'test-key';
    const localStorage = new Map([
        ['sb-synthetic-auth-token', 'legacy-token'],
        ['confqual.activeConferenceId', '10']
    ]);
    const events = new Map();
    let reloads = 0;
    const client = {};
    globalThis.window = {
        fetch: async () => ({ ok: true, json: async () => ({ url, publishableKey }) }),
        localStorage: { removeItem: key => localStorage.delete(key) },
        location: { reload: () => reloads++ },
        addEventListener: (name, handler) => events.set(name, handler),
        supabase: {
            createClient(clientUrl, clientKey, options) {
                assert.equal(clientUrl, url);
                assert.equal(clientKey, publishableKey);
                assert.equal(options?.auth.persistSession, false);
                assert.equal(options.auth.detectSessionInUrl, false);
                return client;
            }
        }
    };
    t.after(() => { delete globalThis.window; });

    const source = await readFile(new URL('../public/js/auth.js', import.meta.url), 'utf8');
    const { getSupabase } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
    assert.equal(await getSupabase(), client);
    assert.deepEqual([...localStorage], [['confqual.activeConferenceId', '10']]);
    events.get('pageshow')({ persisted: false });
    assert.equal(reloads, 0);
    events.get('pageshow')({ persisted: true });
    assert.equal(reloads, 1);
});
