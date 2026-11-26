const { create } = require('xmlbuilder2');
const { redisCalls } = require('../config/redis');

class XmlBuilder {
    static createResponse(transId, appId = null) {
        return create({ version: '1.0', encoding: 'UTF-8' })
            .ele('app_data', {
                trans_id: transId || '',
                app_id: appId || 'app'
            });
    }

    static register(transId) {
        return this.createResponse(transId)
            .att('action', 'register')
            .ele('prompt', { type: '' }).up()
            .end({ prettyPrint: true, allowEmptyTags: true });
    }

    static dial(transId, source, dest, payload = '', appId = null) {
        let cleanSource = String(source || '');
        if (cleanSource.toLowerCase().startsWith('sip:')) {
            cleanSource = cleanSource.substring(4);
        }
        if (cleanSource.includes('@')) {
            cleanSource = cleanSource.split('@')[0];
        }
        cleanSource = cleanSource.trim();

        const root = this.createResponse(transId, appId)
            .att('action', 'dial')
            .att('source', cleanSource || 'dummysource')
            .att('dest', dest || '');

        if (payload) {
            root.att('payload', payload);
        }

        return root.ele('prompt', { type: '' }).up()
            .end({ prettyPrint: true, allowEmptyTags: true });
    }

    static answer(transId, callId, appId = null) {
        return this.createResponse(transId, appId)
            .att('action', 'answer')
            .att('call_id', callId)
            .ele('prompt', { type: '' }).up()
            .end({ prettyPrint: true, allowEmptyTags: true });
    }

    static rel(transId, callId, appId = null) {
        return this.createResponse(transId, appId)
            .att('action', 'rel')
            .att('call_id', callId || '')
            .ele('prompt', { type: '' }).up()
            .end({ prettyPrint: true, allowEmptyTags: true });
    }

    static play(transId, callId, files, options = {}) {
        const fileArray = Array.isArray(files) ? files : [files];
        const fileType = options.type || 'file';

        let fileAttrs = '';
        if (fileType === 'tts') {
            fileAttrs = `file="${fileArray[0] || ''}"`;
        } else {
            fileAttrs = fileArray.map(f => `file="${f}"`).join(' ');
        }

        let extraAttrs = `type="${fileType}"`;
        if (fileType === 'tts' && options.voice) {
            extraAttrs += ` voice="${options.voice}"`;
        }
        if (options.bargein) extraAttrs += ` bargein="${options.bargein}"`;
        if (options.maxdigits) extraAttrs += ` maxdigits="${options.maxdigits}"`;
        if (options.termchar) extraAttrs += ` termchar="${options.termchar}"`;
        if (options.timeout) extraAttrs += ` timeout="${options.timeout}"`;

        const appId = options.appId || options.app_id || 'app';

        return `<app_data trans_id="${transId || ''}" app_id="${appId}" action="play" call_id="${callId || ''}"><prompt ${fileAttrs} ${extraAttrs}></prompt></app_data>`;
    }

    static playstop(transId, callId) {
        return this.createResponse(transId)
            .att('action', 'playstop')
            .att('call_id', callId)
            .ele('prompt', { type: '' }).up()
            .end({ prettyPrint: true, allowEmptyTags: true });
    }

    static record(transId, callId, recordFile) {
        return this.createResponse(transId)
            .att('action', 'record')
            .att('call_id', callId)
            .att('record_file', recordFile || '')
            .ele('prompt', { type: '' }).up()
            .end({ prettyPrint: true, allowEmptyTags: true });
    }

    static recordstop(transId, callId) {
        return this.createResponse(transId)
            .att('action', 'recordstop')
            .att('call_id', callId)
            .ele('prompt', { type: '' }).up()
            .end({ prettyPrint: true, allowEmptyTags: true });
    }

