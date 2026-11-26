const { redisWallet, redisCalls, walletDeduct } = require('../config/redis');
const logger = require('pino')();

/**
 * In-memory map of active pulse timers, keyed by transId.
 * Each entry holds the setInterval handle so we can clear it on hangup.
 */
const activeTimers = new Map();

const MAX_PULSE_RATE = parseFloat(process.env.BILLING_MAX_PULSE_RATE || '1000000');
const MAX_PULSE_DURATION_SEC = parseInt(process.env.BILLING_MAX_PULSE_DURATION_SEC || '3600', 10);
const MIN_PULSE_DURATION_SEC = parseInt(process.env.BILLING_MIN_PULSE_DURATION_SEC || '1', 10);

function validateBillingParams(pulseRate, pulseDuration) {
    const cost = typeof pulseRate === 'number' ? pulseRate : parseFloat(String(pulseRate));
    if (!Number.isFinite(cost) || cost < 0 || cost > MAX_PULSE_RATE) {
        return {
            ok: false,
            reason: 'invalid_pulse_rate',
            detail: { cost: pulseRate, max: MAX_PULSE_RATE }
        };
    }

    const durationRaw = parseInt(String(pulseDuration), 10);
    if (!Number.isFinite(durationRaw) || String(pulseDuration).trim() === '' || Number.isNaN(durationRaw)) {
        return {
            ok: false,
            reason: 'invalid_pulse_duration_nan',
            detail: { pulseDuration }
        };
    }
    if (durationRaw < MIN_PULSE_DURATION_SEC || durationRaw > MAX_PULSE_DURATION_SEC) {
        return {
            ok: false,
            reason: 'pulse_duration_out_of_range',
            detail: { duration: durationRaw, min: MIN_PULSE_DURATION_SEC, max: MAX_PULSE_DURATION_SEC }
        };
    }

    return { ok: true, cost, duration: durationRaw };
}

