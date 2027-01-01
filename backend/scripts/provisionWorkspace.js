const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function parseArgs(args) {
    if (!Array.isArray(args) || args.length !== 1 || !uuid.test(args[0] || '')) {
        throw new Error('Usage: node scripts/provisionWorkspace.js <auth-user-uuid>');
    }
    return { userId: args[0] };
}

function hasDatabaseConfig(env) {
    return Boolean(env.DATABASE_URL || (env.DB_HOST && env.DB_NAME && env.DB_USER && env.DB_PASSWORD));
}

function verifiedEmail(user, userId) {
    if (user?.id !== userId || !user.email_confirmed_at || typeof user.email !== 'string') {
        throw new Error('Target Auth account must exist and have a confirmed email address.');
    }
    const email = user.email.trim().toLowerCase();
    if (email.length < 3 || email.length > 254 || !email.includes('@')) {
        throw new Error('Target Auth account must have a confirmed email address.');
    }
    return email;
}

async function provisionWorkspace({
    args,
    env = process.env,
    resolveWorkspace,
    isWorkspaceOwner,
    getAuthUser,
    activationService,
    now = () => new Date()
}) {
    const input = parseArgs(args);
    if (!hasDatabaseConfig(env)) throw new Error('Database configuration is required. Set DATABASE_URL or DB_HOST, DB_NAME, DB_USER, and DB_PASSWORD.');
    if (typeof resolveWorkspace !== 'function' || typeof isWorkspaceOwner !== 'function') {
        throw new Error('Workspace provisioning is unavailable.');
    }
    if (typeof getAuthUser !== 'function') throw new Error('Auth account verification is unavailable.');

    const email = verifiedEmail(await getAuthUser(input.userId), input.userId);
    const workspace = await resolveWorkspace({ sub: input.userId });
    if (!workspace || typeof workspace.workspaceId !== 'string' || workspace.role !== 'admin' ||
        !await isWorkspaceOwner(workspace.workspaceId, input.userId)) {
        throw new Error('Target account does not own an admin workspace.');
    }
    const service = activationService || require('../services/activationProofService').createActivationProofService();
    const activationProof = await service.issue({
        scopeKind: 'workspace_provision',
        scopeId: workspace.workspaceId,
        email,
        issuerUserId: input.userId,
        expiresAt: new Date(now().getTime() + 60 * 60 * 1000)
    });
    return { ...workspace, activationProof };
}

async function runCli(args = process.argv.slice(2), env = process.env) {
    const { userId } = parseArgs(args);
    if (!hasDatabaseConfig(env)) throw new Error('Database configuration is required. Set DATABASE_URL or DB_HOST, DB_NAME, DB_USER, and DB_PASSWORD.');
    let db;
    try {
        db = require('../config/database');
        const { resolveWorkspace } = require('../services/workspaceService');
        const { createTrustedAuthAdmin } = require('./trustedAuthOperations');
        const admin = createTrustedAuthAdmin();
        const result = await provisionWorkspace({
            args: [userId],
            env,
            resolveWorkspace,
            isWorkspaceOwner: async (workspaceId, ownerUserId) => {
                const { rows } = await db.query(`SELECT 1 FROM public.workspace
                    WHERE id = $1 AND owner_user_id = $2`, [workspaceId, ownerUserId]);
                return rows.length === 1;
            },
            getAuthUser: async targetId => {
                const { data, error } = await admin.getUserById(targetId);
                if (error) throw error;
                return data?.user;
            }
        });
        console.log(`Workspace ready: ${result.workspaceId} (${result.role})`);
        console.log(`One-time MFA activation code (expires ${result.activationProof.expiresAt.toISOString()}): ${result.activationProof.proof}`);
        console.log('Give this code to the account owner through a separate trusted channel. It is shown only once.');
    } catch {
        throw new Error('Workspace provisioning or activation proof issuance failed. Check Auth and database connectivity, then rerun safely; existing workspaces are reused.');
    } finally {
        await db?.end().catch(() => {});
    }
}

if (require.main === module) {
    runCli().catch(error => {
        console.error(error.message);
        console.error('Prerequisite: apply the workspace schema migrations before provisioning.');
        process.exitCode = 1;
    });
}

module.exports = { parseArgs, hasDatabaseConfig, provisionWorkspace, verifiedEmail };