    static recognise(transId, callId, options = {}) {
        const root = this.createResponse(transId)
            .att('action', 'recognise')
            .att('call_id', callId);

        const prompt = root.ele('prompt');
        prompt.att('type', options.type || 'tts');
        if (options.file) prompt.att('file', options.file);
        if (options.bargein) prompt.att('bargein', options.bargein);
        if (options.maxdigits) prompt.att('maxdigits', String(options.maxdigits));
        if (options.timeout) prompt.att('timeout', String(options.timeout));

        return root.end({ prettyPrint: true, allowEmptyTags: true });
    }

    static patch(transId, callId, patchCallId) {
        return this.createResponse(transId)
            .att('action', 'patch')
            .att('call_id', callId)
            .att('patch_callid', patchCallId)
            .ele('prompt', { type: '' }).up()
            .end({ prettyPrint: true, allowEmptyTags: true });
    }

    static unpatch(transId, callId) {
        return this.createResponse(transId)
            .att('action', 'unpatch')
            .att('call_id', callId)
            .ele('prompt', { type: '' }).up()
            .end({ prettyPrint: true, allowEmptyTags: true });
    }

    static transfer(transId, callId, dest) {
        return this.createResponse(transId)
            .att('action', 'transfer')
            .att('call_id', callId)
            .att('dest', dest || '')
            .ele('prompt', { type: '' }).up()
            .end({ prettyPrint: true, allowEmptyTags: true });
    }

    static redirect(transId, callId, redirNum) {
        return this.createResponse(transId)
            .att('action', 'redirect')
            .att('call_id', callId)
            .att('redir_num', redirNum || '')
            .ele('prompt', { type: '' }).up()
            .end({ prettyPrint: true, allowEmptyTags: true });
    }

    static createconf(transId) {
        return this.createResponse(transId)
            .att('action', 'createconf')
            .ele('prompt', { type: '' }).up()
            .end({ prettyPrint: true, allowEmptyTags: true });
    }

    static joinconf(transId, callId, confId) {
        return this.createResponse(transId)
            .att('action', 'joinconf')
            .att('call_id', callId)
            .att('conf_id', confId || '')
            .ele('prompt', { type: '' }).up()
            .end({ prettyPrint: true, allowEmptyTags: true });
    }

    static leaveconf(transId, callId, confId) {
        return this.createResponse(transId)
            .att('action', 'leaveconf')
            .att('call_id', callId)
            .att('conf_id', confId || '')
            .ele('prompt', { type: '' }).up()
            .end({ prettyPrint: true, allowEmptyTags: true });
    }

    static deleteconf(transId, confId) {
        return this.createResponse(transId)
            .att('action', 'deleteconf')
            .att('conf_id', confId || '')
            .ele('prompt', { type: '' }).up()
            .end({ prettyPrint: true, allowEmptyTags: true });
    }

    static muteparty(transId, callId, confId) {
        return this.createResponse(transId)
            .att('action', 'muteparty')
            .att('call_id', callId)
            .att('conf_id', confId || '')
            .ele('prompt', { type: '' }).up()
            .end({ prettyPrint: true, allowEmptyTags: true });
    }

    static unmuteparty(transId, callId, confId) {
        return this.createResponse(transId)
            .att('action', 'unmuteparty')
            .att('call_id', callId)
            .att('conf_id', confId || '')
            .ele('prompt', { type: '' }).up()
            .end({ prettyPrint: true, allowEmptyTags: true });
    }

    static error(transId, callId, msg) {
        return this.createResponse(transId)
            .att('action', 'error')
            .att('call_id', callId || '')
            .att('reason', msg)
            .ele('prompt', { type: '' }).up()
            .end({ prettyPrint: true, allowEmptyTags: true });
    }

    static sanitizePhoneNumber(num) {
        if (!num) return '';
        let s = String(num);
        if (s.includes('@')) {
            s = s.split('@')[0];
        }
        if (s.toLowerCase().startsWith('sip:')) {
            s = s.substring(4);
        }
        s = s.replace(/\D/g, '');
        if (s.startsWith('91') && s.length === 12) {
            s = s.substring(2);
        }
        return s;
    }

