// Sends plain text through Brevo's HTTP API. Without all three settings no email leaves the server.
function emailSettings(env = process.env) {
    const { BREVO_API_KEY: key, EMAIL_FROM: from, APP_URL: url } = env;
    return key && from && URL.canParse(url) ? { key, from, url: new URL(url).origin } : null;
}

const neverConnected = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'ENETUNREACH', 'EHOSTUNREACH']);

// Answers 'sent', 'retry' (surely not sent), 'failed' (surely not sent, and trying again will not
// help) or 'unclear' (it may have been sent). Brevo documents no protection against duplicates.
async function sendEmail({ to, subject, text }, settings = emailSettings()) {
    let response;
    try {
        response = await fetch('https://api.brevo.com/v3/smtp/email', {
            method: 'POST',
            headers: { 'api-key': settings.key, 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ sender: { name: 'ConfQual', email: settings.from }, to: [{ email: to }], subject, textContent: text }),
            signal: AbortSignal.timeout(20_000)
        });
    } catch (error) {
        return neverConnected.has(error.cause?.code) ? 'retry' : 'unclear';
    }
    if (response.ok) return 'sent';
    if (response.status >= 500) return 'unclear';
    const { code = '' } = await response.json().catch(() => ({}));
    console.error(`Email refused: ${response.status} ${code}`);
    return response.status === 400 && !/credit/i.test(code) ? 'failed' : 'retry';
}

module.exports = { emailSettings, sendEmail };
