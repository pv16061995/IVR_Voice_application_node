const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const googleTTS = require('google-tts-api');
const logger = require('pino')();

/*
 * ============================================================
 * Configuration
 * ============================================================
 */

const TTS_CACHE_DIR = process.env.TTS_CACHE_DIR || '/home/test_nfs';
const TTS_MAX_CHARS_PER_REQUEST = 180;
const TTS_REQUEST_TIMEOUT = 5000;
const TTS_CACHE_VERSION = 'v2';

const SUPPORTED_LANGUAGES = {
    en: 'en-IN',
    'en-in': 'en-IN',
    'en-us': 'en-US',
    hi: 'hi-IN',
    'hi-in': 'hi-IN',
    mr: 'mr-IN',
    'mr-in': 'mr-IN',
    gu: 'gu-IN',
    'gu-in': 'gu-IN',
    bn: 'bn-IN',
    'bn-in': 'bn-IN',
    ta: 'ta-IN',
    'ta-in': 'ta-IN',
    te: 'te-IN',
    'te-in': 'te-IN',
    kn: 'kn-IN',
    'kn-in': 'kn-IN',
    ml: 'ml-IN',
    'ml-in': 'ml-IN',
    pa: 'pa-IN',
    'pa-in': 'pa-IN',
    it: 'it-IT',
    'it-it': 'it-IT',
    es: 'es-ES',
    'es-es': 'es-ES'
};

const SUPPORTED_TTS_LANGUAGES = new Set([
    'en',
    'hi',
    'mr',
    'gu',
    'bn',
    'ta',
    'te',
    'kn',
    'ml',
    'pa',
    'it',
    'es'
]);

const CURRENCY_WORDS = {
    INR: {
        en: 'rupees',
        hi: 'रुपये',
        mr: 'रुपये',
        gu: 'રૂપિયા',
        bn: 'টাকা',
        ta: 'ரூபாய்',
        te: 'రూపాయలు',
        kn: 'ರೂಪಾಯಿ',
        ml: 'രൂപ',
        pa: 'ਰੁਪਏ',
        it: 'rupie',
        es: 'rupias'
    },
    USD: {
        en: 'dollars',
        hi: 'डॉलर',
        mr: 'डॉलर',
        gu: 'ડોલર',
        bn: 'ডলার',
        ta: 'டாலர்',
        te: 'డాలర్లు',
        kn: 'ಡಾಲರ್',
        ml: 'ഡോളർ',
        pa: 'ਡਾਲਰ',
        it: 'dollari',
        es: 'dólares'
    },
    EUR: {
        en: 'euros',
        hi: 'यूरो',
        mr: 'युरो',
        gu: 'યુરો',
        bn: 'ইউরো',
        ta: 'யூரோ',
        te: 'యూరోలు',
        kn: 'ಯೂರೋ',
        ml: 'യൂറോ',
        pa: 'ਯੂਰੋ',
        it: 'euro',
        es: 'euros'
    }
};

/*
 * ============================================================
 * Utility helpers
 * ============================================================
 */

function ensureString(value) {
    if (value === null || value === undefined) {
        return '';
    }
    return String(value);
}

function normalizeUnicode(text) {
    return ensureString(text)
        .normalize('NFC')
        .trim()
        .replace(/\s+/gu, ' ');
}

function getBaseLanguage(language) {
    const normalized = ensureString(language)
        .trim()
        .toLowerCase();
    return normalized.split('-')[0];
}

function normalizeLanguage(language) {
    const normalized = ensureString(language || 'en')
        .trim()
        .toLowerCase();

    const baseLanguage = getBaseLanguage(normalized);

    if (!SUPPORTED_TTS_LANGUAGES.has(baseLanguage)) {
        logger.warn({ language }, 'Unsupported TTS language requested, falling back to en-US');
        return {
            baseLanguage: 'en',
            locale: 'en-US'
        };
    }

    return {
        baseLanguage,
        locale: SUPPORTED_LANGUAGES[normalized] ||
            SUPPORTED_LANGUAGES[baseLanguage] ||
            `${baseLanguage}-IN`
    };
}

function normalizeSpeechRate(speechRate) {
    const rate = ensureString(speechRate || 'medium')
        .trim()
        .toLowerCase();

    if (rate === 'slow' || rate === 'slower' || rate === 'low') {
        return 'low';
    }
    if (rate === 'fast' || rate === 'faster' || rate === 'high') {
        return 'high';
    }
    return 'medium';
}

function isSlowRate(rate) {
    return rate === 'low';
}

/*
 * ============================================================
 * TTS Service
 * ============================================================
 */

