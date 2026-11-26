const net = require('net');
const logger = require('pino')();
const DialerHandler = require('./dialerHandler');

class DialerClient {
    constructor() {
        this.client = null;
        this.isConnected = false;
        this.inboundBuffer = Buffer.alloc(0);
        this.reconnectTimer = null;
        this.host = process.env.SIP_GW || '103.93.94.241';
        this.port = parseInt(process.env.SIP_GW_PORT || '9090', 10);
        this.reconnectAttempts = 0;
        this.maxReconnectAttempts = 20;
        this._reconnectScheduled = false; // guard against double-scheduling reconnect
    }

    connect() {
        return new Promise((resolve, reject) => {
            if (this.isConnected || this.client) {
                return resolve();
            }

            logger.info({ host: this.host, port: this.port }, 'Connecting to Live Dialer Gateway...');

            this.client = net.createConnection({ port: this.port, host: this.host }, () => {
                logger.info('Connected to Live Dialer Gateway.');
                this.client.setKeepAlive(true, 10000);
                this.isConnected = true;
                this.inboundBuffer = Buffer.alloc(0);
                this.reconnectAttempts = 0;
                this._reconnectScheduled = false;

                if (this.reconnectTimer) {
                    clearTimeout(this.reconnectTimer);
                    this.reconnectTimer = null;
                }

                // Natively Subscribe to Inbound Gateway routing 
                const inboundAppId = process.env.APP_ID || 'app';
                const registerXml = `<?xml version="1.0" encoding="UTF-8"?>\n<app_data trans_id="SYSTEM_BOOT" app_id="${inboundAppId}" action="register" />`;
                this.send(registerXml);

                resolve();
            });

            this.client.on('error', (err) => {
                if (!this.isConnected && this.reconnectAttempts === 0) {
                    // Initial connect attempt failed — let the boot promise reject
                    reject(err);
                } else {
                    logger.error({ err }, 'Live Dialer Connection Error (Runtime)');
                }
                this._scheduleReconnect();
            });

            this.client.on('data', async (chunk) => {
                this.inboundBuffer = Buffer.concat([this.inboundBuffer, chunk]);

                // Frame extraction loop
                while (this.inboundBuffer.length >= 4) {
                    const msgLen = this.inboundBuffer.readUInt32BE(0);

                    // Wait until the full XML payload has arrived
                    if (this.inboundBuffer.length < 4 + msgLen) {
                        break;
                    }

                    // Slice out the payload
                    const xmlPayload = this.inboundBuffer.subarray(4, 4 + msgLen).toString('utf8');

                    // Shift the buffer forward
                    this.inboundBuffer = this.inboundBuffer.subarray(4 + msgLen);

                    if (!xmlPayload.trim()) continue;

                    // Dispatch to application logic
                    try {
                        logger.info({ rawXML: xmlPayload.trim() }, 'Raw Inbound XML Frame');
                        const responseXml = await DialerHandler.handleEvent(xmlPayload.trim());

                        // If the handler returned a synchronous XML response, send it back down the pipe
                        if (responseXml) {
                            this.send(responseXml);
                        }
                    } catch (err) {
                        logger.error({ err }, 'Error handling inbound XML from dialer');
                        this.send('<error>Server Error</error>');
                    }
                }
            });

            this.client.on('close', () => {
                logger.warn('Dialer Gateway connection closed.');
                this._scheduleReconnect();
            });

        }); // END OF new Promise
    }

    _scheduleReconnect() {
        // Idempotency guard: prevent multiple event handlers (error + close)
        // from stacking reconnect timers and double-incrementing attempts.
        if (this._reconnectScheduled) return;
        this._reconnectScheduled = true;

        this.isConnected = false;
        if (this.client) {
            this.client.destroy();
            this.client = null;
        }

        if (this.reconnectAttempts >= this.maxReconnectAttempts) {
            logger.fatal('Max reconnect attempts reached. Dialer Gateway is unreachable.');
            return;
        }

        this.reconnectAttempts++;
        const delay = Math.min(this.reconnectAttempts * 2000, 30000); // Max wait of 30s
        logger.info({ delay, attempt: this.reconnectAttempts }, 'Scheduling Dialer Gateway reconnection...');

        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => {
            this._reconnectScheduled = false;
            this.connect().catch((e) => logger.error({ err: e }, "Reconnect failed silently"));
        }, delay);
    }

    /**
     * Sends an XML string to the dialer over the persistent socket.
     * Automatically prepends the 4-byte UInt32BE length header.
     * @param {string} xmlString 
     */
    send(xmlString) {
        if (!this.isConnected || !this.client) {
            logger.error('Cannot send payload: Dialer client is disconnected.');
            return false;
        }

        try {
            logger.info({ rawXML: xmlString.trim() }, 'Raw Outbound XML Frame');
            const payloadBuffer = Buffer.from(xmlString, 'utf8');
            const headerBuffer = Buffer.alloc(4);
            headerBuffer.writeUInt32BE(payloadBuffer.length, 0);

            const frame = Buffer.concat([headerBuffer, payloadBuffer]);
            this.client.write(frame);
            return true;
        } catch (err) {
            logger.error({ err, xmlString }, 'Failed to frame and send XML payload');
            return false;
        }
    }

    stop() {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }

        if (this.client) {
            this.client.destroy();
            this.client = null;
        }
        this.isConnected = false;
        this._reconnectScheduled = false;
        logger.info('Dialer Client stopped.');
    }
}

module.exports = new DialerClient();
