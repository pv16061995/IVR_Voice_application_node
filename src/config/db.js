const mysql = require('mysql2/promise');
const pino = require('pino');
const logger = pino({ level: process.env.LOG_LEVEL || 'info' });

const pool = mysql.createPool({
    host: process.env.DB_HOST || 'localhost',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'voice_obd',
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0
});

// Test connection
(async () => {
    try {
        const connection = await pool.getConnection();
        logger.info('MySQL Pool initialized successfully');
        connection.release();
    } catch (err) {
        logger.error({ err }, 'Error connecting to MySQL');
        process.exit(1); // Critical failure
    }
})();

module.exports = pool;