    static fromGraphNode(transId, callId, node, context = null) {
        const appId = (context && (context.appId || (context.direction === 'In' ? (process.env.APP_ID || 'app') : 'app'))) || 'app';
        if (!node) return this.rel(transId, callId, appId);

        const cfg = node.config || {};
        const isIncoming = context && context.direction === 'In';
        const receivedOnNumber = (context && (context.bparty || context.calledNumber || (context.variables && context.variables.dest))) || '';
        let callerCli = isIncoming
            ? (receivedOnNumber || (context && (context.callerId || context.cli)) || '')
            : ((context && (context.callerId || context.cli || (context.variables && (context.variables.source || context.variables.cli)))) || '');

        if (typeof callerCli === 'string') {
            if (callerCli.toLowerCase().startsWith('sip:')) {
                callerCli = callerCli.substring(4);
            }
            if (callerCli.includes('@')) {
                callerCli = callerCli.split('@')[0];
            }
            callerCli = callerCli.trim();
        }

        const sipGwHost = (context && (context.sipGwHost || (context.variables && context.variables.sip_gw_host))) || process.env.SIP_GW || '';
        const sourceHost = (context && (context.sourceHost || (context.variables && context.variables.source_host))) || sipGwHost || '';

        let actualCaller = (context && (context.callerId || context.cli || (context.variables && (context.variables.source || context.variables.cli)))) || '';
        if (typeof actualCaller === 'string') {
            if (actualCaller.toLowerCase().startsWith('sip:')) {
                actualCaller = actualCaller.substring(4);
            }
            if (actualCaller.includes('@')) {
                actualCaller = actualCaller.split('@')[0];
            }
            actualCaller = actualCaller.trim();
        }

        switch (node.type) {
            case 'ivr_menu':
                return this._buildIvrMenuXml(transId, callId, cfg, appId);
            case 'play':
                return this._buildPlayXml(transId, callId, cfg, appId);
            case 'keypress':
                return this._buildKeypressXml(transId, callId, cfg, appId);
            case 'speech':
                return this._buildSpeechXml(transId, callId, cfg, appId);
            case 'dial':
                return this._buildDialNodeXml(transId, callId, cfg, callerCli, sipGwHost, appId);
            case 'call_patch':
                return this._buildCallPatchDialXml(transId, callId, cfg, callerCli, actualCaller, sipGwHost, sourceHost, appId);
            case 'voicemail':
                return this._buildVoicemailXml(transId, callId, cfg, appId);
            case 'repeat':
                return this._buildRepeatXml(transId, callId, cfg, appId);
            case 'hangup':
                return this.rel(transId, callId, appId);
            default:
                return this.rel(transId, callId, appId);
        }
    }

    static _buildIvrMenuXml(transId, callId, cfg, appId = 'app') {
        const timeout = (cfg.timeoutSec !== undefined && cfg.timeoutSec !== null) ? cfg.timeoutSec : (cfg.timeout || 30);
        const options = { bargein: 'yes', timeout, appId };

        if (cfg.keysToMatch && cfg.keysToMatch.length > 0) {
            const maxKey = cfg.keysToMatch.reduce((a, b) => a.length > b.length ? a : b, '');
            options.maxdigits = maxKey.length || 1;
        } else {
            options.maxdigits = 1;
        }

        const files = [];
        let isOnline = false;
        let isTts = false;
        let ttsVoice = 'en-US';

        if (Array.isArray(cfg.messageItems) && cfg.messageItems.length > 0) {
            for (const item of cfg.messageItems) {
                const filePath = item.uploadFileUrl || item.selectedAudioUrl || item.selectedAudioPath || item.selectedAudioName || item.uploadTitle || '';
                if (filePath) {
                    files.push(filePath);
                } else if (item.type === 'tts' && item.ttsText) {
                    files.push(item.ttsText);
                    isTts = true;
                    if (item.language) ttsVoice = item.language;
                }
                if (item.selectedAudioSource === 'online') {
                    isOnline = true;
                }
            }
        }

        if (files.length === 0) {
            files.push('');
        }

        if (isTts && files.length === 1) {
            options.type = 'tts';
            options.voice = ttsVoice;
        } else {
            options.type = isOnline ? 'url' : 'file';
        }

        return this.play(transId, callId, files, options);
    }

