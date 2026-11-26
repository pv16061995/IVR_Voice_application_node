const Redis = require('ioredis');
const pino = require('pino');
const logger = pino({ level: process.env.LOG_LEVEL || 'info' });

const baseConfig = {
    host: process.env.REDIS_HOST || '127.0.0.1',
    port: process.env.REDIS_PORT || 6379,
    password: process.env.REDIS_PASSWORD,
    retryStrategy: (times) => {
        const delay = Math.min(times * 50, 2000);
        return delay;
    }
};

const redisWallet = new Redis({ ...baseConfig, db: 0 });
const redisCalls = new Redis({ ...baseConfig, db: 1 });
const redisFlow = new Redis({ ...baseConfig, db: 2 });
const redisActiveCalls = new Redis({ ...baseConfig, db: 3 });

const logConnect = (name) => logger.info(`Redis ${name} connected successfully`);
const logError = (name, err) => logger.error({ err }, `Redis ${name} connection error`);

redisWallet.on('connect', () => logConnect('Wallet'));
redisCalls.on('connect', () => logConnect('Calls'));
redisFlow.on('connect', () => logConnect('Flow'));
redisActiveCalls.on('connect', () => logConnect('ActiveCalls'));

redisWallet.on('error', (err) => logError('Wallet', err));
redisCalls.on('error', (err) => logError('Calls', err));
redisFlow.on('error', (err) => logError('Flow', err));
redisActiveCalls.on('error', (err) => logError('ActiveCalls', err));


// 1a. Old: GET / INCRBYFLOAT on a single Redis string key
const LUA_DEDUCT_WALLET = `
    local wallet_key = KEYS[1]
    local amount = tonumber(ARGV[1])
    local current_balance = tonumber(redis.call('get', wallet_key) or 0)

    if current_balance >= amount then
        local new_balance = current_balance - amount
        local formatted = string.format("%.2f", new_balance)
        redis.call('set', wallet_key, formatted)
        return tonumber(formatted)
    else
        return -1
    end
`;

// 1b. New: Hash field wallet (e.g. HINCRBYFLOAT smpp_user cel_votp:credit -0.007)
const LUA_DEDUCT_WALLET_HASH = `
    local hkey = KEYS[1]
    local field = KEYS[2]
    local amount = tonumber(ARGV[1])
    local current_balance = tonumber(redis.call('hget', hkey, field) or 0)

    if current_balance >= amount then
        local new_balance = current_balance - amount
        local formatted = string.format("%.2f", new_balance)
        redis.call('hset', hkey, field, formatted)
        return tonumber(formatted)
    else
        return -1
    end
`;

redisWallet.defineCommand('deductWallet', {
    numberOfKeys: 1,
    lua: LUA_DEDUCT_WALLET
});

redisWallet.defineCommand('deductWalletHash', {
    numberOfKeys: 2,
    lua: LUA_DEDUCT_WALLET_HASH
});


function parseWalletRef(userHash) {
    if (userHash == null || userHash === '') {
        return { type: 'invalid' };
    }
    const s = String(userHash);
    if (process.env.WALLET_FORCE_STRING === '1') {
        return { type: 'string', key: s };
    }
    const sep = process.env.WALLET_HASH_SEPARATOR || '|';
    const i = s.indexOf(sep);
    if (i === -1) {
        if (process.env.WALLET_DEFAULT_HASH_KEY) {
            const suffix = process.env.WALLET_HASH_FIELD_SUFFIX !== undefined
                ? process.env.WALLET_HASH_FIELD_SUFFIX
                : ':credit';
            const finalField = s.endsWith(suffix) ? s : s + suffix;
            return { type: 'hash', key: process.env.WALLET_DEFAULT_HASH_KEY, field: finalField };
        }
        return { type: 'string', key: s };
    }
    const hkey = s.slice(0, i).trim();
    const field = s.slice(i + sep.length).trim();
    if (!hkey || !field) {
        return { type: 'invalid' };
    }
    return { type: 'hash', key: hkey, field };
}

async function walletDeduct(userHash, amount) {
    const ref = parseWalletRef(userHash);
    if (ref.type === 'invalid') {
        throw new Error('Invalid wallet UserHash / ref');
    }
    const amt = Number(amount);
    if (!Number.isFinite(amt) || amt < 0) {
        throw new Error('Invalid wallet deduct amount');
    }
    if (ref.type === 'hash') {
        return redisWallet.deductWalletHash(ref.key, ref.field, amt);
    }
    return redisWallet.deductWallet(ref.key, amt);
}

async function walletGetBalance(userHash) {
    const ref = parseWalletRef(userHash);
    if (ref.type === 'invalid') return NaN;
    if (ref.type === 'hash') {
        const v = await redisWallet.hget(ref.key, ref.field);
        return parseFloat(v == null ? '0' : String(v));
    }
    const v = await redisWallet.get(ref.key);
    return parseFloat(v == null ? '0' : String(v));
}

/** Seed / tests: set balance for either string or hash-backed wallet */
async function walletSetBalance(userHash, value) {
    const ref = parseWalletRef(userHash);
    if (ref.type === 'invalid') {
        throw new Error('Invalid wallet UserHash / ref');
    }
    const valNum = parseFloat(value);
    const str = Number.isNaN(valNum) ? '0.00' : valNum.toFixed(2);
    if (ref.type === 'hash') {
        await redisWallet.hset(ref.key, ref.field, str);
        return;
    }
    await redisWallet.set(ref.key, str);
}

module.exports = {
    redisWallet,
    redisCalls,
    redisFlow,
    redisActiveCalls,
    parseWalletRef,
    walletDeduct,
    walletGetBalance,
    walletSetBalance
};

