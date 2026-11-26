const logger = require('pino')();

const DIAL_LEG_TTL_SEC = parseInt(process.env.DIAL_LEG_IDEM_TTL_SEC || '172800', 10);

function dialLegKey(recordId) {
    return `vc:dial_leg:${recordId}`;
}

/**
 * Outbound dial idempotency: one active trans_id per Dialing row.
 * @returns {{ action: 'proceed' } | { action: 'skip_sent' } | { action: 'conflict', priorTransId: string }}}
 */




async function clearDialLeg(redisCalls, recordId) {
    await redisCalls.del(dialLegKey(recordId));
}



async function safeClearDialLeg(redisCalls, recordId) {
    try {
        await clearDialLeg(redisCalls, recordId);
    } catch (err) {
        logger.error({ err, recordId }, 'clearDialLeg failed');
    }
}

module.exports = {
    dialLegKey,
    clearDialLeg,
    safeClearDialLeg,
    DIAL_LEG_TTL_SEC
};
