import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { skip, startConference } from './nativeOperationsFixture.mjs';

const source = readFileSync(new URL('../public/js/newConference.js', import.meta.url), 'utf8').replace(/^import .*$/gm, '');
const { toInstant, toLocal } = await import(`data:text/javascript,${encodeURIComponent(source)}`);

test('a deadline is the moment the chosen zone shows it, also around clock changes', () => {
    for (const [local, zone, instant] of [
        ['2027-03-01T23:59', 'UTC', '2027-03-01T23:59:00.000Z'],
        ['2027-03-01T23:59', 'Etc/GMT+12', '2027-03-02T11:59:00.000Z'],
        ['2027-07-01T12:00', 'Europe/Berlin', '2027-07-01T10:00:00.000Z'],
        ['2027-01-01T12:00', 'Europe/Berlin', '2027-01-01T11:00:00.000Z'],
        ['2027-03-28T04:00', 'Europe/Berlin', '2027-03-28T02:00:00.000Z'],
        ['2027-10-31T00:30', 'Europe/Berlin', '2027-10-30T22:30:00.000Z'],
        ['2027-05-01T00:15', 'Asia/Kathmandu', '2027-04-30T18:30:00.000Z']
    ]) {
        assert.equal(toInstant(local, zone), instant, `${local} ${zone}`);
        assert.equal(toLocal(instant, zone), local);
    }
});

test('a conference is created from nothing, changed, opened with one track, and then fixed', { skip }, async t => {
    const { db, workspace, call } = await startConference(t);
    const day = 24 * 60 * 60 * 1000;
    const later = days => new Date(Math.floor(Date.now() / 1000) * 1000 + days * day).toISOString();
    const body = { workspaceId: workspace, name: ' New Conference ', year: 2031, shortName: 'NC', contactEmail: 'Chair@Example.test',
        website: 'https://example.test/nc', place: 'Online', startsOn: '2031-05-01', endsOn: '2031-05-03', demos: false };
    const post = (change, actor = 'lead') => call('/drafts', { actor, method: 'POST', body: { ...body, ...change } });
    for (const bad of [{ name: ' ' }, { year: '2031' }, { contactEmail: 'nobody' }, { website: 'javascript:alert(1)' }, { website: 'example.test' },
        { startsOn: '2031-02-30' }, { endsOn: '2031-04-30' }, { startsOn: '' }, { shortName: 'x'.repeat(41) }, { place: 5 }, { demos: 'no' }]) {
        assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await post({}, 'reviewer')).status, 403);
    const created = await post({});
    assert.equal(created.status, 201, created.text);
    const { id, ...draft } = created.body;
    assert.deepEqual([draft.name, draft.contact_email, draft.starts_on, draft.demos], ['New Conference', 'chair@example.test', '2031-05-01', false]);
    const put = (change, actor = 'lead') => call(`/drafts/${id}`, { actor, method: 'PUT', body: { ...body, ...change } });
    assert.equal((await put({ place: 'Berlin' }, 'assistant')).status, 404);
    assert.equal((await put({ name: 'Better Name', place: 'Berlin' })).body.place, 'Berlin');

    const unopened = (await post({ name: 'Not opened' })).body.id;
    const publish = value => call(`/drafts/${id}/publication`, { method: 'POST', body: value });
    const saveTrack = value => call(`/drafts/${id}/tracks/research`, { method: 'PUT', body: { timeZone: 'Etc/GMT+12', ...value } });
    assert.equal((await publish({ researchVersion: 1 })).status, 409, 'no deadline yet');
    assert.equal((await saveTrack({ version: 0, deadline: later(-1) })).status, 200);
    assert.match((await publish({ researchVersion: 1 })).body.error, /already passed/);
    const named = await saveTrack({ version: 1, deadline: later(30), anonymous: false });
    assert.deepEqual(named.body.template, { admission: 'open', form: 'pdf', anonymous: false });
    assert.equal((await publish({ researchVersion: 2 })).status, 201);
    assert.equal((await publish({ researchVersion: 2 })).status, 200, 'opening twice changes nothing');

    // Only the details can change now, and nothing about demos is visible or possible.
    assert.equal((await put({ name: 'Better Name', website: '' })).body.website, null);
    assert.equal((await put({ name: 'Other' })).status, 409);
    assert.equal((await put({ name: 'Better Name', demos: true })).status, 409);
    assert.equal((await call(`/drafts/${id}`, { method: 'DELETE' })).status, 409);
    assert.deepEqual((await call(`/drafts/${id}/deadlines`)).body.map(row => row.track), ['research']);
    assert.equal((await call(`/drafts/${id}/author-invitations`, { method: 'POST', body: { email: 'demo@example.test' } })).status, 409);
    const current = (await call(`/drafts/${id}/deadlines`)).body[0].deadline;
    const moved = await call(`/drafts/${id}/tracks/research/deadline-extension`, { method: 'POST', body: { currentDeadline: current, deadline: later(60) } });
    assert.equal(moved.status, 200, moved.text);
    assert.deepEqual((await call('/native-author/tracks', { actor: 'author' })).body.filter(row => row.draft_id === id), [], 'only people with the link see it');
    assert.equal((await call(`/native-author/${unopened}/join`, { actor: 'author', method: 'POST' })).status, 404);
    assert.equal((await call(`/native-author/${id}/join`, { actor: 'author', method: 'POST' })).body.name, 'Better Name');
    const open = (await call('/native-author/tracks', { actor: 'author' })).body.filter(row => row.draft_id === id);
    assert.deepEqual(open.map(row => [row.track, row.allowed, row.place, row.starts_on, row.contact_email]), [['research', true, 'Online', '2031-05-01', 'chair@example.test']]);
    assert.equal((await call('/native-chair/conferences')).body.find(row => row.draft_id === id).demos, false);

    const unfinished = (await post({ name: 'Unfinished' })).body.id;
    assert.equal((await call(`/drafts/${unfinished}`, { actor: 'assistant', method: 'DELETE' })).status, 404);
    assert.equal((await call(`/drafts/${unfinished}`, { method: 'DELETE' })).status, 204);
    assert.equal((await db.query('SELECT 1 FROM conference_draft WHERE id = $1', [unfinished])).rowCount, 0);
});