    static _buildPlayXml(transId, callId, cfg, appId = 'app') {
        const options = { bargein: 'no', timeout: 30, appId };
        const files = [];
        let isOnline = false;
        let isTts = false;
        let ttsVoice = cfg.language || 'en-US';

        if (Array.isArray(cfg.messageItems) && cfg.messageItems.length > 0) {
            for (const item of cfg.messageItems) {
                const filePath = item.uploadFileUrl || item.selectedAudioUrl || item.selectedAudioPath || item.uploadTitle || '';
                if (filePath) {
                    files.push(filePath);
                } else if (item.type === 'tts' && item.ttsText) {
                    files.push(item.ttsText);
                    isTts = true;
                    if (item.language) ttsVoice = item.language;
                }
                if (item.selectedAudioSource === 'online') {
                    isOnline = true;
                }
            }
        } else if (cfg.messageSource === 'tts') {
            options.type = 'tts';
            options.voice = cfg.language || 'en-US';
            return this.play(transId, callId, cfg.ttsText || '', options);
        } else {
            const file = cfg.selectedAudioPath || cfg.selectedAudioUrl || cfg.uploadFileUrl || '';
            if (file) files.push(file);
            if (cfg.selectedAudioSource === 'online') isOnline = true;
        }

        if (files.length === 0) {
            files.push('');
        }

        if (isTts && files.length === 1) {
            options.type = 'tts';
            options.voice = ttsVoice;
        } else {
            options.type = isOnline ? 'url' : 'file';
        }

        return this.play(transId, callId, files, options);
    }

    static _buildKeypressXml(transId, callId, cfg, appId = 'app') {
        const options = { bargein: 'yes', timeout: 30, appId };
        const capture = (cfg.userInput && cfg.userInput.capture) || {};

        options.maxdigits = capture.maxLength || 20;
        if (capture.terminator) options.termchar = capture.terminator;

        const files = [];
        let isOnline = false;
        let isTts = false;
        let ttsVoice = cfg.language || 'en-US';

        if (Array.isArray(cfg.messageItems) && cfg.messageItems.length > 0) {
            for (const item of cfg.messageItems) {
                const filePath = item.uploadFileUrl || item.selectedAudioUrl || item.selectedAudioPath || item.uploadTitle || '';
                if (filePath) {
                    files.push(filePath);
                } else if (item.type === 'tts' && item.ttsText) {
                    files.push(item.ttsText);
                    isTts = true;
                    if (item.language) ttsVoice = item.language;
                }
                if (item.selectedAudioSource === 'online') {
                    isOnline = true;
                }
            }
        }

        if (files.length > 0) {
            if (isTts && files.length === 1) {
                options.type = 'tts';
                options.voice = ttsVoice;
            } else {
                options.type = isOnline ? 'url' : 'file';
            }
            return this.play(transId, callId, files, options);
        }

        if (cfg.messageSource === 'tts') {
            options.type = 'tts';
            options.voice = cfg.language || 'en-US';
            return this.play(transId, callId, cfg.ttsText || '', options);
        }

        const file = cfg.selectedAudioPath || cfg.selectedAudioUrl || cfg.uploadFileUrl || '';
        options.type = cfg.selectedAudioSource === 'online' ? 'url' : 'file';
        return this.play(transId, callId, file, options);
    }

