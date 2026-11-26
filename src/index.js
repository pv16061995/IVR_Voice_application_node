require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const express = require('express');
const pino = require('pino-http')();
// const scheduler = require('./workers/scheduler');
const dialerClient = require('./services/dialerClient');

const app = express();
const PORT = process.env.PORT || 3000;

// Keep basic middleware and health check for the HTTP server
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(pino);

// Health Check
app.get('/health', (req, res) => res.send('OK'));

// Start Server & Scheduler
const server = app.listen(PORT, async () => {
    console.log(`Server running on port ${PORT}`);

    try {
        // Establish persistent Dialer Connection FIRST
        await dialerClient.connect();

        // Start background worker AFTER connection is secured
        //scheduler.start();
    } catch (err) {
        console.error("Failed to connect to Dialer Gateway on boot:", err);
        process.exit(1);
    }
});

module.exports = { app, server, dialerClient };
