require('dotenv').config();

const app = require('./app');

const PORT = process.env.PORT || 3000;

if (require.main === module) {
    const server = app.listen(PORT, () => {
        console.log(`Backend listening at http://localhost:${PORT}`);

        // Pre-warm the sentiment ML model in the background.
        // Eliminates the 30-60s cold-start penalty on the first Excel upload.
        // If it fails, reviewImporter falls back to the rule-based analyzer automatically.
        const { getClassifier, isModelDisabled } = require('./utils/sentimentEngine');
        if (isModelDisabled()) {
            console.log('Using rule-based sentiment analysis.');
        } else {
            getClassifier()
                .then(() => console.log('Sentiment model ready.'))
                .catch(() => console.warn('Sentiment model pre-warm failed; local rule-based fallback will be used.'));
        }
    });

    require('./services/reviewReminderEmails').startReminders();

    // Longer than the 90 s for which reverse proxies such as Traefik reuse an idle connection.
    // With Node's 5 s, a request can arrive on a connection that is just closing and fail with 502.
    server.keepAliveTimeout = 95_000;

    // Finish accepted requests for up to 8 s, then exit, which also removes private uploads.
    // An import still running is rolled back and can be retried.
    const stop = () => {
        server.close(() => process.exit());
        setTimeout(() => process.exit(), 8000);
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
}

module.exports = { app };