    static _buildSpeechXml(transId, callId, cfg) {
        const options = { bargein: 'yes', timeout: 30 };
        const capture = (cfg.userInput && cfg.userInput.capture) || {};
        options.maxdigits = capture.maxLength || 20;

        const files = [];
        let isOnline = false;
        let isTts = false;
        let ttsVoice = cfg.language || 'en-US';

        if (Array.isArray(cfg.messageItems) && cfg.messageItems.length > 0) {
            for (const item of cfg.messageItems) {
                const filePath = item.uploadFileUrl || item.selectedAudioUrl || item.selectedAudioPath || item.uploadTitle || '';
                if (filePath) {
                    files.push(filePath);
                } else if (item.type === 'tts' && item.ttsText) {
                    files.push(item.ttsText);
                    isTts = true;
                    if (item.language) ttsVoice = item.language;
                }
                if (item.selectedAudioSource === 'online') {
                    isOnline = true;
                }
            }
        }

        if (files.length > 0) {
            if (isTts && files.length === 1) {
                options.type = 'tts';
                options.voice = ttsVoice;
            } else {
                options.type = isOnline ? 'url' : 'file';
            }
            return this.play(transId, callId, files, options);
        }

        if (cfg.messageSource === 'tts') {
            options.type = 'tts';
            options.voice = cfg.language || 'en-US';
            return this.play(transId, callId, cfg.ttsText || '', options);
        }

        const file = cfg.selectedAudioPath || cfg.selectedAudioUrl || cfg.uploadFileUrl || '';
        options.type = cfg.selectedAudioSource === 'online' ? 'url' : 'file';
        return this.play(transId, callId, file, options);
    }

    static _buildDialNodeXml(transId, callId, cfg, callerCli = '', sipGwHost = '', appId = 'app') {
        let sanitized = this.sanitizePhoneNumber(cfg.number);
        if (!sanitized && cfg.number) {
            sanitized = String(cfg.number).replace(/[^\d+]/g, '');
        }
        const host = sipGwHost || process.env.SIP_GW || '127.0.0.1';
        const dest = `sip:${sanitized || cfg.number}@${host}`;
        const source = callerCli || callId;
        return this.dial(transId, source, dest, '', appId);
    }

    static _buildCallPatchDialXml(transId, callId, cfg, callerCli = '', actualCaller = '', sipGwHost = '', sourceHost = '', appId = 'app') {
        const stripSip = (val) => {
            let s = val || '';
            if (typeof s === 'string') {
                if (s.toLowerCase().startsWith('sip:')) s = s.substring(4);
                if (s.includes('@')) s = s.split('@')[0];
                s = s.trim();
            }
            return s;
        };

        const destHost = sourceHost || sipGwHost || process.env.SIP_GW || '127.0.0.1';
        const source = stripSip(cfg.cliId);
        const patchNumbers = Array.isArray(cfg.patchToNumber) ? cfg.patchToNumber : [cfg.patchToNumber || cfg.number];
        const patchMode = cfg.patch_mode || 'sequential';

        // Persist patch config to Redis state for handling fallbacks/simultaneous ringing
        redisCalls.hmset(transId, {
            patch_mode: patchMode,
            patch_numbers: JSON.stringify(patchNumbers),
            patch_index: '0',
            patch_timeout: cfg.patch_timeout || 5,
            cliId: source,
            sipGwHost: destHost
        }).catch(() => {});

        if (patchMode === 'simultaneous') {
            console.log('Simultaneous Patch Mode', patchNumbers);
            // Simultaneous Option: Fire parallel dial instructions for all configured numbers
            const dialerClient = require('./dialerClient');
            const activeLegs = [];
            let firstXml = '';
            let i=0;
            patchNumbers.forEach((num, idx) => {
                const targetNum = stripSip(num);
                const phoneNumber = this.sanitizePhoneNumber(targetNum);
                const dest = `sip:${phoneNumber}@${destHost}`;
                const xmlCommand = this.dial(transId+i, source, dest, '', appId);
                if (idx === 0) {
                    firstXml = xmlCommand;
                } else if (dialerClient && dialerClient.isConnected) {
                    // Send subsequent parallel legs asynchronously
                    dialerClient.send(xmlCommand);
                }
                i++;
            });
            console.log('firstXml>>', firstXml);
            return firstXml;
        }

        // Sequential Option: Start dialing the first number in the array
        const targetNum = stripSip(patchNumbers[0]);
        const dest = `sip:${targetNum}@${destHost}`;
        return this.dial(transId, source, dest, '', appId);
    }

    static _buildVoicemailXml(transId, callId, cfg) {
        const recordFile = `/var/lib/voicemail/${transId}.wav`;
        return this.record(transId, callId, recordFile);
    }