class BillingService {
    /**
     * Start billing for a call.
     * Deducts the first pulse immediately, then starts an independent
     * setInterval timer that deducts every `pulseDuration` seconds
     * regardless of dialer events.
     *
     * @param {string} transId
     * @param {string} userHash
     * @param {number} pulseRate   - Cost per pulse
     * @param {number} pulseDuration - Seconds per pulse
     * @param {function} onInsufficientFunds - Callback to force-hangup the call
     */
    static async startBilling(transId, userHash, pulseRate, pulseDuration, onInsufficientFunds, billingType = 'pulse') {
        const isPulse = billingType === 'pulse';
        const isChannel = billingType === 'channel';

        const validated = validateBillingParams(isPulse ? pulseRate : 0.00, pulseDuration || 10);
        if (!validated.ok) {
            logger.warn({ transId, ...validated }, 'startBilling rejected — invalid pulse parameters');
            return false;
        }
        const { cost, duration } = validated;

        const lockKey = `vc:billing:${transId}`;
        const acquired = await redisCalls.set(lockKey, '1', 'NX', 'EX', 86400);
        if (acquired !== 'OK') {
            logger.info({ transId }, 'startBilling skipped — billing session already exists');
            return true;
        }

        if (isChannel) {
            const now = Date.now();
            await redisCalls.hmset(transId, {
                answer_time: now,
                last_billed_pulse: 1,
                pulse_rate: '0.00',
                pulse_duration: duration,
                total_cost: '0.00',
                billing_active: 1,
                billing_type: 'channel'
            });
            logger.info({ transId }, 'Billing started (Channel Plan) — no billing/timer needed');
            return true;
        }

        const firstPulseKey = `vc:billing_pulse:${transId}:1`;
        const firstPulseClaim = await redisCalls.set(firstPulseKey, '1', 'NX', 'EX', Math.max(duration * 12, 3600));
        if (firstPulseClaim !== 'OK') {
            await redisCalls.del(lockKey);
            logger.info({ transId }, 'startBilling idempotent — first pulse already recorded');
            return true;
        }

        let result;
        try {
            result = await walletDeduct(userHash, cost);
        } catch (err) {
            await redisCalls.del(firstPulseKey);
            await redisCalls.del(lockKey);
            throw err;
        }

        if (result === -1) {
            await redisCalls.del(firstPulseKey);
            await redisCalls.del(lockKey);
            logger.warn({ transId, userHash }, 'Insufficient funds for startBilling');
            return false;
        }

        const now = Date.now();
        await redisCalls.hmset(transId, {
            answer_time: now,
            last_billed_pulse: 1,
            pulse_rate: String(cost),
            pulse_duration: duration,
            total_cost: cost,
            billing_active: 1,
            billing_type: 'pulse'
        });

        logger.info({ transId, pulseRate: cost, pulseDuration: duration }, 'Billing started — pulse timer active');

        const intervalMs = duration * 1000;
        const timer = setInterval(async () => {
            let pulseKey = null;
            const tickLockKey = `vc:billing_tick:${transId}`;
            try {
                const state = await redisCalls.hgetall(transId);

                if (!state || !state.billing_active || state.billing_active === '0') {
                    this._clearTimer(transId);
                    return;
                }

                const pre = await redisCalls.hget(transId, 'billing_active');
                if (!pre || pre === '0') {
                    this._clearTimer(transId);
                    return;
                }

                const tickCost = parseFloat(state.pulse_rate);
                if (!Number.isFinite(tickCost) || tickCost < 0 || tickCost > MAX_PULSE_RATE) {
                    logger.error({ transId, pulse_rate: state.pulse_rate }, 'Pulse timer skipped — invalid stored pulse_rate');
                    return;
                }

                const tickDuration = parseInt(state.pulse_duration, 10) || duration;
                const newPulse = parseInt(state.last_billed_pulse || '1', 10) + 1;
                pulseKey = `vc:billing_pulse:${transId}:${newPulse}`;
                const pulseClaim = await redisCalls.set(
                    pulseKey,
                    '1',
                    'NX',
                    'EX',
                    Math.max(tickDuration * 12, 120)
                );
                if (pulseClaim !== 'OK') {
                    logger.info({ transId, pulse: newPulse }, 'Timer pulse idempotent skip');
                    return;
                }

                const tickLockTtl = Math.min(120, Math.max(15, tickDuration * 3));
                const tickLock = await redisCalls.set(tickLockKey, '1', 'NX', 'EX', tickLockTtl);
                if (tickLock !== 'OK') {
                    await redisCalls.del(pulseKey);
                    pulseKey = null;
                    logger.debug({ transId }, 'Pulse tick lock busy — deferring overlapping tick');
                    return;
                }

                let deductResult;
                try {
                    deductResult = await walletDeduct(userHash, tickCost);
                } catch (err) {
                    await redisCalls.del(pulseKey);
                    pulseKey = null;
                    logger.error({ err, transId }, 'Wallet deduct threw');
                    return;
                } finally {
                    await redisCalls.del(tickLockKey).catch(() => { });
                }

                if (deductResult === -1) {
                    await redisCalls.del(pulseKey);
                    pulseKey = null;
                    logger.warn({ transId, userHash }, 'Insufficient funds — forcing hangup via pulse timer');
                    this._clearTimer(transId);

                    if (typeof onInsufficientFunds === 'function') {
                        onInsufficientFunds(transId, state.callId || '');
                    }
                    return;
                }

                await redisCalls.hincrbyfloat(transId, 'total_cost', tickCost);
                await redisCalls.hset(transId, 'last_billed_pulse', newPulse);

                logger.info({ transId, pulse: newPulse, cost: tickCost }, 'Pulse deducted (timer)');
            } catch (err) {
                logger.error({ err, transId }, 'Pulse timer error');
                if (pulseKey) {
                    await redisCalls.del(pulseKey).catch(() => { });
                }
            }
        }, intervalMs);

        activeTimers.set(transId, timer);

        return true;
    }

    /**
     * Finalize billing on hangup.
     * Clears the pulse timer and returns the final call state.
     */
    static async endBilling(transId) {
        const snapKey = `vc:billing_final_snap:${transId}`;
        const cached = await redisCalls.get(snapKey);
        if (cached) {
            try {
                return JSON.parse(cached);
            } catch (e) {
                logger.warn({ transId, err: e }, 'billing final snapshot parse failed');
            }
        }

        const closedKey = `vc:billing_closed:${transId}`;
        const gate = await redisCalls.set(closedKey, '1', 'NX', 'EX', 86400);
        if (gate !== 'OK') {
            const again = await redisCalls.get(snapKey);
            if (again) {
                try {
                    return JSON.parse(again);
                } catch (e) { /* fall through */ }
            }
            return await redisCalls.hgetall(transId);
        }

        await redisCalls.hset(transId, 'billing_active', 0);
        await redisCalls.del(`vc:billing:${transId}`);
        await redisCalls.del(`vc:billing_tick:${transId}`).catch(() => { });
        this._clearTimer(transId);

        const state = await redisCalls.hgetall(transId);
        if (state && Object.keys(state).length > 0) {
            await redisCalls.set(snapKey, JSON.stringify(state), 'EX', 86400);
        }
        return state;
    }

    /**
     * Clear and remove the interval timer for a given transId.
     */
    static _clearTimer(transId) {
        const timer = activeTimers.get(transId);
        if (timer) {
            clearInterval(timer);
            activeTimers.delete(transId);
            logger.info({ transId }, 'Pulse timer cleared');
        }
    }

    /**
     * Get the count of active billing timers (for monitoring).
     */
    static getActiveTimerCount() {
        return activeTimers.size;
    }
}

module.exports = BillingService;

