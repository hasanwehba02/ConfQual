import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateTrackPolicy, rehearseTrackPolicy, trackTemplates, validatePublicationPolicies } from '../services/trackPolicy.js';

const deadline = new Date('2027-04-01T17:00:00Z');

test('submission closes at the saved instant in either track', () => {
    for (const track of ['research', 'demos']) {
        const policy = { track, deadline, template: trackTemplates[track] };
        const scenario = { actor: 'author', invited: true };
        for (const [offset, allowed] of [[-1, true], [0, false], [1, false]]) {
            assert.equal(evaluateTrackPolicy(policy, {
                ...scenario, at: new Date(deadline.getTime() + offset)
            }).allowed, allowed);
        }
    }
});

test('only the demo track requires an invitation', () => {
    const scenario = { actor: 'author', invited: false, at: new Date(deadline - 1) };
    assert.equal(evaluateTrackPolicy({ track: 'research', deadline, template: trackTemplates.research }, scenario).allowed, true);
    assert.equal(evaluateTrackPolicy({ track: 'demos', deadline, template: trackTemplates.demos }, scenario).reason, 'invitation_required');
});

test('a conflict blocks an otherwise eligible chair independently of the submission deadline', () => {
    const policy = { track: 'research', deadline, template: trackTemplates.research };
    const scenario = { actor: 'chair', at: deadline };
    assert.equal(evaluateTrackPolicy(policy, { ...scenario, eligible: true }).allowed, true);
    assert.equal(evaluateTrackPolicy(policy, { ...scenario, eligible: true, conflicted: true }).reason, 'conflict');
    assert.equal(evaluateTrackPolicy(policy, { ...scenario, eligible: false }).allowed, false);
});

test('unknown tracks and invalid author times are denied', () => {
    const scenario = { actor: 'author', at: new Date('invalid') };
    assert.equal(evaluateTrackPolicy({ track: 'unknown', deadline }, scenario).allowed, false);
    assert.equal(evaluateTrackPolicy({ track: 'research', deadline, template: trackTemplates.research }, scenario).allowed, false);
});

test('rehearsal uses the saved policy snapshot and denies an absent snapshot', () => {
    const policy = { track: 'demos', version: 1, deadline };
    const scenario = { actor: 'author', invited: true, at: new Date(deadline - 1) };
    assert.equal(evaluateTrackPolicy(policy, scenario).allowed, false);
    const template = { admission: 'open', form: 'short_abstract', anonymous: false };
    const rehearsal = rehearseTrackPolicy({ ...policy, template });
    assert.deepEqual(rehearsal.template, template);
    assert.equal(rehearsal.scenarios[0].allowed, true);
});

test('publication validation requires both saved policies and the later demo deadline', () => {
    const research = { track: 'research', version: 2, deadline };
    const demos = { track: 'demos', version: 1, deadline: new Date(deadline.getTime() + 1) };
    const validate = validatePublicationPolicies;

    assert.equal(validate([]).errors.length, 2);
    assert.equal(validate([research]).ready, false);
    assert.equal(validate([demos]).ready, false);
    assert.equal(validate([research, { ...demos, deadline }]).ready, false);
    assert.equal(validate([research, { ...demos, deadline: new Date(deadline - 1) }]).ready, false);
    assert.deepEqual(validate([research, demos]), {
        ready: true,
        revisions: [{ track: 'research', version: 2 }, { track: 'demos', version: 1 }],
        errors: []
    });
});