class TTSService {
    constructor() {
        this.inFlightRequests = new Map();
        this.initializeCacheDirectory();
    }

    initializeCacheDirectory() {
        try {
            if (!fs.existsSync(TTS_CACHE_DIR)) {
                fs.mkdirSync(TTS_CACHE_DIR, { recursive: true });
            }
        } catch (err) {
            logger.error({ err, cacheDir: TTS_CACHE_DIR }, 'Unable to initialize TTS cache directory');
        }
    }

    /*
     * ========================================================
     * Text formatting
     * ========================================================
     */

    formatTextForTts(
        text,
        variableType = 'text',
        language = 'en',
        currency = 'INR'
    ) {
        const normalizedText = normalizeUnicode(text);
        if (!normalizedText) return '';

        const normType = ensureString(variableType).toLowerCase().trim();
        const { baseLanguage } = normalizeLanguage(language);

        /*
         * DIGITS / ALPHANUMERIC
         */
        if (
            normType === 'digits' ||
            normType === 'digit' ||
            normType === 'numeric' ||
            normType === 'number_digits' ||
            normType === 'alphanumeric'
        ) {
            return Array.from(normalizedText).join(' ');
        }

        /*
         * NUMBER
         */
        if (
            normType === 'number' ||
            normType === 'whole' ||
            normType === 'spoken' ||
            normType === 'english'
        ) {
            if (/^\d+(\.\d+)?$/u.test(normalizedText)) {
                if (baseLanguage === 'en') {
                    return this.numberToWords(normalizedText);
                }
                return normalizedText;
            }
            return normalizedText;
        }

        /*
         * AMOUNT / CURRENCY
         */
        if (
            normType === 'amount' ||
            normType === 'currency'
        ) {
            if (/^\d+(\.\d+)?$/u.test(normalizedText)) {
                const normalizedCurrency = ensureString(currency || 'INR').toUpperCase();
                if (baseLanguage === 'en') {
                    return this.amountToWords(normalizedText, normalizedCurrency);
                }
                const currencyWords = CURRENCY_WORDS[normalizedCurrency];
                if (currencyWords && currencyWords[baseLanguage]) {
                    return `${normalizedText} ${currencyWords[baseLanguage]}`;
                }
                return `${normalizedText} rupees`;
            }
            return normalizedText;
        }

        /*
         * DATE
         */
        if (
            normType === 'date' ||
            normType.startsWith('date_')
        ) {
            return this.formatDateForTts(normalizedText, normType, language);
        }

        /*
         * DEFAULT TEXT
         */
        return normalizedText;
    }

    /*
     * ========================================================
     * Date handling
     * ========================================================
     */