    static buildMessageXml(transId, callId, msg) {
        if (!msg) return this.play(transId, callId, '', { bargein: 'no', timeout: 30 });
        const options = { bargein: 'no', timeout: 30 };
        const files = [];
        let isTts = false;
        let ttsVoice = msg.language || 'en-US';

        if (Array.isArray(msg.messageItems) && msg.messageItems.length > 0) {
            for (const item of msg.messageItems) {
                const filePath = item.uploadFileUrl || item.selectedAudioUrl || item.selectedAudioPath || item.selectedAudioName || item.uploadTitle || '';
                if (filePath) {
                    files.push(filePath);
                } else if ((item.type === 'tts' || !item.type) && item.ttsText) {
                    files.push(item.ttsText);
                    isTts = true;
                    if (item.language) ttsVoice = item.language;
                }
            }
        } else if (msg.messageSource === 'tts' && msg.ttsText) {
            options.type = 'tts';
            options.voice = msg.language || 'en-US';
            return this.play(transId, callId, msg.ttsText, options);
        } else {
            const filePath = msg.selectedAudioPath || msg.selectedAudioUrl || msg.uploadFileUrl || '';
            if (filePath) files.push(filePath);
        }

        const validFiles = files.filter(f => f && String(f).trim() !== '');
        if (validFiles.length === 0) {
            return this.rel(transId, callId);
        }

        if (isTts && validFiles.length === 1) {
            options.type = 'tts';
            options.voice = ttsVoice;
            return this.play(transId, callId, validFiles[0], options);
        }

        options.type = msg.selectedAudioSource === 'online' ? 'url' : 'file';
        return this.play(transId, callId, validFiles, options);
    }

    static _buildRepeatXml(transId, callId, cfg) {
        const msg = cfg.entryMessage || cfg;
        const options = { bargein: 'yes', timeout: cfg.timeoutSec || 30 };
        if (cfg.keysToMatch && cfg.keysToMatch.length > 0) {
            const maxKey = cfg.keysToMatch.reduce((a, b) => a.length > b.length ? a : b, '');
            options.maxdigits = maxKey.length || 1;
        } else {
            options.maxdigits = 1;
        }

        const files = [];
        let isOnline = false;
        let isTts = false;
        let ttsVoice = (msg && msg.language) || cfg.language || 'en-US';

        if (msg && Array.isArray(msg.messageItems) && msg.messageItems.length > 0) {
            for (const item of msg.messageItems) {
                const filePath = item.uploadFileUrl || item.selectedAudioUrl || item.selectedAudioPath || item.selectedAudioName || item.uploadTitle || '';
                if (filePath) {
                    files.push(filePath);
                } else if (item.type === 'tts' && item.ttsText) {
                    files.push(item.ttsText);
                    isTts = true;
                    if (item.language) ttsVoice = item.language;
                }
                if (item.selectedAudioSource === 'online') {
                    isOnline = true;
                }
            }
        }

        const validFiles = files.filter(f => f && String(f).trim() !== '');
        if (validFiles.length === 0) {
            const fallbackFile = (msg && (msg.selectedAudioPath || msg.selectedAudioUrl || msg.uploadFileUrl)) || cfg.selectedAudioPath || cfg.selectedAudioUrl || cfg.uploadFileUrl || '';
            if (fallbackFile) validFiles.push(fallbackFile);
        }

        if (isTts && validFiles.length === 1) {
            options.type = 'tts';
            options.voice = ttsVoice;
        } else {
            options.type = isOnline ? 'url' : 'file';
        }

        return this.play(transId, callId, validFiles, options);
    }

    sanitizePhoneNumber(num) {
        return XmlBuilder.sanitizePhoneNumber(num);
    }
}

XmlBuilder.prototype.sanitizePhoneNumber = XmlBuilder.sanitizePhoneNumber;
XmlBuilder.sanitizePhoneNumber = XmlBuilder.sanitizePhoneNumber;

module.exports = XmlBuilder;
module.exports.sanitizePhoneNumber = XmlBuilder.sanitizePhoneNumber;