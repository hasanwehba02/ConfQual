#!/usr/bin/env node

const readline = require('node:readline/promises');
const { stdin: input, stdout: output } = require('node:process');
const { createTrustedAuthAdmin, loadAccount, verifiedTotp, changeTrustedAuth } = require('./trustedAuthOperations');

const [action, userId, factorId] = process.argv.slice(2);
const confirmation = 'I VERIFIED IDENTITY OUTSIDE EMAIL';

function fail(message) {
    console.error(message);
    process.exitCode = 1;
}

async function confirmIdentity(user, factor) {
    const rl = readline.createInterface({ input, output });
    try {
        console.log(`Target account: ${user.email || '(no email)'} (${user.id})`);
        if (factor) console.log(`Verified authenticator to approve or remove: ${factor.friendly_name || 'Authenticator'} (${factor.id})`);
        console.log('Verify the person through a separate, previously known channel. Email access alone is not sufficient.');
        const answer = await rl.question(`Type "${confirmation}" to continue: `);
        if (answer !== confirmation) throw new Error('Identity verification was not confirmed; no changes were made.');
    } finally {
        rl.close();
    }
}

async function main() {
    if (!['setup', 'approve', 'recover', 'factors'].includes(action) || !userId ||
        (action === 'approve' && !factorId) || (action === 'recover' && factorId)) {
        throw new Error('Usage: node backend/scripts/manageTrustedAuth.js setup <user-id> | factors <user-id> | approve <user-id> <verified-totp-factor-id> | recover <user-id>');
    }
    const admin = createTrustedAuthAdmin();
    if (action === 'factors') {
        const { factors } = await loadAccount(admin, userId);
        const verified = verifiedTotp(factors);
        if (!verified.length) console.log('No verified TOTP factors found.');
        for (const factor of verified) console.log(`${factor.id}  ${factor.friendly_name || 'Authenticator'}  ${factor.status}`);
        return;
    }

    console.log(await changeTrustedAuth(admin, { action, userId, factorId, confirmIdentity }));
}

main().catch(error => fail(error.message || 'Trusted auth operation failed.'));