    formatDateForTts(text, variableType, language) {
        try {
            const { locale } = normalizeLanguage(language);
            let date = null;

            // Case A: Excel Serial Number (e.g. 46270 or 46270.25)
            const numericValue = Number(text);
            if (
                Number.isFinite(numericValue) &&
                numericValue > 25000 &&
                numericValue < 100000
            ) {
                date = new Date(Math.round((numericValue - 25569) * 86400 * 1000));
            }

            // Case B: Full ISO string with timestamp (e.g. 2026-09-05T00:00:00.000Z)
            if (!date || Number.isNaN(date.getTime())) {
                if (text.includes('T') || text.includes('Z')) {
                    const parsed = new Date(text);
                    if (!Number.isNaN(parsed.getTime())) {
                        date = parsed;
                    }
                }
            }

            // Case C: Formatted date strings (date_iso: YYYYMMDD / YYMMDD, date_dmy: DDMMYYYY / DDMMYY)
            if (!date || Number.isNaN(date.getTime())) {
                const clean = text.replace(/[\s./-]/gu, '');

                if (variableType === 'date_iso') {
                    if (/^\d{8}$/u.test(clean)) {
                        const year = parseInt(clean.substring(0, 4), 10);
                        const month = parseInt(clean.substring(4, 6), 10);
                        const day = parseInt(clean.substring(6, 8), 10);
                        date = this.createStrictDate(year, month, day);
                    } else if (/^\d{6}$/u.test(clean)) {
                        const year = 2000 + parseInt(clean.substring(0, 2), 10);
                        const month = parseInt(clean.substring(2, 4), 10);
                        const day = parseInt(clean.substring(4, 6), 10);
                        date = this.createStrictDate(year, month, day);
                    }
                } else if (variableType === 'date_dmy') {
                    if (/^\d{8}$/u.test(clean)) {
                        const day = parseInt(clean.substring(0, 2), 10);
                        const month = parseInt(clean.substring(2, 4), 10);
                        const year = parseInt(clean.substring(4, 8), 10);
                        date = this.createStrictDate(year, month, day);
                    } else if (/^\d{6}$/u.test(clean)) {
                        const day = parseInt(clean.substring(0, 2), 10);
                        const month = parseInt(clean.substring(2, 4), 10);
                        const year = 2000 + parseInt(clean.substring(4, 6), 10);
                        date = this.createStrictDate(year, month, day);
                    }
                }
            }

            // Case D: Separator date parsing (YYYY-MM-DD, DD-MM-YYYY, YYYY/MM/DD)
            if (!date || Number.isNaN(date.getTime())) {
                const parts = text.split(/[-/.]/);
                if (parts.length === 3) {
                    if (parts[0].length === 4) {
                        date = this.createStrictDate(parseInt(parts[0], 10), parseInt(parts[1], 10), parseInt(parts[2], 10));
                    } else if (parts[2].length === 4 || parts[2].length === 2) {
                        let y = parseInt(parts[2], 10);
                        if (y < 100) y += 2000;
                        if (variableType === 'date_dmy' || parseInt(parts[0], 10) > 12) {
                            date = this.createStrictDate(y, parseInt(parts[1], 10), parseInt(parts[0], 10));
                        } else {
                            date = this.createStrictDate(y, parseInt(parts[0], 10), parseInt(parts[1], 10));
                        }
                    }
                }
            }

            if (!date || Number.isNaN(date.getTime())) {
                const fallback = new Date(text);
                if (!Number.isNaN(fallback.getTime())) {
                    date = fallback;
                }
            }

            if (!date || Number.isNaN(date.getTime())) {
                return text;
            }

            return date.toLocaleDateString(locale, {
                year: 'numeric',
                month: 'long',
                day: 'numeric'
            });
        } catch (err) {
            logger.warn({ variableType, language, textLength: text.length }, 'Unable to format date for TTS');
            return text;
        }
    }

    createStrictDate(year, month, day) {
        const date = new Date(year, month - 1, day);
        if (
            date.getFullYear() !== year ||
            date.getMonth() !== month - 1 ||
            date.getDate() !== day
        ) {
            return null;
        }
        return date;
    }

    /*
     * ========================================================
     * Number conversion
     * ========================================================
     */

    numberToWords(numStr) {
        const input = ensureString(numStr).trim();
        const parts = input.split('.');

        const intPart = parts[0];
        const decimalPart = parts[1];

        if (!/^\d+$/u.test(intPart)) {
            return input;
        }

        let number;
        try {
            number = BigInt(intPart);
        } catch (err) {
            return input;
        }

        if (number === 0n) {
            return decimalPart
                ? `zero point ${this.digitsToWords(decimalPart)}`
                : 'zero';
        }

        const result = this.indianNumberToWords(number);

        if (decimalPart) {
            return `${result} point ${this.digitsToWords(decimalPart)}`;
        }

        return result;
    }

    digitsToWords(value) {
        const ones = [
            'zero', 'one', 'two', 'three', 'four',
            'five', 'six', 'seven', 'eight', 'nine'
        ];
        return Array.from(value)
            .map(digit => ones[parseInt(digit, 10)])
            .join(' ');
    }

    indianNumberToWords(number) {
        const ones = [
            '', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine',
            'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen',
            'seventeen', 'eighteen', 'nineteen'
        ];

        const tens = [
            '', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'
        ];

        const convertBelow1000 = value => {
            const n = Number(value);
            if (n === 0) return '';
            if (n < 20) return ones[n];
            if (n < 100) {
                return tens[Math.floor(n / 10)] + (n % 10 ? ` ${ones[n % 10]}` : '');
            }
            return (
                `${ones[Math.floor(n / 100)]} hundred` +
                (n % 100 ? ` ${convertBelow1000(n % 100)}` : '')
            );
        };

        if (number < 1000n) {
            return convertBelow1000(number);
        }

        const crore = number / 10000000n;
        let remainder = number % 10000000n;

        const lakh = remainder / 100000n;
        remainder %= 100000n;

        const thousand = remainder / 1000n;
        remainder %= 1000n;

        const hundred = remainder;

        const parts = [];

        if (crore > 0n) {
            parts.push(`${this.indianNumberToWords(crore)} crore`);
        }
        if (lakh > 0n) {
            parts.push(`${this.indianNumberToWords(lakh)} lakh`);
        }
        if (thousand > 0n) {
            parts.push(`${this.indianNumberToWords(thousand)} thousand`);
        }
        if (hundred > 0n) {
            parts.push(convertBelow1000(hundred));
        }

        return parts.join(' ');
    }

    amountToWords(amount, currency) {
        const input = ensureString(amount).trim();
        const parts = input.split('.');
        const integerPart = this.numberToWords(parts[0]);
        const currencyMap = CURRENCY_WORDS[currency] || CURRENCY_WORDS.INR;
        const currencyWord = currencyMap.en || 'rupees';

        if (parts[1]) {
            const decimal = parts[1].padEnd(2, '0').substring(0, 2);
            const decimalWords = this.numberToWords(decimal);
            return `${integerPart} ${currencyWord} and ${decimalWords} paise`;
        }

        return `${integerPart} ${currencyWord}`;
    }

    /*
     * ========================================================
     * Chunking
     * ========================================================
     */

    splitTextIntoChunks(text, maxChars = TTS_MAX_CHARS_PER_REQUEST) {
        const normalized = normalizeUnicode(text);
        if (!normalized) return [];

        if (normalized.length <= maxChars) {
            return [normalized];
        }

        const chunks = [];
        const sentences = normalized.split(/(?<=[.!?।॥])\s+/u);
        let current = '';

        const flushCurrent = () => {
            if (current) {
                chunks.push(current);
                current = '';
            }
        };

        for (const sentence of sentences) {
            if (!sentence) continue;

            if ((current + ' ' + sentence).trim().length <= maxChars) {
                current = `${current} ${sentence}`.trim();
                continue;
            }

            flushCurrent();

            const words = sentence.split(/\s+/u);
            for (const word of words) {
                if (!current) {
                    if (word.length <= maxChars) {
                        current = word;
                    } else {
                        for (let i = 0; i < word.length; i += maxChars) {
                            chunks.push(word.substring(i, i + maxChars));
                        }
                    }
                    continue;
                }

                const candidate = `${current} ${word}`;
                if (candidate.length <= maxChars) {
                    current = candidate;
                } else {
                    flushCurrent();
                    if (word.length <= maxChars) {
                        current = word;
                    } else {
                        for (let i = 0; i < word.length; i += maxChars) {
                            chunks.push(word.substring(i, i + maxChars));
                        }
                    }
                }
            }
        }

        flushCurrent();
        return chunks;
    }

    /*
     * ========================================================
     * Cache & File operations
     * ========================================================
     */

    createCacheKey(
        formattedText,
        language,
        variableType,
        speechRate,
        currency
    ) {
        const { baseLanguage, locale } = normalizeLanguage(language);
        const input = [
            TTS_CACHE_VERSION,
            baseLanguage,
            locale,
            variableType,
            normalizeSpeechRate(speechRate),
            currency || 'INR',
            formattedText
        ].join('|');

        return crypto
            .createHash('sha256')
            .update(input, 'utf8')
            .digest('hex');
    }

    async atomicWriteFile(filePath, buffer) {
        const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
        try {
            await fs.promises.writeFile(tempPath, buffer);
            await fs.promises.rename(tempPath, filePath);
        } catch (err) {
            try { await fs.promises.unlink(tempPath); } catch (ignore) { }
            throw err;
        }
    }

    async generateChunk(text, language, speechRate) {
        const { baseLanguage } = normalizeLanguage(language);
        const normalizedRate = normalizeSpeechRate(speechRate);

        const base64Audio = await googleTTS.getAudioBase64(text, {
            lang: baseLanguage,
            slow: isSlowRate(normalizedRate),
            host: 'https://translate.google.com',
            timeout: TTS_REQUEST_TIMEOUT
        });

        if (!base64Audio) {
            throw new Error('TTS provider returned empty audio');
        }

        return Buffer.from(base64Audio, 'base64');
    }

    async translateTextIfNeeded(text, language) {
        if (!text) return '';
        const { baseLanguage } = normalizeLanguage(language);

        // Skip translation if target language is English or text does not contain English letters
        if (baseLanguage === 'en' || !/[a-zA-Z]/.test(text)) {
            return text;
        }

        const headers = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
            'Accept': '*/*'
        };

        const endpoints = [
            `https://translate.googleapis.com/translate_a/single?client=dict-chrome-ex&sl=auto&tl=${baseLanguage}&dt=t&q=${encodeURIComponent(text)}`,
            `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=${baseLanguage}&q=${encodeURIComponent(text)}`,
            `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${baseLanguage}&dt=t&q=${encodeURIComponent(text)}`
        ];

        for (const url of endpoints) {
            try {
                const res = await fetch(url, { headers, signal: AbortSignal.timeout(3000) });
                if (res.ok) {
                    const data = await res.json();
                    if (Array.isArray(data) && data.length > 0) {
                        if (typeof data[0][0] === 'string' && typeof data[0][1] === 'string' && !Array.isArray(data[0][0])) {
                            const translated = data.map(item => (Array.isArray(item) ? item[0] : item)).join('');
                            if (translated && translated.trim()) {
                                logger.info({ original: text, translated: translated.trim(), targetLang: baseLanguage }, 'TTS translated text for target language');
                                return translated.trim();
                            }
                        }
                        if (Array.isArray(data[0])) {
                            const translated = data[0].map(item => (Array.isArray(item) ? item[0] : '')).join('');
                            if (translated && translated.trim()) {
                                logger.info({ original: text, translated: translated.trim(), targetLang: baseLanguage }, 'TTS translated text for target language');
                                return translated.trim();
                            }
                        }
                    }
                }
            } catch (err) {
                // Try next endpoint silently
            }
        }

        logger.warn({ text, language }, 'TTS automatic translation failed, using original text');
        return text;
    }

    async getAudioFile(
        text,
        language = 'en',
        variableType = 'text',
        speechRate = 'medium',
        currency = 'INR'
    ) {
        if (text === null || text === undefined || text === '') {
            return '';
        }

        let formattedText = this.formatTextForTts(
            text,
            variableType,
            language,
            currency
        );

        if (!formattedText) {
            return '';
        }

        const normType = ensureString(variableType).toLowerCase().trim();
        if (normType === 'text' || normType === 'any' || normType === '') {
            formattedText = await this.translateTextIfNeeded(formattedText, language);
        }

        const normalizedRate = normalizeSpeechRate(speechRate);
        const chunks = this.splitTextIntoChunks(
            formattedText,
            TTS_MAX_CHARS_PER_REQUEST
        );

        if (!chunks.length) {
            return '';
        }

        const hash = this.createCacheKey(
            formattedText,
            language,
            variableType,
            normalizedRate,
            currency
        );

        const fileName = `${hash}.mp3`;
        const filePath = path.join(TTS_CACHE_DIR, fileName);

        // Cache hit
        try {
            await fs.promises.access(filePath, fs.constants.F_OK);
            logger.debug(
                { hash, language, variableType, speechRate: normalizedRate },
                'TTS cache hit'
            );
            return filePath;
        } catch (ignore) {
            // Cache miss
        }

        // Deduplicate in-flight requests for identical hash
        if (this.inFlightRequests.has(hash)) {
            logger.debug({ hash }, 'Waiting for existing TTS generation');
            return this.inFlightRequests.get(hash);
        }

        const generationPromise = this.generateAndCacheAudio(
            chunks,
            filePath,
            hash,
            language,
            normalizedRate
        );

        this.inFlightRequests.set(hash, generationPromise);

        try {
            return await generationPromise;
        } finally {
            this.inFlightRequests.delete(hash);
        }
    }

    async generateAndCacheAudio(
        chunks,
        filePath,
        hash,
        language,
        speechRate
    ) {
        try {
            logger.info(
                {
                    hash,
                    language,
                    speechRate,
                    chunkCount: chunks.length,
                    textLength: chunks.join(' ').length
                },
                'TTS cache miss - generating audio'
            );

            const audioBuffers = [];
            for (const chunk of chunks) {
                const buffer = await this.generateChunk(
                    chunk,
                    language,
                    speechRate
                );
                audioBuffers.push(buffer);
            }

            const finalBuffer = Buffer.concat(audioBuffers);
            await this.atomicWriteFile(filePath, finalBuffer);
            return filePath;
        } catch (err) {
            logger.error(
                { err, hash, language, speechRate, chunkCount: chunks.length },
                'Failed to generate TTS audio'
            );
            throw err;
        }
    }

    async cleanupCache(maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
        let files;
        try {
            files = await fs.promises.readdir(TTS_CACHE_DIR);
        } catch (err) {
            logger.error({ err }, 'Unable to read TTS cache directory');
            return;
        }

        const now = Date.now();
        for (const file of files) {
            if (!file.endsWith('.mp3')) continue;
            const filePath = path.join(TTS_CACHE_DIR, file);
            try {
                const stats = await fs.promises.stat(filePath);
                if (now - stats.mtimeMs > maxAgeMs) {
                    await fs.promises.unlink(filePath);
                    logger.info({ file }, 'Removed expired TTS cache file');
                }
            } catch (err) {
                logger.warn({ err, file }, 'Unable to clean TTS cache file');
            }
        }
    }
}

module.exports = new TTSService();

